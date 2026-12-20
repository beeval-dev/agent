/**
 * Slice C2. `beeval login` and `beeval logout`: the server and the token, kept
 * for the person so they need not export them in every terminal.
 *
 * Kept in `login.json` in the folder the command keeps its own files in
 * (`localDir`: the user's config directory, or %APPDATA% on Windows), readable
 * by the user alone: the folder 0700 and the file 0600. On Windows the folder is in the user's profile, which only that
 * user can read; the modes are ignored there and nothing else is needed.
 *
 * The token is read from the terminal without echo, or from standard input when
 * it is piped, never from an option: an option lands in the shell's history.
 * It is never printed. An environment variable wins over what is kept.
 */
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serverOf, type Parsed } from "./args.js";
import { localDir } from "./engine-loader.js";
import { EXIT } from "./messages.js";
import type { LocalIo } from "./license.js";

const FILE = "login.json";

/** Writes a file only this user can read, in a folder only this user can open. */
export async function writePrivate(dir: string, file: string, text: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const path = join(dir, file);
  await writeFile(path, text, { mode: 0o600 });
  // `mode` applies only when the file is created; an existing one is narrowed too.
  await chmod(path, 0o600);
  return path;
}

export interface Login {
  readonly server: string;
  readonly token: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export function loginFile(env: Env): string {
  return join(localDir(env), FILE);
}

/** What `beeval login` kept, or null when nothing was, or it cannot be read. */
export async function readLogin(env: Env): Promise<Login | null> {
  try {
    const kept = JSON.parse(await readFile(loginFile(env), "utf8")) as Partial<Login>;
    return typeof kept.server === "string" && typeof kept.token === "string"
      ? { server: kept.server, token: kept.token }
      : null;
  } catch {
    return null;
  }
}

/**
 * The environment with what `beeval login` kept beneath it: a variable that is
 * set wins.
 */
export async function withLogin(env: Env): Promise<Env> {
  const kept = await readLogin(env);
  if (kept === null) return env;
  const set = (name: string): boolean => (env[name] ?? "") !== "";
  return {
    ...env,
    ...(set("BEEVAL_SERVER") ? {} : { BEEVAL_SERVER: kept.server }),
    ...(set("BEEVAL_TOKEN") ? {} : { BEEVAL_TOKEN: kept.token }),
  };
}

export interface LoginIo extends LocalIo {
  /** Reads a secret: from the terminal without echo, or from piped standard input. */
  readonly secret: (question: string) => Promise<string | null>;
}

export async function login(parsed: Parsed, io: LoginIo): Promise<number> {
  const m = io.m.login;
  for (const flag of parsed.flags.keys()) {
    if (flag !== "server" && flag !== "lang") {
      io.err(io.m.unknownOption(flag));
      return EXIT.usage;
    }
  }
  if (parsed.positionals.length > 0) {
    io.err(m.noArgument);
    return EXIT.usage;
  }
  const server = serverOf(parsed, io.env);
  if (!/^https?:\/\/\S+$/.test(server)) {
    io.err(io.m.noServer);
    return EXIT.usage;
  }
  const token = ((await io.secret(m.ask)) ?? "").trim();
  if (token === "" || /\s/.test(token)) {
    io.err(m.noToken);
    return EXIT.usage;
  }
  const file = await writePrivate(localDir(io.env), FILE, `${JSON.stringify({ server, token })}\n`);
  io.out(m.saved(server, file));
  return EXIT.ok;
}

export async function logout(io: LocalIo): Promise<number> {
  const file = loginFile(io.env);
  const kept = (await readLogin(io.env)) !== null;
  await rm(file, { force: true });
  io.out(kept ? io.m.login.removed(file) : io.m.login.nothing);
  return EXIT.ok;
}
