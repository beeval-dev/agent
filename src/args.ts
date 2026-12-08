/**
 * Flags of the `beeval` command. Every input is a flag or an environment
 * variable, so a pipeline never meets a prompt; a flag wins over its variable.
 */

export interface Parsed {
  readonly command: string[];
  readonly flags: ReadonlyMap<string, string | true>;
  /** Every value a flag was given, in order, for the flags that may repeat (`--out`). */
  readonly every: ReadonlyMap<string, readonly string[]>;
  readonly positionals: readonly string[];
}

/** `--name value`, `--name=value`, `--switch`; the first bare words are the command. */
export function parseArgs(argv: readonly string[], switches: ReadonlySet<string>): Parsed {
  const flags = new Map<string, string | true>();
  const every = new Map<string, string[]>();
  const keep = (name: string, value: string): void => {
    flags.set(name, value);
    every.set(name, [...(every.get(name) ?? []), value]);
  };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--")) {
      const [name = "", inline] = arg.slice(2).split(/=(.*)/s, 2);
      if (inline !== undefined) keep(name, inline);
      else if (switches.has(name)) flags.set(name, true);
      else {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new UsageError(name);
        }
        keep(name, value);
        i++;
      }
    } else words.push(arg);
  }
  const depth = words[0] === "test" ? 2 : 1;
  return { command: words.slice(0, depth), flags, every, positionals: words.slice(depth) };
}

/** A flag that takes a value was given none. The command says so in the person's language. */
export class UsageError extends Error {
  readonly flag: string;
  constructor(flag: string) {
    super(`--${flag} needs a value.`);
    this.flag = flag;
  }
}

/** A flag, else its environment variable, else undefined. */
export function option(
  parsed: Parsed,
  env: Readonly<Record<string, string | undefined>>,
  flag: string,
  variable: string,
): string | undefined {
  const value = parsed.flags.get(flag);
  if (typeof value === "string") return value;
  const fromEnv = env[variable];
  return fromEnv === undefined || fromEnv === "" ? undefined : fromEnv;
}

/** The beeval server when neither --server nor BEEVAL_SERVER names one. */
export const DEFAULT_SERVER = "https://beeval.dev/api";

/** The server to talk to: --server, then BEEVAL_SERVER, then beeval.dev. */
export function serverOf(
  parsed: Parsed,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return option(parsed, env, "server", "BEEVAL_SERVER") ?? DEFAULT_SERVER;
}

/** A switch, or its variable set to `true`/`1`. */
export function enabled(
  parsed: Parsed,
  env: Readonly<Record<string, string | undefined>>,
  flag: string,
  variable?: string,
): boolean {
  if (parsed.flags.get(flag) === true || parsed.flags.get(flag) === "true") return true;
  const value = variable === undefined ? undefined : env[variable];
  return value === "true" || value === "1";
}

/** Hosts separated by commas or spaces, lower case, without duplicates. */
export function hostList(text: string | undefined): string[] {
  return [
    ...new Set(
      (text ?? "")
        .split(/[\s,]+/)
        .map((host) => host.trim().toLowerCase())
        .filter((host) => host !== ""),
    ),
  ];
}
