/**
 * Running a program to its end, as the browser download does: what it printed
 * and how it ended, with no window on Windows.
 */
import { execFile } from "node:child_process";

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
