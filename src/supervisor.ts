/**
 * The agent in the background: a small process that keeps `beeval executor`
 * running. When the agent says a new version is due (exit code UPDATE, the
 * version written to `agent.next`), the supervisor starts that version from
 * npm; when it stops for any other failure, it starts it again after a pause.
 * It ends when the agent ends for good: done, refused or misused.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "./messages.js";

/** The agent's way of saying "start me again as the version in `agent.next`". */
export const UPDATE = 75;

/** Codes after which starting again would only fail again. */
const FINAL: readonly number[] = [EXIT.ok, EXIT.usage, EXIT.auth];

export interface SupervisorIo {
  /** Starts the agent: this package's own when `version` is null, else that version from npm. */
  readonly start: (version: string | null) => Promise<number>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  readonly stopped: () => boolean;
}

/** The file the agent leaves the version it wants to become in. */
export const nextFile = (dir: string): string => join(dir, "agent.next");

export async function supervise(dir: string, io: SupervisorIo): Promise<number> {
  let version: string | null = null;
  let pause = 5_000;
  while (!io.stopped()) {
    const startedAt = Date.now();
    const code = await io.start(version);
    if (io.stopped()) return code;
    if (code === UPDATE) {
      let next: string | null;
      try {
        next = readFileSync(nextFile(dir), "utf8").trim() || null;
      } catch {
        next = null;
      }
      rmSync(nextFile(dir), { force: true });
      io.log(`agent ${next ?? "?"} is due; starting it`);
      version = next ?? version;
      pause = 5_000;
      continue;
    }
    if (FINAL.includes(code)) {
      io.log(`the agent ended with code ${code}; the supervisor stops`);
      return code;
    }
    // A crash soon after a start waits longer each time, up to five minutes.
    pause = Date.now() - startedAt > 10 * 60_000 ? 5_000 : Math.min(pause * 2, 5 * 60_000);
    io.log(`the agent stopped with code ${code}; starting it again in ${pause / 1000}s`);
    await io.sleep(pause);
  }
  return EXIT.ok;
}
