/**
 * `beeval start | stop | restart | status`: the agent as a background process
 * of this machine (feature 014). Nothing else has to be installed.
 *
 * Whether the agent is connected, and what it can run, is read from its own
 * log lines (`router_connected`, `router_disconnected`, `router_sessions`,
 * `agent_capabilities`, and the `agent_failed` it writes when registration is
 * refused), so the command needs no access to beeval beyond what the agent has.
 */
import { randomBytes } from "node:crypto";
import { openSync, closeSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installedBrowsers } from "./agent/daemon.js";
import { removeEarlierAgent } from "./agent/legacy.js";
import { alive, killTree, run, startProgram } from "./agent/processes.js";
import { enabled, hostList, option, type Parsed } from "./args.js";
import { EXIT, type Messages } from "./messages.js";
import {
  CREDENTIAL,
  LOG,
  PID,
  STOP,
  configDir,
  forget,
  readPid,
  readState,
  readText,
  saveState,
  type AgentState,
} from "./state.js";

export const BROWSERS = ["chromium", "firefox", "webkit"] as const;

/** Options that only chose how containers were run, and the app sessions of the local mobile engine (D-09-047). Accepted and ignored until version 3. */
export const RETIRED = ["repository", "subnet", "no-pull", "app-capacity"] as const;

/** What the command asks of the machine. A fake in the unit suite. */
export interface Host {
  /** Starts the background process with these extra variables and returns at once. */
  spawn(dir: string, secrets: Readonly<Record<string, string>>): Promise<void>;
  alive(pid: number): boolean;
  kill(pid: number): Promise<void>;
  /** The browsers of `wanted` that are on the machine. */
  browsers(wanted: readonly string[]): Promise<string[]>;
  /** Downloads the missing browsers. False when it could not. */
  installBrowsers(missing: readonly string[]): Promise<boolean>;
  /** Removes what an agent of the earlier kind left. */
  removeEarlier(dir: string): Promise<boolean>;
}

export interface Io {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly host: Host;
  readonly fetch: typeof fetch;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly m: Messages;
}

const require = createRequire(import.meta.url);

export const realHost: Host = {
  async spawn(dir, secrets) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // A new log for each start: `status` reads what this start said.
    const log = openSync(join(dir, LOG), "w", 0o600);
    try {
      const command = join(dirname(fileURLToPath(import.meta.url)), "cli.js");
      const started = startProgram(process.execPath, [command, "__daemon"], {
        env: secrets,
        output: log,
        outlives: true,
      });
      started.child.unref();
    } finally {
      closeSync(log);
    }
  },
  alive,
  kill: killTree,
  browsers: async (wanted) => (await installedBrowsers(wanted)).map((image) => image.browser),
  async installBrowsers(missing) {
    const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
    const result = await run(process.execPath, [cli, "install", ...missing], {
      timeoutMs: 20 * 60_000,
    });
    return result.code === 0;
  },
  removeEarlier: (dir) => removeEarlierAgent(dir),
};

export interface Status {
  readonly schema: 2;
  readonly agent: {
    readonly state: "running" | "stopped";
    readonly connected: boolean | null;
  };
  readonly sessionsInUse: number | null;
  readonly capacity: number | null;
  readonly server: string | null;
  readonly allow: readonly string[];
  readonly ephemeral: boolean;
  readonly runs: {
    readonly browsers: readonly string[];
    readonly android: readonly string[];
    readonly ios: readonly string[];
  };
  /** What this system could run and this machine cannot, with a closed reason. */
  readonly unavailable: readonly { readonly what: string; readonly reason: string }[];
}

interface Said {
  connected: boolean | null;
  inUse: number | null;
  failed: string | null;
  refused: boolean;
  browsers: string[];
  android: string[];
  ios: string[];
  unavailable: { what: string; reason: string }[];
}

/** What the agent last said about itself in its log. */
async function agentSays(dir: string): Promise<Said> {
  const said: Said = {
    connected: null,
    inUse: null,
    failed: null,
    refused: false,
    browsers: [],
    android: [],
    ios: [],
    unavailable: [],
  };
  const text = await readFile(join(dir, LOG), "utf8").catch(() => "");
  for (const line of text.split("\n").slice(-500)) {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const event = entry["event"];
    if (event === "router_connected") said.connected = true;
    if (event === "router_disconnected") said.connected = false;
    if (event === "router_sessions" && typeof entry["inUse"] === "number") {
      said.inUse = entry["inUse"];
    }
    if (event === "router_started" && said.browsers.length === 0) said.inUse = said.inUse ?? 0;
    if (event === "agent_capabilities") {
      const devices = (entry["devices"] ?? []) as { platform?: string; versions?: string[] }[];
      said.browsers = ((entry["browsers"] ?? []) as unknown[]).map(String);
      said.android = devices.find((d) => d.platform === "android")?.versions ?? [];
      said.ios = devices.find((d) => d.platform === "ios")?.versions ?? [];
      said.unavailable = ((entry["unavailable"] ?? []) as { what?: string; reason?: string }[]).map(
        (u) => ({ what: String(u.what), reason: String(u.reason) }),
      );
    }
    if (event === "agent_failed" || event === "router_stopped") {
      said.failed = String(entry["detail"] ?? entry["reason"] ?? "");
      said.refused = /refused/.test(said.failed);
    }
  }
  return said;
}

async function running(io: Io, dir: string): Promise<number | null> {
  const pid = await readPid(dir);
  return pid !== null && io.host.alive(pid) ? pid : null;
}

export async function status(io: Io): Promise<Status> {
  const dir = configDir(io.env);
  const state = await readState(dir);
  const up = (await running(io, dir)) !== null;
  const said = await agentSays(dir);
  return {
    schema: 2,
    agent: { state: up ? "running" : "stopped", connected: up ? said.connected : null },
    sessionsInUse: up ? (said.inUse ?? 0) : null,
    capacity: state?.capacity ?? null,
    server: state?.server ?? null,
    allow: state?.allow ?? [],
    ephemeral: state?.ephemeral ?? false,
    runs: up
      ? { browsers: said.browsers, android: said.android, ios: said.ios }
      : { browsers: [], android: [], ios: [] },
    unavailable: up ? said.unavailable : [],
  };
}

export function printStatus(io: Io, s: Status, json: boolean): void {
  if (json) {
    io.out(JSON.stringify(s));
    return;
  }
  const l = io.m.status;
  io.out(l.agent(l.states[s.agent.state] ?? s.agent.state));
  io.out(l.connected(s.agent.connected));
  io.out(l.sessions(s.sessionsInUse, s.capacity));
  io.out(l.server(s.server));
  io.out(l.allow(s.allow));
  if (s.agent.state !== "running") return;
  if (s.runs.browsers.length > 0) io.out(l.browsers(s.runs.browsers));
  if (s.runs.android.length > 0) io.out(l.android(s.runs.android));
  if (s.runs.ios.length > 0) io.out(l.ios(s.runs.ios));
  for (const missing of s.unavailable) {
    const what = l.what[missing.what] ?? missing.what;
    io.out(l.unavailable(what, l.reasons[missing.reason] ?? missing.reason));
  }
}

function positive(text: string | undefined, fallback: number): number {
  const value = Number(text);
  return text !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** The state of this start: the saved one, with whatever the flags change. */
function stateFrom(parsed: Parsed, io: Io, saved: AgentState | null): AgentState | string {
  const server = option(parsed, io.env, "server", "BEEVAL_SERVER") ?? saved?.server;
  if (server === undefined) return io.m.noServer;
  const allowText = option(parsed, io.env, "allow", "BEEVAL_AGENT_ALLOW");
  const allow = allowText === undefined ? (saved?.allow ?? []) : hostList(allowText);
  if (allow.length === 0) return io.m.noAllow;
  const ephemeral = enabled(parsed, io.env, "ephemeral", "BEEVAL_AGENT_EPHEMERAL");
  const tagsText = option(parsed, io.env, "tags", "BEEVAL_AGENT_TAGS");
  const browsersText = option(parsed, io.env, "browsers", "BEEVAL_AGENT_BROWSERS");
  const browsers =
    browsersText === undefined ? (saved?.browsers ?? ["chromium"]) : hostList(browsersText);
  const unknown = browsers.find((name) => !(BROWSERS as readonly string[]).includes(name));
  if (unknown !== undefined) return io.m.unknownBrowser(unknown, BROWSERS);
  const name =
    option(parsed, io.env, "name", "BEEVAL_AGENT_NAME") ??
    (ephemeral ? undefined : saved?.name) ??
    (ephemeral ? `ci-${hostname()}-${randomBytes(3).toString("hex")}` : hostname())
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .slice(0, 100);
  return {
    server: server.replace(/\/$/, ""),
    name,
    allow,
    tags: tagsText === undefined ? (saved?.tags ?? []) : hostList(tagsText),
    capacity: positive(
      option(parsed, io.env, "capacity", "BEEVAL_AGENT_CAPACITY"),
      saved?.capacity ?? 2,
    ),
    browsers: browsers.length > 0 ? browsers : ["chromium"],
    ephemeral,
    pinned: enabled(parsed, io.env, "pin", "BEEVAL_AGENT_PIN") || (saved?.pinned ?? false),
  };
}

export async function start(parsed: Parsed, io: Io): Promise<number> {
  const dir = configDir(io.env);
  for (const flag of RETIRED) {
    if (parsed.flags.has(flag)) io.err(io.m.retired(flag));
  }
  // Idempotent: a running agent is reported, not started twice.
  if ((await running(io, dir)) !== null) {
    io.out(io.m.alreadyRunning);
    printStatus(io, await status(io), enabled(parsed, io.env, "json"));
    return EXIT.ok;
  }

  const saved = await readState(dir);
  const state = stateFrom(parsed, io, saved);
  if (typeof state === "string") {
    io.err(state);
    return EXIT.usage;
  }
  const code = option(parsed, io.env, "code", "BEEVAL_AGENT_CODE");
  const token = option(parsed, io.env, "token", "BEEVAL_AGENT_TOKEN");
  // An ephemeral agent always registers afresh: a credential left from an
  // earlier agent on this machine would otherwise be reused instead of the token.
  if (state.ephemeral) await rm(join(dir, CREDENTIAL), { force: true });
  const registered = (await readText(dir, CREDENTIAL)) !== "";
  // The first start registers; later ones reuse the credential in the folder.
  if (!registered && code === undefined && token === undefined) {
    io.err(io.m.noRegistration);
    return EXIT.usage;
  }
  // A new code means a new registration, such as the one that replaces an agent.
  if (registered && code !== undefined) await rm(join(dir, CREDENTIAL), { force: true });

  try {
    const answer = await io.fetch(`${state.server}/healthz`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!answer.ok) throw new Error(String(answer.status));
  } catch {
    io.err(io.m.unreachable(state.server));
    return EXIT.unreachable;
  }

  await io.host.removeEarlier(dir);
  const present = await io.host.browsers(state.browsers);
  const missing = state.browsers.filter((name) => !present.includes(name));
  if (missing.length > 0) {
    io.out(io.m.downloading(missing));
    if (!(await io.host.installBrowsers(missing))) {
      io.err(io.m.browserFailed(missing));
      return EXIT.machine;
    }
  }

  await saveState(dir, state);
  await rm(join(dir, STOP), { force: true });
  await rm(join(dir, PID), { force: true });
  // Secrets travel in the environment of the background process, never in a file or an argument.
  const secrets: Record<string, string> = {};
  if (code !== undefined) secrets["BEEVAL_AGENT_CODE"] = code;
  if (token !== undefined) secrets["BEEVAL_AGENT_TOKEN"] = token;
  await io.host.spawn(dir, secrets);
  io.out(io.m.started);

  if (!enabled(parsed, io.env, "wait", "BEEVAL_AGENT_WAIT")) return EXIT.ok;
  const seconds = Number(option(parsed, io.env, "timeout", "BEEVAL_AGENT_TIMEOUT") ?? "120");
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const says = await agentSays(dir);
    if (says.connected === true) {
      io.out(io.m.connected);
      return EXIT.ok;
    }
    if (says.failed !== null) {
      // A registration that failed leaves nothing running.
      const pid = await readPid(dir);
      if (pid !== null) await io.host.kill(pid);
      if (saved === null || state.ephemeral) await forget(dir);
      if (says.refused) {
        io.err(io.m.refused(says.failed));
        return EXIT.refused;
      }
      io.err(io.m.agentFailed(says.failed));
      return EXIT.router;
    }
    if (Date.now() > deadline) {
      io.err(io.m.timeout(seconds, join(dir, LOG)));
      return EXIT.timeout;
    }
    await io.sleep(1000);
  }
}

export async function stop(io: Io): Promise<number> {
  const dir = configDir(io.env);
  const pid = await running(io, dir);
  if (pid === null) {
    io.out(io.m.notRunning);
    return EXIT.ok;
  }
  // The agent ends when it sees this file, after closing its sessions and, when
  // ephemeral, leaving beeval's list.
  await writeFile(join(dir, STOP), "");
  for (let waited = 0; waited < 20_000 && io.host.alive(pid); waited += 250) await io.sleep(250);
  if (io.host.alive(pid)) await io.host.kill(pid);
  await rm(join(dir, STOP), { force: true });
  await rm(join(dir, PID), { force: true });
  io.out(io.m.stopped);
  return EXIT.ok;
}
