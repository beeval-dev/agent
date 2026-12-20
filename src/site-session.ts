/**
 * D-10-028. A site that sends its visitors to a sign-in of somebody else's
 * (Vercel, Okta, a company's SSO) before it answers.
 *
 * Before a job opens the browser, its address is opened once. When that leaves
 * the hosts the case allows, a window opens on this machine and the person
 * signs in. Once the browser is back on the site, the session is kept and every
 * later job on that site starts with it, until it expires and the window opens
 * again.
 *
 * Kept on this machine alone, for this user alone, and only what belongs to the
 * site: the cookies of the sign-in's own host, which are the person's account
 * there, are dropped. The window is the person's: nothing is typed or read in it.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { localDir } from "./engine-loader.js";
import { writePrivate } from "./login.js";

interface Cookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
}

export interface SiteState {
  readonly cookies: readonly Cookie[];
  readonly origins: readonly {
    readonly origin: string;
    readonly localStorage: readonly { readonly name: string; readonly value: string }[];
  }[];
}

interface Page {
  goto(url: string, options: object): Promise<unknown>;
  url(): string;
  isClosed(): boolean;
}

interface BrowserContext {
  newPage(): Promise<Page>;
  pages(): Page[];
  storageState(): Promise<SiteState>;
}

interface Browser {
  newContext(options?: object): Promise<BrowserContext>;
  close(): Promise<void>;
}

/** What opens a browser: Playwright's own browser type, or one made ready here. */
interface Opens {
  launch(options?: object): Promise<Browser>;
}

export interface Site {
  readonly targetUrl: string;
  /** The hosts the case allows, `*.` in front for every host beneath one. */
  readonly domains: readonly string[];
  readonly locale: string;
}

const SIGN_IN_WAIT_MS = 5 * 60_000;
const LOOK_EVERY_MS = 500;
/** How long an address is watched before it is where the browser stays. */
const SETTLE_MS = 2_000;

export function allows(domains: readonly string[], host: string): boolean {
  return domains.some((domain) => {
    const name = domain.toLowerCase();
    return name.startsWith("*.") ? host.endsWith(name.slice(1)) : host === name;
  });
}

const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).hostname : "");

/** Only what the site itself set: never the account the person signed in with. */
export function ofSite(state: SiteState, site: Site): SiteState {
  const target = hostOf(site.targetUrl);
  return {
    cookies: state.cookies.filter(({ domain }) => {
      const host = domain.replace(/^\./, "").toLowerCase();
      return allows(site.domains, host) || target === host || target.endsWith(`.${host}`);
    }),
    origins: state.origins.filter(({ origin }) => allows(site.domains, hostOf(origin))),
  };
}

type Env = Readonly<Record<string, string | undefined>>;

const fileOf = (site: Site): string =>
  `site-${createHash("sha256").update(new URL(site.targetUrl).origin).digest("hex").slice(0, 16)}.json`;

async function kept(env: Env, site: Site): Promise<SiteState | null> {
  try {
    const state = JSON.parse(
      await readFile(join(localDir(env), fileOf(site)), "utf8"),
    ) as SiteState;
    return Array.isArray(state.cookies) && Array.isArray(state.origins) ? state : null;
  } catch {
    return null;
  }
}

/** The same launcher, whose contexts start with the session. */
export function withState(launcher: unknown, state: SiteState): unknown {
  return {
    launch: async (options?: object) => {
      const browser = await (launcher as Opens).launch(options);
      return new Proxy(browser, {
        get(target, name) {
          if (name === "newContext") {
            return (given?: object) => target.newContext({ ...given, storageState: state });
          }
          const value: unknown = Reflect.get(target, name, target);
          return typeof value === "function" ? (value.bind(target) as unknown) : value;
        },
      });
    },
  };
}

export interface SiteIo {
  readonly env: Env;
  readonly sleep: (ms: number) => Promise<void>;
  /** True once the job is stopped or lost, or the person pressed Ctrl+C. */
  readonly stopped: () => boolean;
  /** Null where nobody is at the machine to sign in. */
  readonly signIn: ((host: string) => void) | null;
  readonly signedIn: () => void;
  readonly notSignedIn: (host: string) => void;
}

/** The host outside the case where the site's address ends, or null when it stays in. */
async function leadsTo(
  launcher: unknown,
  site: Site,
  state: SiteState | null,
  io: SiteIo,
): Promise<string | null> {
  const browser = await (launcher as Opens).launch({ headless: true });
  try {
    const context = await browser.newContext({
      locale: site.locale,
      serviceWorkers: "block",
      ...(state === null ? {} : { storageState: state }),
    });
    const page = await context.newPage();
    await page.goto(site.targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    // A page may send the browser away with a script, after it loaded.
    for (let waited = 0; ; waited += LOOK_EVERY_MS) {
      const host = hostOf(page.url());
      if (host !== "" && !allows(site.domains, host)) return host;
      if (waited >= SETTLE_MS || io.stopped()) return null;
      await io.sleep(LOOK_EVERY_MS);
    }
  } finally {
    await browser.close();
  }
}

/** The session once the person is back on the site, or null when they gave up. */
async function askPerson(launcher: unknown, site: Site, io: SiteIo): Promise<SiteState | null> {
  const browser = await (launcher as Opens).launch({ headless: false });
  try {
    const context = await browser.newContext({ locale: site.locale, viewport: null });
    const first = await context.newPage();
    await first.goto(site.targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    let back = 0;
    for (let waited = 0; waited < SIGN_IN_WAIT_MS && !io.stopped(); waited += LOOK_EVERY_MS) {
      const open = context.pages().filter((page) => !page.isClosed());
      if (open.length === 0) return null;
      // The sign-in may end in a tab of its own.
      back = open.some((page) => allows(site.domains, hostOf(page.url()))) ? back + 1 : 0;
      if (back * LOOK_EVERY_MS > SETTLE_MS) return ofSite(await context.storageState(), site);
      await io.sleep(LOOK_EVERY_MS);
    }
    return null;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * The session a job on this site starts with, or null when it needs none or
 * none was had. Never throws: the job then runs and says itself where the site
 * led the browser.
 */
export async function siteSession(
  launcher: unknown,
  site: Site,
  io: SiteIo,
): Promise<SiteState | null> {
  try {
    const state = await kept(io.env, site);
    const host = await leadsTo(launcher, site, state, io);
    if (host === null || io.stopped()) return state;
    if (io.signIn === null) {
      io.notSignedIn(host);
      return state;
    }
    io.signIn(host);
    const fresh = await askPerson(launcher, site, io);
    if (fresh === null || (await leadsTo(launcher, site, fresh, io)) !== null) {
      if (!io.stopped()) io.notSignedIn(host);
      return state;
    }
    await writePrivate(localDir(io.env), fileOf(site), `${JSON.stringify(fresh)}\n`);
    io.signedIn();
    return fresh;
  } catch {
    return null;
  }
}
