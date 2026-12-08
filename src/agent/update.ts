/**
 * The agent updates itself between sessions (feature 007 FR-029, feature 014
 * FR-023, research R11).
 *
 * When beeval names a newer version and no session is open, the agent installs
 * that version of this package into `versions/<version>/` in its own folder,
 * and hands over to it: the caller starts the new one as the background process
 * and ends. An agent started with `--pin` never does this.
 *
 * An install that fails is not retried at once. beeval repeats the newest
 * version on every report, and an agent behind a registry it cannot reach
 * would otherwise run the installer after every session.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { run as realRun, type Run } from "./processes.js";

export const PACKAGE = "@beeval/agent";
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

const VERSION = /^\d+\.\d+\.\d+$/;

/** `npm`, run with this process's own Node, so no shell and no `.cmd` is involved. */
export function npmCli(
  node: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const beside = dirname(node);
  const candidates = [
    join(beside, "node_modules", "npm", "bin", "npm-cli.js"),
    join(beside, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return candidates.find(exists) ?? null;
}

export interface Updater {
  /** The command file of the newer version, once installed; null when it could not be. */
  install(version: string): Promise<string | null>;
}

export function updater(options: {
  readonly dir: string;
  readonly run?: Run;
  readonly npm?: string | null;
  readonly now?: () => number;
}): Updater {
  const run = options.run ?? realRun;
  const now = options.now ?? Date.now;
  const failedAt = new Map<string, number>();
  let busy = false;

  return {
    async install(version) {
      // The version comes from the server. It is used in a path and an argument.
      if (!VERSION.test(version) || busy) return null;
      const failed = failedAt.get(version);
      if (failed !== undefined && now() - failed < RETRY_AFTER_MS) return null;
      const npm = options.npm === undefined ? npmCli() : options.npm;
      if (npm === null) return null;
      busy = true;
      try {
        const home = join(options.dir, "versions", version);
        const command = join(home, "node_modules", "@beeval", "agent", "dist", "cli.js");
        if (existsSync(command)) return command;
        await mkdir(home, { recursive: true, mode: 0o700 });
        await writeFile(
          join(home, "package.json"),
          `${JSON.stringify({ name: "beeval-agent-version", private: true }, null, 2)}\n`,
        );
        const result = await run(
          process.execPath,
          [
            npm,
            "install",
            "--prefix",
            home,
            "--no-audit",
            "--no-fund",
            "--loglevel",
            "error",
            `${PACKAGE}@${version}`,
          ],
          { timeoutMs: 15 * 60_000 },
        );
        if (result.code !== 0 || !existsSync(command)) {
          failedAt.set(version, now());
          return null;
        }
        return command;
      } finally {
        busy = false;
      }
    },
  };
}
