/**
 * The agent's background process (feature 014). `beeval start` leaves it
 * running; it is this same command started with `__daemon`.
 *
 * It registers once, with the one-time code or the pipeline token it was given
 * in its environment, and keeps the credential beeval answers in a file only
 * the user can read. From then on it dials out to beeval and serves sessions as
 * programs of this machine: browsers. Emulators and simulators are not offered
 * (D-09-047).
 *
 * It is stopped by a file. `beeval stop` writes `stop` in the agent's folder
 * and this process ends when it sees it, after closing every session and, for
 * an ephemeral agent, leaving beeval's list. A file is used because Windows
 * gives one process no signal that another can catch.
 */
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  CREDENTIAL,
  PID,
  STOP,
  configDir,
  forget,
  readState,
  readText,
  writePrivate,
  type AgentState,
} from "../state.js";
import { browserLauncher } from "./browsers.js";
import { leftovers } from "./leftovers.js";
import { log } from "./log.js";
import { startProgram } from "./processes.js";
import { startRouter } from "./router.js";
import { updater } from "./update.js";

const require = createRequire(import.meta.url);

/** This package's own version, which is the agent's. */
export function agentVersion(): string {
  try {
    return (require("../../package.json") as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

export function playwrightVersion(): string {
  return (require("playwright/package.json") as { version: string }).version;
}

/** The browsers of this package's Playwright that are on the machine now. */
export async function installedBrowsers(
  wanted: readonly string[],
): Promise<{ browser: string; playwright: string }[]> {
  const playwright = (await import("playwright")) as unknown as Record<
    string,
    { executablePath(): string } | undefined
  >;
  const version = playwrightVersion();
  return wanted
    .filter((name) => {
      try {
        return existsSync(playwright[name]?.executablePath() ?? "");
      } catch {
        return false;
      }
    })
    .map((browser) => ({ browser, playwright: version }));
}

async function register(state: AgentState, env: NodeJS.ProcessEnv): Promise<string> {
  const token = env["BEEVAL_AGENT_TOKEN"];
  const code = env["BEEVAL_AGENT_CODE"];
  if (!token && !code) throw new Error("registration refused: no code or token was given");
  const response = await fetch(`${state.server}/agent/registration`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // A pipeline registers with its reusable token; a person's start with the code.
    body: JSON.stringify({
      ...(token ? { token } : { code }),
      name: state.name,
      tags: state.tags,
      ephemeral: state.ephemeral,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 201) {
    throw new Error(
      `registration refused (${String(response.status)}): the code or token is used, expired, revoked or unknown`,
    );
  }
  return ((await response.json()) as { credential: string }).credential;
}

async function deregister(server: string, credential: string): Promise<void> {
  await fetch(`${server}/agent/deregistration`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
    signal: AbortSignal.timeout(10_000),
  })
    .then(() => log.info("router_deregistered"))
    .catch((error: unknown) => log.warn("router_deregister_failed", { detail: String(error) }));
}

export async function daemon(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const dir = configDir(env);
  const state = await readState(dir);
  if (state === null) throw new Error("the agent has no saved state; run `beeval start`");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await rm(join(dir, STOP), { force: true });
  await writePrivate(dir, PID, `${String(process.pid)}\n`);

  // Whatever an earlier run left on this machine goes before anything starts.
  const left = leftovers(dir);
  const swept = await left.sweep();
  if (swept.processes + swept.paths + swept.simulators > 0) log.info("leftovers_removed", swept);

  let credential = await readText(dir, CREDENTIAL);
  if (credential === "") {
    credential = await register(state, env);
    await writePrivate(dir, CREDENTIAL, `${credential}\n`);
  }
  // The code and the token have done their work; nothing this process starts inherits them.
  delete env["BEEVAL_AGENT_CODE"];
  delete env["BEEVAL_AGENT_TOKEN"];

  const images = await installedBrowsers(state.browsers);
  const launcher = browserLauncher({ dir, allowlist: state.allow, images, leftovers: left });
  log.info("agent_capabilities", {
    browsers: images.map((image) => image.browser),
    devices: [],
    unavailable: launcher.unavailable?.() ?? [],
  });

  const update = updater({ dir });
  let ending = false;
  let router: Awaited<ReturnType<typeof startRouter>> | null = null;

  const end = async (code: number, leave: boolean): Promise<void> => {
    if (ending) return;
    ending = true;
    await router?.stop().catch(() => undefined);
    if (leave && state.ephemeral) {
      await deregister(state.server, credential);
      await forget(dir);
    }
    await rm(join(dir, PID), { force: true });
    await rm(join(dir, STOP), { force: true });
    log.info("agent_stopped", { code });
    process.exit(code);
  };

  router = await startRouter(
    {
      server: state.server,
      credential,
      version: agentVersion(),
      allowlist: state.allow,
      capacity: state.capacity,
      onStop: (reason) => {
        // A stop this process asked for finishes in `end`.
        if (reason === "stopped") return;
        log.warn("router_stopped", { reason });
        void end(reason === "revoked" ? 3 : 4, false);
      },
      onNewer: (version) => {
        if (state.pinned || ending) return;
        void update.install(version).then((command) => {
          if (command === null || ending || (router?.sessions() ?? 0) > 0) return;
          log.info("agent_updating", { to: version });
          // The newer version takes over as the background process, with the
          // same folder and log; this one ends without leaving beeval's list.
          startProgram(process.execPath, [command, "__daemon"], {
            env,
            output: 1,
            outlives: true,
          }).child.unref();
          void end(0, false);
        });
      },
    },
    launcher,
  );
  log.info("router_started", { allowlist: state.allow.length, browsers: images.length });

  const watch = setInterval(() => {
    if (existsSync(join(dir, STOP))) {
      clearInterval(watch);
      void end(0, true);
    }
  }, 500);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void end(0, true));
  }
}

/** Runs the background process, and says why in the log when it cannot. */
export function runDaemon(): void {
  daemon().catch(async (error: unknown) => {
    log.error("agent_failed", { detail: error instanceof Error ? error.message : String(error) });
    await writeFile(join(configDir(process.env), PID), "").catch(() => undefined);
    await rm(join(configDir(process.env), PID), { force: true }).catch(() => undefined);
    process.exit(1);
  });
}
