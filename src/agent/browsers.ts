/**
 * Web sessions as programs of the machine (feature 014). Implements the
 * router's `Launcher`.
 *
 * For each session: a temporary folder, a proxy that knows the customer's list
 * of allowed addresses, and a browser server in a child process whose only way
 * out is that proxy. At the end the child is closed, then killed with
 * everything it started if it does not go, and the folder is removed.
 *
 * One proxy per session, on a loopback port the system picks, is what tells
 * which session a refused address belongs to: every browser connects from the
 * same address now, so the proxy itself has to be the session's.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { startAllowlistProxy } from "./allowlist.js";
import type { EgressProxy } from "./egress.js";
import { removeFolder, SESSIONS, type Leftovers } from "./leftovers.js";
import { log } from "./log.js";
import { killTree, startProgram, type Started, type StartOptions } from "./processes.js";
import type { Launched, Launcher, SessionHooks } from "./router.js";

/** How long a browser server may take to say where it listens. */
const READY_MS = 60_000;
/** How long a closed browser server may take to exit before it is killed. */
const CLOSE_MS = 5_000;

export interface BrowserLauncherOptions {
  /** The agent's folder. Session folders are made under `sessions/` in it. */
  readonly dir: string;
  readonly allowlist: readonly string[];
  /** The browsers installed, with the Playwright version that drives them. */
  readonly images: readonly { readonly browser: string; readonly playwright: string }[];
  readonly leftovers: Leftovers;
  /** Replaced by the tests. */
  readonly start?: (command: string, args: readonly string[], options: StartOptions) => Started;
  readonly proxy?: typeof startAllowlistProxy;
  readonly kill?: (pid: number) => Promise<void>;
  readonly readyMs?: number;
  readonly closeMs?: number;
}

interface Session {
  readonly folder: string;
  readonly proxy: EgressProxy;
  readonly program: Started;
}

/**
 * The compiled browser server. Beside this file in the package; when this file
 * is run from its source, as the test suites do, in the build's folder.
 */
const SERVER = [
  new URL("./browser-server.js", import.meta.url),
  new URL("../../dist/agent/browser-server.js", import.meta.url),
]
  .map((url) => fileURLToPath(url))
  .find((path, index, all) => existsSync(path) || index === all.length - 1) as string;

/** The first line the browser server prints: where it listens, or why it could not start. */
function firstLine(
  program: Started,
  withinMs: number,
): Promise<{ endpoint: string; sandbox: boolean }> {
  return new Promise((resolve, reject) => {
    const output = program.child.stdout;
    if (output === null) return reject(new Error("the browser server has no output"));
    const lines = createInterface({ input: output });
    const timer = setTimeout(() => {
      lines.close();
      reject(new Error("the browser did not start in time"));
    }, withinMs);
    const settle = (act: () => void): void => {
      clearTimeout(timer);
      lines.close();
      act();
    };
    lines.once("line", (line) => {
      let said: { endpoint?: string; failed?: string; sandbox?: boolean };
      try {
        said = JSON.parse(line) as typeof said;
      } catch {
        return settle(() => reject(new Error("the browser server said something unreadable")));
      }
      const { endpoint } = said;
      if (typeof endpoint === "string") {
        settle(() => resolve({ endpoint, sandbox: said.sandbox !== false }));
      } else settle(() => reject(new Error(said.failed ?? "the browser could not start")));
    });
    void program.ended.then(() =>
      settle(() => reject(new Error("the browser ended before it was ready"))),
    );
  });
}

export function browserLauncher(options: BrowserLauncherOptions): Launcher {
  const start = options.start ?? startProgram;
  const proxyOf = options.proxy ?? startAllowlistProxy;
  const kill = options.kill ?? killTree;
  const sessions = new Map<string, Session>();
  // Learned from the first browser started: whether this system lets one have a sandbox.
  let withoutSandbox = false;

  // Ends under way. A session leaves `sessions` the moment its end begins, so
  // that it is ended once; whoever stops the agent must still wait for it, or
  // the process exits with the browser half closed and its folder on disk.
  const ending = new Map<string, Promise<void>>();

  function end(id: string): Promise<void> {
    const under = ending.get(id);
    if (under !== undefined) return under;
    const session = sessions.get(id);
    if (session === undefined) return Promise.resolve();
    sessions.delete(id);
    const done = close(session).finally(() => ending.delete(id));
    ending.set(id, done);
    return done;
  }

  async function close(session: Session): Promise<void> {
    // Closing its input is how the browser server is asked to close.
    session.program.child.stdin?.end();
    const gone = await Promise.race([
      session.program.ended.then(() => true),
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(false), options.closeMs ?? CLOSE_MS),
      ),
    ]);
    if (!gone) await kill(session.program.pid);
    await options.leftovers.processEnded(session.program.pid);
    await session.proxy.close().catch(() => undefined);
    await removeFolder(session.folder);
    await options.leftovers.pathRemoved(session.folder);
  }

  return {
    name: "process",
    images: options.images,

    async start(browser: string, _playwright: string, hooks?: SessionHooks): Promise<Launched> {
      if (!options.images.some((image) => image.browser === browser)) {
        throw new Error(`${browser} is not installed on this agent`);
      }
      const id = randomBytes(8).toString("hex");
      const folder = join(options.dir, SESSIONS, id);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await options.leftovers.path(folder);
      const proxy = await proxyOf({
        allowlist: options.allowlist,
        host: "127.0.0.1",
        port: 0,
        onRefused: (host) => hooks?.onRefused?.(host),
      });
      let program: Started;
      try {
        program = start(process.execPath, [SERVER], {
          env: {
            BEEVAL_BROWSER: browser,
            BEEVAL_PROXY: proxy.url,
            TEMP: folder,
            TMP: folder,
            TMPDIR: folder,
          },
          cwd: folder,
          stdin: "pipe",
          output: "pipe",
        });
      } catch (error) {
        await proxy.close().catch(() => undefined);
        await removeFolder(folder);
        await options.leftovers.pathRemoved(folder);
        throw error;
      }
      await options.leftovers.process(program.pid, "browser");
      sessions.set(id, { folder, proxy, program });
      try {
        const { endpoint, sandbox } = await firstLine(program, options.readyMs ?? READY_MS);
        if (!sandbox && !withoutSandbox) {
          withoutSandbox = true;
          log.warn("browser_without_sandbox", {});
        }
        return { id, endpoint, image: browser, warm: false };
      } catch (error) {
        await kill(program.pid);
        await end(id);
        throw error;
      }
    },

    remove: end,

    unavailable: () => (withoutSandbox ? [{ what: "sandbox", reason: "no_sandbox" }] : []),

    async removeAll(): Promise<void> {
      await Promise.all([...sessions.keys(), ...ending.keys()].map((id) => end(id)));
    },
  };
}
