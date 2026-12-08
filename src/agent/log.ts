/**
 * The agent's log: one JSON object per line on standard output, which
 * `beeval start` points at the agent's log file. `beeval status` reads the
 * events back. Nothing of a page, a screen or a secret is ever written here.
 */
type Fields = Readonly<Record<string, unknown>>;

function write(level: string, event: string, fields: Fields): void {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), level, event, ...fields })}\n`,
  );
}

export const log = {
  info: (event: string, fields: Fields = {}): void => write("info", event, fields),
  warn: (event: string, fields: Fields = {}): void => write("warn", event, fields),
  error: (event: string, fields: Fields = {}): void => write("error", event, fields),
};
