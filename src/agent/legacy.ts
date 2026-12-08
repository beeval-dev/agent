/**
 * What an agent of the earlier kind left on this machine (feature 014, FR-040).
 *
 * Before version 2 the agent ran in containers, started from a compose file in
 * this same folder. When that file is found, the new agent asks the engine to
 * remove what the old one left and deletes the file. A machine with no engine
 * has nothing left to remove, so a failure here is not a failure of the start,
 * and nothing is said about it.
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { run as realRun, type Run } from "./processes.js";

const OLD_FILE = "compose.yaml";
const OLD_PROJECT = "beeval-agent";

/** True when something of an earlier agent was found and dealt with. */
export async function removeEarlierAgent(dir: string, run: Run = realRun): Promise<boolean> {
  const file = join(dir, OLD_FILE);
  if (!existsSync(file)) return false;
  await run("docker", ["compose", "-p", OLD_PROJECT, "-f", file, "down", "-v", "--timeout", "20"], {
    timeoutMs: 60_000,
  });
  await rm(file, { force: true });
  return true;
}
