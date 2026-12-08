/**
 * Slice F3, D-10-025. How an agent makes its browsers ready, with Playwright,
 * the network and the programs of the machine replaced: what it downloads,
 * from where, into which folder, and that it never runs an installer for Edge.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  browserPreparer,
  cftPlatform,
  CHROME_FOR_TESTING,
  compareVersions,
  UnpackError,
  type BrowserPorts,
} from "../src/agent-browsers.js";

interface Launched {
  readonly type: string;
  readonly options: Record<string, unknown>;
}

function ports(over: Partial<BrowserPorts> = {}) {
  const launched: Launched[] = [];
  const commands: string[][] = [];
  const fetched: string[] = [];
  const browserType = (type: string, fails = false) => ({
    executablePath: () => `/cache/${type}`,
    launch: (options: Record<string, unknown> = {}) => {
      launched.push({ type, options });
      return fails
        ? Promise.reject(new Error(`${type} did not start`))
        : Promise.resolve({ close: () => Promise.resolve() });
    },
  });
  const given: BrowserPorts = {
    playwright: () =>
      Promise.resolve({ chromium: browserType("chromium"), firefox: browserType("firefox") }),
    playwrightCli: "/pw/cli.js",
    playwrightVersion: "1.65.1",
    run: (command, args) => {
      commands.push([command, ...args]);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    fetch: (input) => {
      fetched.push(String(input));
      return Promise.reject(new Error("offline"));
    },
    exists: () => false,
    dir: mkdtempSync(join(tmpdir(), "beeval-browsers-")),
    platform: "darwin",
    arch: "arm64",
    ...over,
  };
  return { given, launched, commands, fetched, browserType };
}

describe("Edge", () => {
  it("is the one already installed, started through its channel, and never installed", async () => {
    const t = ports();
    const ready = await browserPreparer(t.given)("edge-latest");
    expect(t.launched).toEqual([
      { type: "chromium", options: { headless: true, channel: "msedge" } },
    ]);
    expect(t.commands).toEqual([]);
    expect(t.fetched).toEqual([]);
    expect(ready.version).toBe("1.65.1");
  });

  it("is unavailable when it is not installed, and still nothing is installed", async () => {
    const t = ports();
    const failing = t.browserType("chromium", true);
    const prepare = browserPreparer({
      ...t.given,
      playwright: () => Promise.resolve({ chromium: failing, firefox: t.browserType("firefox") }),
    });
    await expect(prepare("edge-latest")).rejects.toThrow(/did not start/);
    expect(t.commands).toEqual([]);
    expect(t.fetched).toEqual([]);
  });
});

describe("Firefox", () => {
  it("is downloaded by this package's Playwright, Firefox alone, when it is not in the cache", async () => {
    const t = ports();
    await browserPreparer(t.given)("firefox-latest");
    expect(t.commands).toEqual([[process.execPath, "/pw/cli.js", "install", "firefox"]]);
    expect(t.commands.flat().join(" ")).not.toMatch(/msedge|--with-deps|sudo/);
    expect(t.launched[0]?.type).toBe("firefox");
  });

  it("is not downloaded again when it is there, and takes no Chromium switch", async () => {
    const t = ports({ exists: (path) => path === "/cache/firefox" });
    const ready = await browserPreparer(t.given)("firefox-latest");
    await ready.launcher.launch({
      headless: false,
      args: ["--force-webrtc-ip-handling-policy=x"],
      chromiumSandbox: true,
    });
    expect(t.commands).toEqual([]);
    expect(t.launched.at(-1)?.options).toEqual({
      headless: false,
      firefoxUserPrefs: { "media.peerconnection.ice.proxy_only": true },
    });
  });

  it("is unavailable when the download fails", async () => {
    const t = ports({ run: () => Promise.resolve({ code: 1, stdout: "", stderr: "network" }) });
    await expect(browserPreparer(t.given)("firefox-latest")).rejects.toThrow(
      /Firefox download failed/,
    );
  });
});

describe("Chrome for Testing", () => {
  const index = (version: string) => ({
    channels: {
      Stable: {
        version,
        downloads: {
          chrome: [
            {
              platform: "mac-arm64",
              url: `https://storage.googleapis.com/${version}/mac-arm64/chrome-mac-arm64.zip`,
            },
            {
              platform: "linux64",
              url: `https://storage.googleapis.com/${version}/linux64/chrome-linux64.zip`,
            },
          ],
        },
      },
    },
  });

  it("names the build of each system, and none where Google publishes none", () => {
    expect(cftPlatform("darwin", "arm64")).toBe("mac-arm64");
    expect(cftPlatform("darwin", "x64")).toBe("mac-x64");
    expect(cftPlatform("win32", "x64")).toBe("win64");
    expect(cftPlatform("win32", "ia32")).toBe("win32");
    expect(cftPlatform("linux", "x64")).toBe("linux64");
    expect(cftPlatform("linux", "arm64")).toBeNull();
  });

  it("downloads the stable channel into the user's folder, unpacks it there and starts it by its path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeval-cft-"));
    const fetched: string[] = [];
    const unpacked: string[][] = [];
    const base = join(dir, "chrome-for-testing");
    const executable = join(base, "158.0.1.2", "chrome-linux64", "chrome");
    // An older version, a download of a process that is gone, and one still at work.
    mkdirSync(join(base, "157.0.9.9"), { recursive: true });
    writeFileSync(join(base, "158.0.1.2.99999999.zip"), "");
    mkdirSync(join(base, `158.0.1.2.${process.ppid}.partial`));
    let done = false;
    const t = ports({
      dir,
      platform: "linux",
      arch: "x64",
      fetch: (input) => {
        fetched.push(String(input));
        return Promise.resolve(
          String(input) === CHROME_FOR_TESTING
            ? new Response(JSON.stringify(index("158.0.1.2")))
            : new Response("zip bytes"),
        );
      },
      run: (command, args) => {
        unpacked.push([command, ...args]);
        // What unzip would leave in the folder it was given.
        const into = args[args.indexOf("-d") + 1] as string;
        mkdirSync(join(into, "chrome-linux64"), { recursive: true });
        writeFileSync(join(into, "chrome-linux64", "chrome"), "");
        done = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      exists: (path) => done && path === executable,
    });
    await browserPreparer(t.given)("chrome-latest");
    expect(fetched).toEqual([
      CHROME_FOR_TESTING,
      "https://storage.googleapis.com/158.0.1.2/linux64/chrome-linux64.zip",
    ]);
    expect(unpacked[0]?.[0]).toBe("unzip");
    expect(unpacked[0]?.join(" ")).toContain(`158.0.1.2.${process.pid}.partial`);
    expect(readdirSync(base).sort()).toEqual(["158.0.1.2", `158.0.1.2.${process.ppid}.partial`]);
    expect(t.launched).toEqual([
      { type: "chromium", options: { headless: true, executablePath: executable } },
    ]);
  });

  it("unpacks with tar on macOS and Windows, and keeps a version already unpacked", async () => {
    const t = ports({
      fetch: (input) =>
        Promise.resolve(
          String(input) === CHROME_FOR_TESTING
            ? new Response(JSON.stringify(index("158.0.1.2")))
            : new Response("zip bytes"),
        ),
    });
    await browserPreparer(t.given)("chrome-latest").catch(() => undefined);
    expect(t.commands[0]?.[0]).toBe("tar");

    const kept = ports({
      exists: (path) => path.includes("158.0.1.2"),
      fetch: () => Promise.resolve(new Response(JSON.stringify(index("158.0.1.2")))),
    });
    await browserPreparer(kept.given)("chrome-latest");
    expect(kept.commands).toEqual([]);
  });

  it("is unavailable when nothing can be downloaded and nothing was unpacked before", async () => {
    const t = ports();
    await expect(browserPreparer(t.given)("chrome-latest")).rejects.toThrow(/offline/);
    expect(t.launched).toEqual([]);
  });

  it("refuses a version that is not one, and touches no folder for it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeval-cft-"));
    mkdirSync(join(dir, "keep"));
    for (const version of ["../keep", "158", "158.0.1.2/../../keep"]) {
      const t = ports({
        dir,
        fetch: () => Promise.resolve(new Response(JSON.stringify(index(version)))),
      });
      await expect(browserPreparer(t.given)("chrome-latest")).rejects.toThrow(/names no version/);
      expect(t.commands).toEqual([]);
    }
    expect(existsSync(join(dir, "keep"))).toBe(true);
  });

  it.each([
    "http://storage.googleapis.com/x/chrome-mac-arm64.zip",
    "https://evil.example/x/chrome-mac-arm64.zip",
    "https://storage.googleapis.com.evil.example/x.zip",
    "not an address",
  ])("downloads from Google's storage over HTTPS only, not %s", async (url) => {
    const fetched: string[] = [];
    const listed = index("158.0.1.2");
    const t = ports({
      fetch: (input) => {
        fetched.push(String(input));
        return Promise.resolve(
          new Response(
            JSON.stringify({
              channels: {
                Stable: {
                  ...listed.channels.Stable,
                  downloads: { chrome: [{ platform: "mac-arm64", url }] },
                },
              },
            }),
          ),
        );
      },
    });
    await expect(browserPreparer(t.given)("chrome-latest")).rejects.toThrow(
      /lists no mac-arm64 build/,
    );
    expect(fetched).toEqual([CHROME_FOR_TESTING]);
  });

  it("offline, starts the newest version unpacked here, by number", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeval-cft-"));
    for (const version of ["158.0.10.0", "158.0.9.0", "99.0.0.0"]) {
      mkdirSync(join(dir, "chrome-for-testing", version), { recursive: true });
    }
    expect(["158.0.9.0", "158.0.10.0", "99.0.0.0"].sort(compareVersions)).toEqual([
      "99.0.0.0",
      "158.0.9.0",
      "158.0.10.0",
    ]);
    const t = ports({ dir, exists: (path) => path.includes(join("chrome-for-testing", "")) });
    await browserPreparer(t.given)("chrome-latest");
    expect(String(t.launched[0]?.options["executablePath"])).toContain("158.0.10.0");
  });

  it("says which program could not unpack the download", async () => {
    const t = ports({
      fetch: (input) =>
        Promise.resolve(
          String(input) === CHROME_FOR_TESTING
            ? new Response(JSON.stringify(index("158.0.1.2")))
            : new Response("not a zip"),
        ),
      run: () => Promise.resolve({ code: 1, stdout: "", stderr: "Unrecognized archive format" }),
    });
    const failed = await browserPreparer(t.given)("chrome-latest").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(UnpackError);
    expect((failed as UnpackError).tool).toBe("tar");
  });

  it("stops a download under way when the command ends", async () => {
    const stop = new AbortController();
    const t = ports({
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          // As fetch does: an aborted signal, now or later, rejects.
          if (init?.signal?.aborted) reject(new Error("aborted"));
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    const pending = browserPreparer(t.given)("chrome-latest", stop.signal);
    stop.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });
});
