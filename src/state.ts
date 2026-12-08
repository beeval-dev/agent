/**
 * What the agent keeps in its folder, in the user's config directory, readable
 * by the user alone (directory 0700, files 0600).
 *
 * `state.json` holds no secret: the one-time code or the pipeline token reaches
 * the background process through its environment, once. The agent's own
 * credential is in `credential`, a file of its own with the same permissions,
 * and is never an argument of any program.
 */
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AgentState {
  readonly server: string;
  readonly name: string;
  readonly allow: readonly string[];
  readonly tags: readonly string[];
  /** Web sessions at once. */
  readonly capacity: number;
  readonly browsers: readonly string[];
  readonly ephemeral: boolean;
  /** Held on its version: it does not update itself. */
  readonly pinned: boolean;
}

export function configDir(env: Readonly<Record<string, string | undefined>>): string {
  if (env["BEEVAL_AGENT_HOME"]) return env["BEEVAL_AGENT_HOME"];
  if (process.platform === "win32" && env["APPDATA"]) return join(env["APPDATA"], "beeval-agent");
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "beeval-agent");
}

const STATE = "state.json";
export const CREDENTIAL = "credential";
export const PID = "agent.pid";
export const LOG = "agent.log";
export const STOP = "stop";

export async function writePrivate(dir: string, file: string, text: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const path = join(dir, file);
  await writeFile(path, text, { mode: 0o600 });
  // `mode` applies only when the file is created; an existing one is narrowed too.
  await chmod(path, 0o600);
  return path;
}

export async function readState(dir: string): Promise<AgentState | null> {
  try {
    const kept = JSON.parse(await readFile(join(dir, STATE), "utf8")) as Partial<AgentState>;
    if (typeof kept.server !== "string" || typeof kept.name !== "string") return null;
    // A state written by an earlier version lacks what this one added.
    return {
      server: kept.server,
      name: kept.name,
      allow: Array.isArray(kept.allow) ? kept.allow : [],
      tags: Array.isArray(kept.tags) ? kept.tags : [],
      capacity: Number.isInteger(kept.capacity) ? (kept.capacity as number) : 2,
      browsers:
        Array.isArray(kept.browsers) && kept.browsers.length > 0 ? kept.browsers : ["chromium"],
      ephemeral: kept.ephemeral === true,
      pinned: kept.pinned === true,
    };
  } catch {
    return null;
  }
}

export function saveState(dir: string, state: AgentState): Promise<string> {
  return writePrivate(dir, STATE, `${JSON.stringify(state, null, 2)}\n`);
}

export async function readText(dir: string, file: string): Promise<string> {
  return (await readFile(join(dir, file), "utf8").catch(() => "")).trim();
}

/** The process id of the background process, or null when none was written. */
export async function readPid(dir: string): Promise<number | null> {
  const pid = Number(await readText(dir, PID));
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** An ephemeral agent leaves nothing behind when its job stops it. */
export async function forget(dir: string): Promise<void> {
  for (const file of [STATE, CREDENTIAL]) await rm(join(dir, file), { force: true });
}
