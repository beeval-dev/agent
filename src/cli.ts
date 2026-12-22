#!/usr/bin/env node
/**
 * `beeval`: run a beeval agent on this machine, and drive beeval's tests from
 * a pipeline.
 *
 * In a pipeline it is never interactive: every input is a flag or a variable.
 * At a terminal, the agent asks one thing, once per machine: whether the
 * engine's licence is accepted. `--accept-license` answers it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, UsageError, serverOf, type Parsed } from "./args.js";
import { browserPreparer } from "./agent-browsers.js";
import { run } from "./agent/processes.js";
import { executor, readyToRun } from "./executor.js";
import { importFile, loadEngine, localDir } from "./engine-loader.js";
import { languageOf } from "./locale.js";
import { localMessages, type LocalMessages } from "./local-messages.js";
import { login, logout, withLogin, type LoginIo } from "./login.js";
import { EXIT, messagesIn } from "./messages.js";
import { ensureLicense, type LocalIo } from "./license.js";
import { withServerKey } from "./server-key.js";
import { installedWindow } from "./site-session.js";
import { nextFile, supervise, UPDATE } from "./supervisor.js";
import { testList, testRun, testStop, type Io } from "./tests.js";

const SWITCHES = new Set([
  "wait",
  "json",
  "all",
  "help",
  "headed",
  "accept-license",
  "once",
  "background",
  "stop",
]);

/** What the local commands need beyond the agent's: a terminal, a browser, a clock. */
export type Local = Omit<LocalIo, "out" | "err" | "env" | "fetch" | "language" | "m"> & {
  /** Starts the supervised agent in the background, or stops it. */
  readonly background?: (
    stop: boolean,
    m: LocalMessages,
    io: Io,
    /** Checks what an agent needs, in the terminal: null when it may start. */
    check: () => Promise<number | null>,
  ) => Promise<number>;
  /** Reads a secret without echo, or from piped standard input (slice C2). */
  readonly secret?: LoginIo["secret"];
};

/** `--lang` is read before anything is said, so even a usage error is in the right language. */
function langFlag(argv: readonly string[]): string | undefined {
  const at = argv.findIndex((arg) => arg === "--lang" || arg.startsWith("--lang="));
  if (at < 0) return undefined;
  const arg = argv[at] ?? "";
  return arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[at + 1];
}

async function acceptLicenseCommand(parsed: Parsed, io: LocalIo): Promise<number> {
  const serverUrl = serverOf(parsed, io.env);
  const token = io.env["BEEVAL_TOKEN"];
  const loaded = await loadEngine(io, token ? { url: serverUrl, token } : null);
  if (!loaded.ok) {
    io.err(loaded.failure.kind === "unauthorized" ? io.m.notFinished.unauthorized : io.m.noServer);
    return loaded.failure.kind === "unauthorized" ? EXIT.auth : EXIT.usage;
  }
  return (await ensureLicense(parsed, io, loaded.engine, true)) ?? EXIT.ok;
}

export async function main(
  argv: readonly string[],
  given: Omit<Io, "m"> & { readonly m?: Io["m"] },
  local?: Local,
): Promise<number> {
  const language = languageOf(langFlag(argv), given.env);
  const io: Io = { ...given, m: given.m ?? messagesIn(language) };
  const words = localMessages(language);
  const usage = `${words.usage}\n\n${io.m.usage}`;

  let parsed;
  try {
    parsed = parseArgs(argv, SWITCHES);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(words.needsValue(error.flag));
    io.err(usage);
    return EXIT.usage;
  }
  const command = parsed.command.join(" ");
  const reach = (env: Io["env"]): typeof fetch =>
    withServerKey(given.fetch, serverOf(parsed, env), env["BEEVAL_SERVER_KEY"]);
  const here = (env = io.env): LocalIo => {
    if (local === undefined) throw new Error("the local commands need a terminal and a browser");
    return { ...local, env, fetch: reach(env), out: io.out, err: io.err, language, m: words };
  };
  // What `beeval login` kept, beneath the variables that are set (slice C2).
  const signedIn = async (): Promise<LocalIo> => here(await withLogin(io.env));
  if (parsed.flags.has("help")) {
    io.out(usage);
    return EXIT.ok;
  }
  switch (command) {
    case "accept-license":
      return acceptLicenseCommand(parsed, await signedIn());
    case "executor":
      if (parsed.flags.has("background") || parsed.flags.has("stop")) {
        if (local?.background === undefined) throw new Error("the background needs a terminal");
        return local.background(parsed.flags.has("stop"), words, io, async () => {
          const flags = new Map([...parsed.flags].filter(([flag]) => flag !== "background"));
          const start = await readyToRun({ ...parsed, flags }, await signedIn());
          return typeof start === "number" ? start : null;
        });
      }
      return executor(parsed, { ...(await signedIn()), sleep: io.sleep });
    case "login":
      return login(parsed, {
        ...here(),
        secret: local?.secret ?? (() => Promise.resolve(null)),
      });
    case "logout":
      return logout(here());
    case "test list":
      return testList(parsed, { ...io, fetch: reach(io.env) });
    case "test run":
      return testRun(parsed, { ...io, fetch: reach(io.env) });
    case "test stop":
      return testStop(parsed, { ...io, fetch: reach(io.env) });
    default:
      (command === "" ? io.out : io.err)(usage);
      return command === "" ? EXIT.ok : EXIT.usage;
  }
}

/** The Chromium of this package's own Playwright, when it is on the machine. */
async function installedBrowser(): Promise<{ launcher: unknown; version: string } | null> {
  try {
    const { chromium } = (await import("playwright")) as {
      chromium: { executablePath(): string };
    };
    const require = createRequire(import.meta.url);
    const { version } = require("playwright/package.json") as { version: string };
    return existsSync(chromium.executablePath()) ? { launcher: chromium, version } : null;
  } catch {
    return null;
  }
}

/**
 * A secret typed at the terminal, not echoed: readline writes what is typed to
 * an output that drops it. Piped, it is the first line of standard input. The
 * same on Windows, macOS and Linux: no raw terminal mode is set by hand.
 */
async function readSecret(question: string): Promise<string | null> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] ?? null;
  }
  process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const line = createInterface({ input: process.stdin, output: silent, terminal: true });
  try {
    return await line.question("");
  } finally {
    line.close();
    process.stdout.write("\n");
  }
}

/** `npx` starting `version` of this package with these arguments. */
function fromNpm(version: string, args: readonly string[]): ChildProcess {
  return spawn("npx", ["-y", `@beeval/agent@${version}`, ...args], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

function wait(child: ChildProcess): Promise<number> {
  return new Promise((done) => {
    child.on("exit", (code) => done(code ?? 1));
    child.on("error", () => done(1));
  });
}

const pidFile = (): string => join(localDir(process.env), "agent.pid");

function running(): number | null {
  try {
    const pid = Number(readFileSync(pidFile(), "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** `executor --background` and `executor --stop`. */
async function background(
  stop: boolean,
  m: LocalMessages,
  io: Io,
  check: () => Promise<number | null>,
): Promise<number> {
  const pid = running();
  if (stop) {
    if (pid === null) {
      io.out(m.noBackground);
      return EXIT.ok;
    }
    process.kill(pid, "SIGTERM");
    rmSync(pidFile(), { force: true });
    io.out(m.stoppedBackground);
    return EXIT.ok;
  }
  if (pid !== null) {
    io.err(m.alreadyBackground(pid));
    return EXIT.usage;
  }
  const refused = await check();
  if (refused !== null) return refused;
  const dir = localDir(process.env);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "agent.log");
  const out = openSync(log, "a");
  const args = process.argv.slice(2).filter((arg) => arg !== "--background" && arg !== "executor");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "supervise", ...args], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, BEEVAL_SUPERVISED: "1" },
    windowsHide: true,
  });
  writeFileSync(pidFile(), String(child.pid));
  child.unref();
  io.out(m.background(log));
  return EXIT.ok;
}

/** The hidden `supervise` command: keeps the agent running and moves it between versions. */
async function supervisor(args: readonly string[]): Promise<number> {
  let current: ChildProcess | null = null;
  let stopped = false;
  process.on("SIGTERM", () => {
    stopped = true;
    current?.kill("SIGINT");
  });
  const here = fileURLToPath(import.meta.url);
  return supervise(localDir(process.env), {
    start: (version) => {
      current =
        version === null
          ? spawn(process.execPath, [here, "executor", ...args], { stdio: "inherit" })
          : fromNpm(version, ["executor", ...args]);
      return wait(current);
    },
    sleep: (ms) => new Promise((settle) => setTimeout(settle, ms)),
    log: (line) => process.stdout.write(`${new Date().toISOString()} supervisor: ${line}\n`),
    stopped: () => stopped,
  });
}

const entry = process.argv[1];
const direct = entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href;
if (direct && process.argv[2] === "supervise") {
  process.exitCode = await supervisor(process.argv.slice(3));
} else if (direct) {
  let interrupted = false;
  process.on("SIGINT", () => {
    // The second Ctrl+C ends the process; the first lets the run close the browser.
    if (interrupted) process.exit(130);
    interrupted = true;
  });
  const terminal = process.stdin.isTTY && process.stdout.isTTY;
  const local: Local = {
    cwd: process.cwd(),
    ask: terminal
      ? async (question) => {
          const line = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await line.question(question);
          } finally {
            line.close();
          }
        }
      : null,
    secret: readSecret,
    browser: installedBrowser,
    window: installedWindow(async () => (await import("playwright")).chromium),
    prepare: (browser, signal) => {
      const require = createRequire(import.meta.url);
      const playwright = dirname(require.resolve("playwright/package.json"));
      return browserPreparer({
        playwright: () => import("playwright"),
        playwrightCli: join(playwright, "cli.js"),
        playwrightVersion: (require("playwright/package.json") as { version: string }).version,
        run,
        fetch,
        exists: existsSync,
        dir: join(localDir(process.env), "browsers"),
        platform: process.platform,
        arch: process.arch,
      })(browser, signal);
    },
    importModule: importFile,
    interrupted: () => interrupted,
    now: () => new Date(),
    // ponytail: macOS only; Windows and Linux when an agent is seen sleeping there.
    // A lid being closed may still put the machine to sleep.
    awake: () => {
      if (process.platform !== "darwin") return () => undefined;
      const child = spawn("caffeinate", ["-i", "-s", "-w", String(process.pid)], {
        stdio: "ignore",
      });
      child.on("error", () => undefined);
      return () => child.kill();
    },
    // Supervised, the supervisor starts the new version; in a terminal, this
    // process starts it and waits, so the terminal and Ctrl+C stay as they were.
    relaunch: (version) => {
      if (process.env["BEEVAL_SUPERVISED"] === "1") {
        writeFileSync(nextFile(localDir(process.env)), version);
        return Promise.resolve(UPDATE);
      }
      return wait(fromNpm(version, process.argv.slice(2)));
    },
    background,
  };
  process.exitCode = await main(
    process.argv.slice(2),
    {
      env: process.env,
      fetch,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      sleep: (ms) => new Promise((settle) => setTimeout(settle, ms)),
    },
    local,
  );
}
