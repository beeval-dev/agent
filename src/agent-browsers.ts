/**
 * Slice F3, D-10-025. The browsers an agent was given, made ready on this
 * machine in the user's own folders. Nothing is installed in the system and
 * nothing asks for an administrator.
 *
 * - `firefox-latest`: the Firefox of this package's Playwright, downloaded by
 *   Playwright into its cache under the user's home.
 * - `chrome-latest`: Chrome for Testing, the stable channel, downloaded from
 *   Google and unpacked in the command's own folder; started by its path.
 * - `edge-latest`: the Microsoft Edge already installed (Playwright's `msedge`
 *   channel). Never installed here: Playwright's installer for Edge runs
 *   `msiexec`, `sudo installer` or `apt-get`, which need an administrator.
 *
 * A browser is ready once it started and closed here. Whatever fails is the
 * caller's to report as unavailable; the other browsers are not touched.
 */
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { Run } from "./agent/processes.js";

export const DECLARED_BROWSERS = ["chrome-latest", "firefox-latest", "edge-latest"] as const;
export type DeclaredBrowser = (typeof DECLARED_BROWSERS)[number];

export const isDeclared = (name: unknown): name is DeclaredBrowser =>
  (DECLARED_BROWSERS as readonly unknown[]).includes(name);

type LaunchOptions = Readonly<Record<string, unknown>> & { readonly headless?: boolean };

/** What the engine starts a browser with: it calls `launch` with its own options. */
export interface Launcher {
  launch(options?: LaunchOptions): Promise<{ close(): Promise<void> }>;
}

interface BrowserType extends Launcher {
  executablePath(): string;
}

/** A browser made ready, and the version of the Playwright that drives it. */
export interface ReadyBrowser {
  readonly launcher: Launcher;
  readonly version: string;
}

export interface BrowserPorts {
  readonly playwright: () => Promise<{
    readonly chromium: BrowserType;
    readonly firefox: BrowserType;
  }>;
  /** The `cli.js` of this package's Playwright, and its version. */
  readonly playwrightCli: string;
  readonly playwrightVersion: string;
  readonly run: Run;
  readonly fetch: typeof fetch;
  readonly exists: (path: string) => boolean;
  /** Where Chrome for Testing is unpacked: a folder of the user's. */
  readonly dir: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}

export const CHROME_FOR_TESTING =
  "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

/** Chrome for Testing's name for this system, or null where it has no build. */
export function cftPlatform(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : "mac-x64";
  if (platform === "win32") return arch === "ia32" ? "win32" : "win64";
  if (platform === "linux" && arch === "x64") return "linux64";
  return null;
}

function cftExecutable(root: string, name: string): string {
  const folder = join(root, `chrome-${name}`);
  if (name.startsWith("mac")) {
    return join(
      folder,
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    );
  }
  return join(folder, name.startsWith("win") ? "chrome.exe" : "chrome");
}

interface CftIndex {
  readonly channels: {
    readonly Stable: {
      readonly version: string;
      readonly downloads: { readonly chrome: readonly { platform: string; url: string }[] };
    };
  };
}

/** A Chrome version as Google numbers it. Anything else never reaches a path. */
const CFT_VERSION = /^\d+(\.\d+){3}$/;
/** Where Google serves the builds the index lists. Nothing is downloaded from anywhere else. */
const CFT_HOST = "storage.googleapis.com";

/** Orders two Chrome versions by their numbers. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Whether the process that left a temporary file is still at work. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Chrome could not be unpacked: the program that reads zip files failed on the download. */
export class UnpackError extends Error {
  constructor(
    readonly tool: string,
    detail: string,
  ) {
    super(`${tool} could not unpack Chrome for Testing: ${detail}`);
    this.name = "UnpackError";
  }
}

/** The path of Chrome for Testing stable, downloaded and unpacked first when it is not here. */
async function chromeForTesting(ports: BrowserPorts, signal: AbortSignal): Promise<string> {
  const name = cftPlatform(ports.platform, ports.arch);
  if (name === null)
    throw new Error(`Chrome for Testing has no build for ${ports.platform} ${ports.arch}`);
  const base = join(ports.dir, "chrome-for-testing");
  const entries = async (): Promise<string[]> => readdir(base).catch(() => [] as string[]);
  let index: CftIndex;
  try {
    const answer = await ports.fetch(CHROME_FOR_TESTING, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    index = (await answer.json()) as CftIndex;
  } catch (error) {
    if (signal.aborted) throw error;
    // Offline, the newest version already unpacked here still serves.
    const kept = (await entries())
      .filter((version) => CFT_VERSION.test(version))
      .sort(compareVersions)
      .map((version) => cftExecutable(join(base, version), name))
      .filter((path) => ports.exists(path))
      .pop();
    if (kept !== undefined) return kept;
    throw error;
  }
  const version = String(index.channels?.Stable?.version ?? "");
  if (!CFT_VERSION.test(version)) throw new Error("the Chrome for Testing index names no version");
  const root = join(base, version);
  const executable = cftExecutable(root, name);
  if (!ports.exists(executable)) {
    const url = index.channels.Stable.downloads?.chrome?.find(
      (download) => download.platform === name,
    )?.url;
    let address: URL | null = null;
    try {
      address = new URL(String(url));
    } catch {
      // Not an address at all.
    }
    if (address === null || address.protocol !== "https:" || address.hostname !== CFT_HOST) {
      throw new Error(`Chrome for Testing ${version} lists no ${name} build from ${CFT_HOST}`);
    }

    // Unpacked beside its final place, under this process's own name so two
    // agents of one machine never share a file, and renamed at the end, so a
    // download cut halfway never looks like a browser.
    const partial = `${root}.${process.pid}.partial`;
    const zip = `${root}.${process.pid}.zip`;
    await mkdir(partial, { recursive: true });
    try {
      const answer = await ports.fetch(address.href, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]),
      });
      if (!answer.ok || answer.body === null) throw new Error(`HTTP ${answer.status} for ${url}`);
      await pipeline(Readable.fromWeb(answer.body as ReadableStream), createWriteStream(zip));
      // bsdtar reads zip on macOS and Windows 10 and later; Linux has unzip.
      const [tool, args] =
        ports.platform === "linux"
          ? ["unzip", ["-q", zip, "-d", partial]]
          : ["tar", ["-xf", zip, "-C", partial]];
      const unpacked = await ports.run(tool, args, { timeoutMs: 10 * 60_000, signal });
      if (unpacked.code !== 0) {
        throw new UnpackError(
          tool,
          unpacked.code === 127 ? "the program is not installed" : unpacked.stderr.slice(0, 200),
        );
      }
      // Another agent of this machine may have finished first: its copy serves.
      await rename(partial, root).catch(() => undefined);
    } finally {
      await rm(zip, { force: true });
      await rm(partial, { recursive: true, force: true });
    }
    if (!ports.exists(executable)) throw new Error(`${executable} is not in the download`);
  }
  // What an earlier version, or a download that died, left goes.
  for (const entry of await entries()) {
    const left = /^(.+)\.(\d+)\.(partial|zip)$/.exec(entry);
    const older = CFT_VERSION.test(entry) && compareVersions(entry, version) < 0;
    if (older || (left !== null && !alive(Number(left[2])))) {
      await rm(join(base, entry), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return executable;
}

/** The launcher of one declared browser, made ready: downloaded where it may be, then started once. */
export function browserPreparer(ports: BrowserPorts) {
  async function launcherOf(browser: DeclaredBrowser, signal: AbortSignal): Promise<Launcher> {
    const { chromium, firefox } = await ports.playwright();
    if (browser === "edge-latest") {
      return { launch: (options = {}) => chromium.launch({ ...options, channel: "msedge" }) };
    }
    if (browser === "chrome-latest") {
      const executablePath = await chromeForTesting(ports, signal);
      return { launch: (options = {}) => chromium.launch({ ...options, executablePath }) };
    }
    if (!ports.exists(firefox.executablePath())) {
      const installed = await ports.run(
        process.execPath,
        [ports.playwrightCli, "install", "firefox"],
        { timeoutMs: 20 * 60_000, signal },
      );
      if (installed.code !== 0)
        throw new Error(`Firefox download failed: ${installed.stderr.slice(0, 200)}`);
    }
    // The engine's options are Chromium's; Firefox takes the headless switch, and
    // keeps WebRTC on the proxy as the engine's Chromium switch does.
    return {
      launch: (options = {}) =>
        firefox.launch({
          headless: options.headless ?? true,
          firefoxUserPrefs: { "media.peerconnection.ice.proxy_only": true },
        }),
    };
  }

  /** `signal` ends a download or an unpacking under way, when the command ends. */
  return async (
    browser: DeclaredBrowser,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<ReadyBrowser> => {
    const launcher = await launcherOf(browser, signal);
    const started = await launcher.launch({ headless: true });
    await started.close();
    return { launcher, version: ports.playwrightVersion };
  };
}
