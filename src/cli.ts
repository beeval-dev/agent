#!/usr/bin/env node
/**
 * `beeval`: run a beeval agent on this machine, and drive beeval's tests from
 * a pipeline.
 *
 * In a pipeline it is never interactive: every input is a flag or a variable.
 * At a terminal, the agent asks one thing, once per machine: whether the
 * engine's licence is accepted. `--accept-license` answers it.
 */
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { parseArgs, UsageError, enabled, type Parsed } from "./args.js";
import { printStatus, realHost, start, status, stop, type Io } from "./agent.js";
import { browserPreparer } from "./agent-browsers.js";
import { runDaemon } from "./agent/daemon.js";
import { run } from "./agent/processes.js";
import { executor } from "./executor.js";
import { importFile, loadEngine, localDir } from "./engine-loader.js";
import { languageOf } from "./locale.js";
import { localMessages } from "./local-messages.js";
import { login, logout, withLogin, type LoginIo } from "./login.js";
import { EXIT, messagesIn } from "./messages.js";
import { ensureLicense, type LocalIo } from "./license.js";
import { testList, testRun, testStop } from "./tests.js";

const SWITCHES = new Set([
  "ephemeral",
  "wait",
  "json",
  "all",
  "no-pull",
  "pin",
  "help",
  "headed",
  "accept-license",
  "once",
]);

/** What the local commands need beyond the agent's: a terminal, a browser, a clock. */
export type Local = Omit<LocalIo, "out" | "err" | "env" | "fetch" | "language" | "m"> & {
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
  const serverUrl = io.env["BEEVAL_SERVER"];
  const token = io.env["BEEVAL_TOKEN"];
  const loaded = await loadEngine(io, serverUrl && token ? { url: serverUrl, token } : null);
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
  const here = (env = io.env): LocalIo => {
    if (local === undefined) throw new Error("the local commands need a terminal and a browser");
    return { ...local, env, fetch: io.fetch, out: io.out, err: io.err, language, m: words };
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
      return executor(parsed, { ...(await signedIn()), sleep: io.sleep });
    case "login":
      return login(parsed, {
        ...here(),
        secret: local?.secret ?? (() => Promise.resolve(null)),
      });
    case "logout":
      return logout(here());
    case "start":
      return start(parsed, io);
    case "stop":
      return stop(io);
    case "restart": {
      const stopped = await stop(io);
      return stopped === EXIT.ok ? start(parsed, io) : stopped;
    }
    case "status": {
      const s = await status(io);
      printStatus(io, s, enabled(parsed, io.env, "json"));
      return EXIT.ok;
    }
    case "test list":
      return testList(parsed, io);
    case "test run":
      return testRun(parsed, io);
    case "test stop":
      return testStop(parsed, io);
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

const entry = process.argv[1];
const direct = entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href;
// The agent's background process is this same command, started by `beeval start`.
if (direct && process.argv[2] === "__daemon") {
  runDaemon();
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
  };
  process.exitCode = await main(
    process.argv.slice(2),
    {
      env: process.env,
      host: realHost,
      fetch,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      sleep: (ms) => new Promise((settle) => setTimeout(settle, ms)),
    },
    local,
  );
}
