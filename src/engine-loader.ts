/**
 * Feature 012, D-14-014 and D-14-015. Finding the engine, and the licence it is
 * used under.
 *
 * The engine is not in this package. It comes from the beeval server, to a
 * machine with a token, and is kept in the command's own folder so a later run
 * needs no server. The server says which file it sent, by digest; a file that
 * does not match is not loaded.
 *
 * Nothing of the engine runs before its licence was accepted on this machine.
 * Accepting is a person answering yes at a terminal, or an explicit option or
 * variable where there is none. A new version of the licence is asked again.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Engine } from "./engine-api.js";

/** Where the command keeps its own files: the engine, and what was accepted. */
export function localDir(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env["BEEVAL_HOME"]) return env["BEEVAL_HOME"];
  if (platform === "win32" && env["APPDATA"]) return join(env["APPDATA"], "beeval");
  if (platform === "darwin") return join(home, "Library", "Application Support", "beeval");
  return join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "beeval");
}

export type LoadFailure =
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly file: string }
  | { readonly kind: "corrupt" }
  /** `reason`: why the server refused a token it knows (revoked), when it says. */
  | { readonly kind: "unauthorized"; readonly reason?: string }
  | { readonly kind: "unreachable" }
  | { readonly kind: "no_server" };

export type Loaded =
  | { readonly ok: true; readonly engine: Engine; readonly downloaded: boolean }
  | { readonly ok: false; readonly failure: LoadFailure };

export interface LoaderIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof fetch;
  /** Imports a module from a file. Replaced in tests. */
  readonly importModule: (file: string) => Promise<unknown>;
}

export const importFile = (file: string): Promise<unknown> => import(pathToFileURL(file).href);

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function isEngine(value: unknown): value is Engine {
  const engine = value as Partial<Engine> | null;
  return (
    typeof engine === "object" &&
    engine !== null &&
    typeof engine.version === "string" &&
    typeof engine.explore === "function" &&
    typeof engine.replay === "function" &&
    typeof engine.license?.version === "string"
  );
}

interface Cached {
  readonly version: string;
  readonly sha256: string;
  readonly file: string;
}

async function cached(dir: string): Promise<Cached | null> {
  try {
    const current = JSON.parse(
      await readFile(join(dir, "engine", "current.json"), "utf8"),
    ) as Cached;
    const bytes = await readFile(join(dir, "engine", current.file));
    // A file that changed on disk since it was verified is not the engine.
    return sha256(bytes) === current.sha256 ? current : null;
  } catch {
    return null;
  }
}

/**
 * The engine named by `BEEVAL_ENGINE_PATH`, else the server's, else the one
 * already on this machine. With a server and a token the command asks every
 * time, sending the digest it has, so an installation that was updated hands
 * over its new engine and an unchanged one answers with nothing to download.
 */
export async function loadEngine(
  io: LoaderIo,
  server: { readonly url: string; readonly token: string } | null,
): Promise<Loaded> {
  const load = async (file: string, downloaded: boolean): Promise<Loaded> => {
    try {
      const engine = await io.importModule(file);
      if (isEngine(engine)) return { ok: true, engine, downloaded };
    } catch {
      // Falls through: a file that does not load is not an engine.
    }
    return { ok: false, failure: { kind: "unreadable", file } };
  };

  const given = io.env["BEEVAL_ENGINE_PATH"];
  if (given !== undefined && given !== "") return load(given, false);

  const dir = localDir(io.env);
  const have = await cached(dir);
  const fromCache = (): Promise<Loaded> | null =>
    have === null ? null : load(join(dir, "engine", have.file), false);

  if (server === null) return fromCache() ?? { ok: false, failure: { kind: "no_server" } };

  let response: Response;
  try {
    response = await io.fetch(`${server.url.replace(/\/+$/, "")}/local/engine`, {
      headers: {
        authorization: `Bearer ${server.token}`,
        ...(have === null ? {} : { "if-none-match": `"${have.sha256}"` }),
      },
    });
  } catch {
    return fromCache() ?? { ok: false, failure: { kind: "unreachable" } };
  }
  if (response.status === 304) {
    return fromCache() ?? { ok: false, failure: { kind: "corrupt" } };
  }
  if (response.status === 401 || response.status === 403) {
    const reason = await refusalReason(response);
    return { ok: false, failure: { kind: "unauthorized", ...(reason ? { reason } : {}) } };
  }
  if (response.status === 404) return fromCache() ?? { ok: false, failure: { kind: "missing" } };
  if (!response.ok) return fromCache() ?? { ok: false, failure: { kind: "unreachable" } };

  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = sha256(bytes);
  const version = response.headers.get("x-beeval-engine-version") ?? "";
  if (
    digest !== response.headers.get("x-beeval-engine-sha256") ||
    !/^\d+\.\d+\.\d+$/.test(version)
  ) {
    return { ok: false, failure: { kind: "corrupt" } };
  }
  const file = `beeval-engine-${version}-${digest.slice(0, 12)}.mjs`;
  await mkdir(join(dir, "engine"), { recursive: true });
  await writeFile(join(dir, "engine", file), bytes);
  await writeFile(
    join(dir, "engine", "current.json"),
    `${JSON.stringify({ version, sha256: digest, file } satisfies Cached, null, 2)}\n`,
    "utf8",
  );
  return load(join(dir, "engine", file), true);
}

/** The `reason` of an error answer, when it has one. */
async function refusalReason(response: Response): Promise<string | undefined> {
  try {
    const reason = ((await response.json()) as { reason?: unknown } | null)?.reason;
    return typeof reason === "string" ? reason : undefined;
  } catch {
    return undefined;
  }
}

interface Acceptance {
  readonly version: string;
  readonly acceptedAt: string;
}

export async function licenseAccepted(dir: string, version: string): Promise<boolean> {
  try {
    const kept = JSON.parse(await readFile(join(dir, "license.json"), "utf8")) as Acceptance;
    return kept.version === version;
  } catch {
    return false;
  }
}

export async function acceptLicense(dir: string, version: string, now: Date): Promise<void> {
  await mkdir(dir, { recursive: true });
  const record: Acceptance = { version, acceptedAt: now.toISOString() };
  await writeFile(join(dir, "license.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/** Puts the licence where the person can read it, and says where. */
export async function writeLicenseText(dir: string, text: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "engine-LICENSE.txt");
  await writeFile(file, text, "utf8");
  return file;
}
