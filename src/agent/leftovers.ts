/**
 * What the agent started and has not ended yet, written down (feature 014, FR-018).
 *
 * A session normally removes what it made. A killed agent, a crash or a power
 * loss does not get the chance. So every program, session folder and virtual
 * device is recorded here when it is made and struck when it is removed, and
 * the next start removes whatever is still listed.
 *
 * A process id is reused by the system. Before killing a recorded one the agent
 * checks that it still belongs to the kind of program it started; a browser the
 * person opened that happened to get the same number is left alone.
 */
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { alive, killTree, programOf } from "./processes.js";

export interface Recorded {
  readonly processes: readonly { readonly pid: number; readonly kind: string }[];
  /** Folders and files to remove, absolute. */
  readonly paths: readonly string[];
  /** iOS simulators the agent created, by identifier. */
  readonly simulators: readonly string[];
}

const EMPTY: Recorded = { processes: [], paths: [], simulators: [] };
const FILE = "leftovers.json";
export const SESSIONS = "sessions";

/** The programs the agent starts, by the name the system reports for them. */
const OURS = /node|chrom|headless|firefox|webkit|playwright|qemu|emulator|crashpad|appium|adb/;

export interface Ports {
  readonly alive: (pid: number) => boolean;
  readonly killTree: (pid: number) => Promise<void>;
  readonly programOf: (pid: number) => Promise<string>;
  readonly deleteSimulator: (id: string) => Promise<void>;
}

const real: Ports = { alive, killTree, programOf, deleteSimulator: () => Promise.resolve() };

export function leftovers(dir: string, ports: Partial<Ports> = {}) {
  const io = { ...real, ...ports };
  const file = join(dir, FILE);
  let state: Recorded = EMPTY;
  // Writes follow each other, so two sessions ending together do not interleave.
  let writing: Promise<void> = Promise.resolve();

  const save = (): Promise<void> => {
    const text = `${JSON.stringify(state, null, 2)}\n`;
    writing = writing
      .then(() => mkdir(dir, { recursive: true, mode: 0o700 }))
      .then(() => writeFile(file, text, { mode: 0o600 }))
      .catch(() => undefined);
    return writing;
  };

  return {
    async read(): Promise<Recorded> {
      try {
        const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<Recorded>;
        return {
          processes: Array.isArray(parsed.processes) ? parsed.processes : [],
          paths: Array.isArray(parsed.paths) ? parsed.paths : [],
          simulators: Array.isArray(parsed.simulators) ? parsed.simulators : [],
        };
      } catch {
        return EMPTY;
      }
    },
    process(pid: number, kind: string): Promise<void> {
      state = { ...state, processes: [...state.processes, { pid, kind }] };
      return save();
    },
    processEnded(pid: number): Promise<void> {
      state = { ...state, processes: state.processes.filter((p) => p.pid !== pid) };
      return save();
    },
    path(path: string): Promise<void> {
      state = { ...state, paths: [...state.paths, path] };
      return save();
    },
    pathRemoved(path: string): Promise<void> {
      state = { ...state, paths: state.paths.filter((p) => p !== path) };
      return save();
    },
    simulator(id: string): Promise<void> {
      state = { ...state, simulators: [...state.simulators, id] };
      return save();
    },
    simulatorRemoved(id: string): Promise<void> {
      state = { ...state, simulators: state.simulators.filter((s) => s !== id) };
      return save();
    },

    /** Removes everything an earlier run of the agent left. Returns how much it found. */
    async sweep(): Promise<{ processes: number; paths: number; simulators: number }> {
      const found = await this.read();
      let processes = 0;
      for (const { pid } of found.processes) {
        if (!io.alive(pid)) continue;
        if (!OURS.test(await io.programOf(pid))) continue;
        await io.killTree(pid);
        processes += 1;
      }
      for (const id of found.simulators) await io.deleteSimulator(id).catch(() => undefined);
      const sessions = join(dir, SESSIONS);
      const folders = await readdir(sessions).catch(() => [] as string[]);
      const paths = [...new Set([...found.paths, ...folders.map((name) => join(sessions, name))])];
      for (const path of paths) await removeFolder(path);
      state = EMPTY;
      await save();
      return { processes, paths: paths.length, simulators: found.simulators.length };
    },
  };
}

export type Leftovers = ReturnType<typeof leftovers>;

/**
 * Removes a folder a program may still be letting go of. On Windows a browser
 * that just exited keeps its profile locked for a moment, so the removal is
 * tried again a few times before giving up; what is left is swept on the next
 * start.
 */
export async function removeFolder(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(
    () => undefined,
  );
}
