/**
 * Starting and ending the programs the agent runs: a browser server, an
 * emulator, an Appium server.
 *
 * Ending is the part that matters. A browser has helper processes, an emulator
 * has its virtual machine, and killing only the parent leaves them running on
 * the person's machine. So a program is always ended with everything it
 * started: on Windows by the system's own tree kill, elsewhere by starting it
 * as the leader of a process group and signalling the group.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";

export interface Started {
  readonly pid: number;
  readonly child: ChildProcess;
  /** Resolves when the program has ended, however it ended. */
  readonly ended: Promise<void>;
}

export interface StartOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  /** `pipe` to talk to it, a file descriptor to keep what it prints, `ignore` otherwise. */
  readonly stdin?: "pipe" | "ignore";
  readonly output?: "pipe" | "ignore" | number;
  /**
   * Leaves the program running when the one that started it, and its terminal,
   * are gone. On Windows a program otherwise shares its starter's console and
   * ends with it when the window is closed.
   */
  readonly outlives?: boolean;
}

/** Starts a program with no window, as the leader of its own group. */
export function startProgram(
  command: string,
  args: readonly string[],
  options: StartOptions = {},
): Started {
  const output = options.output ?? "ignore";
  const child = spawn(command, [...args], {
    env: { ...process.env, ...options.env },
    cwd: options.cwd,
    stdio: [options.stdin ?? "ignore", output, output],
    windowsHide: true,
    detached: options.outlives === true || process.platform !== "win32",
  });
  const ended = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  return { pid: child.pid ?? 0, child, ended };
}

/** Whether a process with this id is running now. */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ends a program and everything it started. Never throws: gone already is the goal. */
export function killTree(pid: number): Promise<void> {
  if (!alive(pid)) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () =>
        resolve(),
      );
    });
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
      break;
    } catch {
      // Not a group leader, or gone between the check and the signal.
    }
  }
  return Promise.resolve();
}

/** The name of the program a process id belongs to, lower case, or "" when there is none. */
export function programOf(pid: number): Promise<string> {
  return new Promise((resolve) => {
    const done = (_error: unknown, stdout: string): void => resolve(stdout.trim().toLowerCase());
    if (process.platform === "win32") {
      execFile(
        "tasklist",
        ["/FI", `PID eq ${String(pid)}`, "/FO", "CSV", "/NH"],
        { windowsHide: true },
        (error, stdout) => done(error, /^"([^"]+)"/.exec(stdout.trim())?.[1] ?? ""),
      );
    } else {
      execFile("ps", ["-p", String(pid), "-o", "comm="], done);
    }
  });
}

/** Runs a command to its end and returns what it printed. A missing command is `code: 127`. */
export function run(
  command: string,
  args: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs?: number;
    /** Ends the program when aborted. */
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        env: { ...process.env, ...options.env },
        timeout: options.timeoutMs ?? 30_000,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : (error as NodeJS.ErrnoException).code === "ENOENT"
              ? 127
              : typeof (error as { code?: unknown }).code === "number"
                ? (error as { code: number }).code
                : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

export type Run = typeof run;
