/**
 * D-10-028, with a real browser: a site that sends visitors to a sign-in on
 * another host, the person (a script in the fake window) signing in there, and
 * what is kept.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  allows,
  installedWindow,
  ofSite,
  siteSession,
  asksOwnSignIn,
  withState,
  type Site,
} from "../src/site-session.js";

describe("what belongs to the site", () => {
  const site: Site = {
    targetUrl: "https://staging.shop.test/a",
    domains: ["staging.shop.test"],
    locale: "en",
  };
  it("reads the allowed hosts as the case writes them", () => {
    expect(allows(["*.shop.test"], "staging.shop.test")).toBe(true);
    expect(allows(["127.0.0.1:4321"], "127.0.0.1")).toBe(true);
    expect(allows(["*.shop.test"], "evilshop.test")).toBe(false);
    expect(allows(["shop.test"], "staging.shop.test")).toBe(false);
  });
  it("drops the cookies and storage of the sign-in's host", () => {
    const cookie = (domain: string) => ({ name: "c", value: "v", domain });
    const origin = (name: string) => ({ origin: name, localStorage: [] });
    const state = ofSite(
      {
        cookies: ["staging.shop.test", ".shop.test", "vercel.com", ".google.com"].map(cookie),
        origins: ["https://staging.shop.test", "https://vercel.com"].map(origin),
      },
      site,
    );
    expect(state.cookies.map((c) => c.domain)).toEqual(["staging.shop.test", ".shop.test"]);
    expect(state.origins.map((o) => o.origin)).toEqual(["https://staging.shop.test"]);
  });
});

describe("the window a person signs in at", () => {
  it("is the installed Chrome, then Edge, with the system's keychain, and leaves no profile", async () => {
    const tried: { dir: string; channel: string; ignoreDefaultArgs: string[] }[] = [];
    const open = installedWindow(() =>
      Promise.resolve({
        launchPersistentContext: (dir: string, options: object) => {
          tried.push({ dir, ...(options as { channel: string; ignoreDefaultArgs: string[] }) });
          return tried.length === 1
            ? Promise.reject(new Error("chrome is not installed"))
            : Promise.resolve({ close: () => Promise.resolve() });
        },
      }),
    );
    const window = await open("en");
    expect(tried.map(({ channel }) => channel)).toEqual(["chrome", "msedge"]);
    expect(tried[0]?.ignoreDefaultArgs).toContain("--use-mock-keychain");
    expect(existsSync(tried[0]?.dir as string)).toBe(false);
    expect(existsSync(tried[1]?.dir as string)).toBe(true);
    await window?.close();
    expect(existsSync(tried[1]?.dir as string)).toBe(false);
  });
});

describe("a site behind somebody else's sign-in", () => {
  let server: Server;
  let site: Site;
  beforeAll(async () => {
    // The site is `localhost`; its sign-in is `127.0.0.1`, another host.
    server = createServer((request, response) => {
      const port = String((server.address() as AddressInfo).port);
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? ""}`);
      const go = (to: string, cookie?: string) => {
        response.writeHead(302, { location: to, ...(cookie ? { "set-cookie": cookie } : {}) });
        response.end();
      };
      if (url.pathname === "/favicon.ico") return void response.writeHead(404).end();
      if (url.hostname === "127.0.0.1") {
        if (url.pathname === "/enter")
          return go(`http://localhost:${port}/back`, "account=the-persons-own; Path=/");
        return void response.end("<a href='/enter'>Sign in</a>");
      }
      if (url.pathname === "/back") return go("/", "gate=open; Path=/");
      if (!(request.headers.cookie ?? "").includes("gate=open"))
        return go(`http://127.0.0.1:${port}/login`);
      response.end("<h1>The shop</h1>");
    });
    await new Promise<void>((ready) => server.listen(0, ready));
    const port = String((server.address() as AddressInfo).port);
    site = { targetUrl: `http://localhost:${port}/`, domains: ["localhost"], locale: "en" };
  });
  afterAll(() => server.close());

  /** The window is headless here, and `person` acts in it. */
  function machine(person: (browser: Browser) => Promise<void>) {
    const said: string[] = [];
    const home = mkdtempSync(join(tmpdir(), "beeval-site-"));
    const launcher = {
      launch: async (options?: { headless?: boolean }) => {
        const browser = await chromium.launch({ headless: true });
        if (options?.headless === false) {
          setTimeout(() => void person(browser).catch(() => undefined), 800);
        }
        return browser;
      },
    };
    const io = (attended: boolean) => ({
      env: { BEEVAL_HOME: home },
      sleep: (ms: number) => new Promise<void>((settle) => setTimeout(settle, ms)),
      stopped: () => false,
      signIn: attended ? () => void said.push("asked") : null,
      signedIn: () => void said.push("in"),
      notSignedIn: () => void said.push("not in"),
    });
    return { said, home, launcher, io };
  }

  it("asks the person once, keeps the site's session alone, and starts the next job with it", async () => {
    const { said, home, launcher, io } = machine(async (browser) => {
      await browser.contexts()[0]?.pages()[0]?.click("a");
    });
    const state = await siteSession(launcher, site, io(true));
    expect(said).toEqual(["asked", "in"]);
    const file = join(home, readdirSync(home)[0] as string);
    expect(readFileSync(file, "utf8")).toContain("gate");
    expect(readFileSync(file, "utf8")).not.toContain("the-persons-own");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    // Nobody is there for the next job, and nobody is needed.
    expect(await siteSession(launcher, site, io(false))).toEqual(state);
    expect(said).toEqual(["asked", "in"]);

    const opened = (await (
      withState(launcher, state as never) as typeof launcher
    ).launch()) as Browser;
    const page = await (await opened.newContext({ locale: "en" })).newPage();
    await page.goto(site.targetUrl);
    expect(await page.textContent("h1")).toBe("The shop");
    await opened.close();
  }, 60_000);

  it("asks for the person's own account when the case says so, and keeps it once they close the window", async () => {
    const { said, home, launcher, io } = machine(async (browser) => {
      const page = browser.contexts()[0]?.pages()[0];
      await page?.click("a");
      await page?.waitForURL(/localhost/);
      await new Promise((settle) => setTimeout(settle, 1500));
      await page?.close();
    });
    const own = { ...site, ownSignIn: true };
    const state = await siteSession(launcher, own, {
      ...io(true),
      signInOwn: () => void said.push("own"),
    });
    expect(said).toEqual(["own", "in"]);
    expect(state?.signedIn).toBe(true);
    expect(JSON.stringify(state)).toContain("gate");
    expect(readFileSync(join(home, readdirSync(home)[0] as string), "utf8")).not.toContain(
      "the-persons-own",
    );
    // The next case on the site starts signed in, with nobody asked.
    expect(await siteSession(launcher, own, io(false))).toEqual(state);
    expect(said).toEqual(["own", "in"]);
  }, 60_000);

  it("does not take a window closed without signing in for a sign-in", async () => {
    const { said, home, launcher, io } = machine(async (browser) => {
      await new Promise((settle) => setTimeout(settle, 1500));
      await browser.contexts()[0]?.pages()[0]?.close();
    });
    const own = { ...site, ownSignIn: true };
    expect(
      await siteSession(launcher, own, { ...io(true), signInOwn: () => void said.push("own") }),
    ).toBeNull();
    expect(said).toEqual(["own", "not in"]);
    expect(readdirSync(home)).toEqual([]);
  }, 60_000);

  it("finds the cases that ask for the person's own sign-in", () => {
    expect(
      asksOwnSignIn([
        { text: "If a login page appears, enter your own staging credentials and continue." },
      ]),
    ).toBe(true);
    expect(asksOwnSignIn([{ text: "Entre com suas próprias credenciais." }])).toBe(true);
    expect(asksOwnSignIn([{ text: "Click Log in." }])).toBe(false);
  });

  it("keeps nothing when the person closes the window, or nobody is there", async () => {
    const { said, home, launcher, io } = machine(async (browser) => {
      await browser.contexts()[0]?.pages()[0]?.close();
    });
    expect(await siteSession(launcher, site, io(true))).toBeNull();
    expect(await siteSession(launcher, site, io(false))).toBeNull();
    expect(said).toEqual(["asked", "not in", "not in"]);
    expect(readdirSync(home)).toEqual([]);
  }, 60_000);
});
