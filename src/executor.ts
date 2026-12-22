/**
 * Release 1. `beeval executor`: this machine runs the explorations and the
 * tests people ask for in beeval.
 *
 * It asks the server for work, waiting longer each time there is none (never
 * more than 30 s), and runs what it gets with the engine, in this machine's
 * browser. While it runs it beats, so the server knows the job is held, and it
 * sends what the engine records: events and mappings in batches, each
 * screenshot on its own, the generated test at the end. Every call is outbound
 * HTTPS with the token in BEEVAL_TOKEN; nothing of the server is reached
 * otherwise.
 *
 * Slice F3, the token of an agent (of the organization, or a member's own):
 * every claim names this machine and says, for each browser the server gave
 * it, whether it is ready. The server answers the browsers to have, which are
 * made ready in the background (`agent-browsers.ts`), and each job names the
 * one to open. A CI/CD token's claim is answered as before, and its jobs open
 * this package's Chromium.
 *
 * Three kinds of job (slice X1 added the last two). An exploration of a case.
 * A run of a stored version: the engine replays its script and each step's
 * outcome is sent as it ends. A usability review: no browser, the server makes
 * one model call per request until the review is over. Slice X2 adds a repair:
 * the engine runs the version until it fails, asks the server for the element
 * of the failing action, proves the candidate, and sends what it found once.
 *
 * Ctrl+C stops the exploration or the run at the next step, gives the job up
 * so the console shows it interrupted, and ends the command.
 */
import { createHash } from "node:crypto";
import { watched } from "./live-view.js";
import { createRequire } from "node:module";
import { hostname, platform } from "node:os";
import { join, resolve } from "node:path";
import {
  isDeclared,
  UnpackError,
  type DeclaredBrowser,
  type ReadyBrowser,
} from "./agent-browsers.js";
import { enabled, option, serverOf, type Parsed } from "./args.js";
import type { ApiCredential, CaseOutcome, Engine, LocalCase, Report } from "./engine-api.js";
import { loadEngine } from "./engine-loader.js";
import { EXIT } from "./messages.js";
import { ensureLicense, type LocalIo } from "./license.js";
import { asksOwnSignIn, siteSession, withState, type SiteState } from "./site-session.js";

const OPTIONS = new Set(["server", "once", "headed", "results", "lang", "accept-license", "help"]);
const FIRST_WAIT_MS = 2_000;
/** An idle agent asks at least this often: the server shows it offline after 75 s of silence. */
const LONGEST_WAIT_MS = 30_000;
/** A pause this much longer than asked for means the machine slept through it. */
const SLEPT_MS = 30_000;
/**
 * How long a machine stays awake before its agent asks for work again. A closed
 * laptop wakes by itself for moments, and took a case it then slept on.
 */
const SETTLE_MS = 60_000;
/** What one call carries at most, as the server takes it. */
const EVENTS_PER_CALL = 200;
const MAPPINGS_PER_CALL = 100;
/** The kinds of job this executor runs; a repair only with an engine that knows it. */
const KINDS = ["exploration", "run", "usability-review"];

/** The fields of a mapping the server records; the engine's own ids stay here. */
const MAPPING_FIELDS = [
  "stepOrder",
  "actionOrder",
  "state",
  "source",
  "action",
  "credentialRole",
  "actionText",
  "strategy",
  "locator",
  "fragile",
  "attempts",
  "pendingReason",
] as const;

export interface ExecutorIo extends LocalIo {
  readonly sleep: (ms: number) => Promise<void>;
}

interface Checks {
  readonly accessibility: "A" | "AA" | "AAA" | null;
  readonly usability: boolean;
  readonly known?: Readonly<Record<string, readonly string[]>>;
}

/** The case of a job as the claim answers it. */
interface ClaimedCase {
  readonly id: string;
  readonly title: string;
  readonly targetUrl: string;
  readonly loginUrl: string | null;
  readonly scope: { readonly domains: readonly string[]; readonly routes: readonly string[] };
  readonly locale: string;
  readonly steps?: readonly {
    readonly order: number;
    readonly text: string;
    readonly apiRequest?: unknown;
  }[];
  readonly version?: number;
}

/** A job as the claim answers it. A server before slice X1 names no kind: an exploration. */
interface Job {
  readonly job: {
    readonly id: string;
    readonly kind?: string;
    readonly lease: string;
    readonly leaseSeconds: number;
  };
  readonly session?: {
    /** Slice F2: sent with each plan of the exploration. */
    readonly id?: string;
    readonly rateLimitPerMinute: number;
    readonly timeLimitSeconds: number;
  };
  readonly case?: ClaimedCase;
  readonly script?: { readonly steps: readonly { position: number; text: string }[] };
  readonly checks?: Checks;
  readonly credential?: { readonly identifier: string; readonly secret: string } | null;
  readonly values?: Readonly<Record<string, string>>;
  /** Slice A1: the API credentials the case's API steps name, on the organization's record. */
  readonly apiCredentials?: readonly ApiCredential[];
  /** Slice X2: the repair, and the environment of the version it repairs. */
  readonly repair?: {
    readonly id: string;
    readonly version: number;
    readonly request: string;
    readonly runs: unknown;
  };
  readonly environment?: unknown;
  /** Slice P2: the test identifier attribute of the version a run replays. */
  readonly testIdAttribute?: string;
  /** Slice F3: the browser to open, for an agent. Absent for a CI/CD token: Chromium. */
  readonly browser?: string;
}

/** What a claim answers an agent beside its job, if any (slice F3). */
interface Claimed {
  /** `version`: the one the installation wants its agents on, when it names one. */
  readonly agent?: { readonly browsers?: readonly unknown[]; readonly version?: unknown };
  readonly job?: unknown;
}

const VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

/** The system as beeval names it. */
export function systemName(name: string = platform()): string {
  return name === "win32" ? "windows" : name === "darwin" ? "macos" : "linux";
}

/** How this machine names itself to beeval on every claim (slice F3). */
/** How often a running agent looks for a new version of itself on npm. */
const UPDATE_EVERY_MS = 15 * 60_000;
const RELEASE = /^\d+\.\d+\.\d+$/;

/** The version npm calls latest, or null when it cannot be read. */
async function latestVersion(fetchIt: typeof fetch): Promise<string | null> {
  try {
    const answer = await fetchIt("https://registry.npmjs.org/@beeval/agent/latest", {
      signal: AbortSignal.timeout(15_000),
    });
    if (!answer.ok) return null;
    const version = ((await answer.json()) as { version?: unknown }).version;
    return typeof version === "string" && RELEASE.test(version) ? version : null;
  } catch {
    return null;
  }
}

/** Whether `a` is a later release than `b`, both plain `x.y.z`. */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).slice(0, 3).map(Number));
  for (let i = 0; i < 3; i += 1) {
    if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) return (x?.[i] ?? 0) > (y?.[i] ?? 0);
  }
  return false;
}

export function identity(): { name: string; os: string; version: string } {
  return { name: hostname().trim().slice(0, 100) || "unknown", os: systemName(), version: VERSION };
}

/** A declared browser as people call it. The same word in both languages. */
export const BROWSER_NAMES: Record<DeclaredBrowser, string> = {
  "chrome-latest": "Chrome",
  "firefox-latest": "Firefox",
  "edge-latest": "Edge",
};

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** The job is no longer this executor's: handed on or ended (409, 404), or its token revoked (401). */
const lostWith = (status: number): boolean => status === 409 || status === 404 || status === 401;

/**
 * Slice F3. With an agent token every decision names the job it is for
 * (`X-Beeval-Job`), so the server can check this agent holds it. A 401 is
 * kept, so a revoked agent stops instead of asking for more work.
 */
export function forJob(
  fetcher: typeof fetch,
  jobId: string,
  refused: (reason: unknown) => void,
): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("X-Beeval-Job", jobId);
    const response = await fetcher(input, { ...init, headers });
    if (response.status === 401) {
      const body = (await response
        .clone()
        .json()
        .catch(() => null)) as { reason?: unknown } | null;
      refused(body?.reason);
    }
    return response;
  };
}

/** The status the server answered, or 0 when it did not answer. */
export function poster(url: string, token: string, io: { readonly fetch: typeof fetch }) {
  const base = url.replace(/\/+$/, "");
  return async (
    path: string,
    body: unknown,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Answer> => {
    try {
      const response = await io.fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text === "" ? null : (JSON.parse(text) as unknown) };
    } catch {
      return { status: 0, body: null };
    }
  };
}

export async function executor(parsed: Parsed, io: ExecutorIo): Promise<number> {
  // However it ends, a download or an unpacking under way ends with it, so the
  // command exits at once.
  const stop = new AbortController();
  try {
    return await runExecutor(parsed, io, stop.signal);
  } finally {
    stop.abort();
  }
}

/** What a token the server refused is told, by the reason it gave. */
const refusedToken = (m: LocalIo["m"], reason: unknown): string =>
  reason === "revoked" ? m.executor.revokedToken : m.executor.unknownToken;

/**
 * What an agent needs before it asks for work: options it knows, a token the
 * server takes, the engine and its licence accepted. Answers the exit code
 * otherwise, with what is wrong already said. `--background` asks for this in
 * the terminal first, since nobody reads or answers it afterwards.
 */
export async function readyToRun(
  parsed: Parsed,
  io: LocalIo,
): Promise<
  | {
      readonly engine: Engine;
      readonly server: { url: string; token: string; fetch: typeof fetch };
    }
  | number
> {
  const m = io.m;
  for (const flag of parsed.flags.keys()) {
    if (!OPTIONS.has(flag)) {
      io.err(m.unknownOption(flag));
      return EXIT.usage;
    }
  }
  const token = io.env["BEEVAL_TOKEN"];
  if (!token) {
    io.err(m.executor.noToken);
    return EXIT.usage;
  }
  const server = { url: serverOf(parsed, io.env), token, fetch: io.fetch };
  const loaded = await loadEngine(io, server);
  if (!loaded.ok) {
    if (loaded.failure.kind === "unauthorized") {
      io.err(refusedToken(m, loaded.failure.reason));
      return EXIT.auth;
    }
    io.err(m.notFinished.unreachable);
    return EXIT.unreachable;
  }
  if (loaded.downloaded) io.out(m.engineDownloaded(loaded.engine.version));
  return (await ensureLicense(parsed, io, loaded.engine)) ?? { engine: loaded.engine, server };
}

async function runExecutor(parsed: Parsed, io: ExecutorIo, signal: AbortSignal): Promise<number> {
  const m = io.m;
  const start = await readyToRun(parsed, io);
  if (typeof start === "number") return start;
  const { server } = start;
  const { url, token } = server;
  let engine = start.engine;
  const refused = (reason: unknown): string => refusedToken(m, reason);
  // Slice F3: the browsers the server gave this agent, made ready in the
  // background while it keeps asking for work, and what came of each.
  const states: Partial<Record<DeclaredBrowser, "ready" | "unavailable">> = {};
  const ready = new Map<DeclaredBrowser, ReadyBrowser>();
  const asked = new Set<DeclaredBrowser>();
  const prepare = (browsers: readonly unknown[]): void => {
    for (const browser of browsers) {
      if (!isDeclared(browser) || asked.has(browser)) continue;
      asked.add(browser);
      const name = BROWSER_NAMES[browser];
      io.out(m.executor.preparing(name));
      io.prepare(browser, signal).then(
        (made) => {
          ready.set(browser, made);
          states[browser] = "ready";
          io.out(m.executor.browserReady(name));
        },
        (error: unknown) => {
          if (signal.aborted) return;
          states[browser] = "unavailable";
          io.err(
            browser === "edge-latest"
              ? m.executor.edgeMissing
              : error instanceof UnpackError
                ? m.executor.unpackFailed(name, error.tool)
                : m.executor.browserUnavailable(name),
          );
          io.err(m.executor.detail(error instanceof Error ? error.message : String(error)));
        },
      );
    }
  };
  // A CI/CD token's jobs name no browser: they open this package's Chromium.
  // Without it, a CI/CD token claims nothing: it ends here, as before agents.
  // Only a project token reads the pipeline's tests, so asking for them tells
  // the two kinds of token apart without taking any work.
  const chromium = await io.browser();
  if (chromium === null) {
    const probe = await io
      .fetch(`${url.replace(/\/+$/, "")}/pipeline/tests`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      })
      .catch(() => null);
    if (probe?.status === 200) {
      io.err(m.browserMissing);
      return EXIT.testsNotRun;
    }
  }

  const post = poster(url, token, io);
  const once = enabled(parsed, io.env, "once");
  const results = resolve(
    io.cwd,
    option(parsed, io.env, "results", "BEEVAL_RESULTS") ?? "beeval-results",
  );
  io.out(m.executor.waiting);
  let wait = FIRST_WAIT_MS;
  // A long-running agent changes version by itself, between jobs: to the one
  // the installation names as soon as it names it, up or down; else to npm's
  // latest, looked for every quarter of an hour.
  const updates = io.relaunch !== undefined && !once && io.env["BEEVAL_NO_UPDATE"] !== "1";
  let lookedForUpdate = io.now().getTime();
  let wanted: string | null = null;
  const nextVersion = async (): Promise<string | null> => {
    if (!updates) return null;
    if (wanted !== null) return wanted === VERSION ? null : wanted;
    if (io.now().getTime() - lookedForUpdate < UPDATE_EVERY_MS) return null;
    lookedForUpdate = io.now().getTime();
    const latest = await latestVersion(io.fetch);
    return latest !== null && isNewer(latest, VERSION) ? latest : null;
  };
  while (!io.interrupted()) {
    const next = await nextVersion();
    if (next !== null && io.relaunch !== undefined) {
      io.out(m.updating(VERSION, next));
      return io.relaunch(next);
    }
    const told = Object.keys(states).length;
    const asked = io.now().getTime();
    const claimed = await post("/executor/claim", {
      kinds: engine.repair === undefined ? KINDS : [...KINDS, "repair"],
      accessibilityEngine: engine.accessibilityEngine,
      agent: identity(),
      browsers: { ...states },
    });
    if (claimed.status === 401) {
      io.err(refused((claimed.body as { reason?: unknown } | null)?.reason));
      return EXIT.auth;
    }
    const answer = claimed.status === 200 ? (claimed.body as Claimed | null) : null;
    prepare(answer?.agent?.browsers ?? []);
    const named = answer?.agent?.version;
    if (claimed.status === 200) {
      wanted = typeof named === "string" && RELEASE.test(named) ? named : null;
    }
    if (answer === null || answer.job === null || answer.job === undefined) {
      // Nothing to do, or a server that did not answer: ask again, later each
      // time, and soon again once a browser became ready or failed.
      if (once && (claimed.status === 204 || claimed.status === 200)) break;
      if (updates && wanted !== null && wanted !== VERSION) continue;
      await io.sleep(wait);
      if (io.now().getTime() - asked - wait > SLEPT_MS) {
        await settled(io);
        wait = FIRST_WAIT_MS;
        continue;
      }
      wait =
        Object.keys(states).length !== told ? FIRST_WAIT_MS : Math.min(wait * 2, LONGEST_WAIT_MS);
      continue;
    }
    wait = FIRST_WAIT_MS;
    const job = answer as Job;
    const release = io.awake?.();
    try {
      // A fix the server took since this agent started reaches the next job
      // without anyone restarting it. Unchanged, the server answers 304 and
      // nothing is downloaded; unreachable, the engine in hand goes on.
      const newer = await loadEngine(io, server);
      if (newer.ok && newer.downloaded) {
        io.out(m.engineDownloaded(newer.engine.version));
        const again = await ensureLicense(parsed, io, newer.engine);
        if (again !== null) {
          await post(`/executor/jobs/${job.job.id}/fail`, {
            lease: job.job.lease,
            error: "the engine's new licence was not accepted on the executor's machine",
          });
          return again;
        }
        engine = newer.engine;
      }
      let browser: { readonly launcher: unknown; readonly version: string } | null = null;
      if (job.job.kind !== "usability-review") {
        if (job.browser !== undefined) {
          browser = isDeclared(job.browser) ? (ready.get(job.browser) ?? null) : null;
        } else {
          browser = chromium;
        }
        if (browser === null) {
          await post(`/executor/jobs/${job.job.id}/fail`, {
            lease: job.job.lease,
            error: "the browser this job asks for is not ready on the executor's machine",
          });
          if (job.browser === undefined) {
            io.err(m.browserMissing);
            return EXIT.testsNotRun;
          }
          continue;
        }
      }
      // A project token's decisions go as before; an agent's name the job.
      let refusal: { reason: unknown } | null = null;
      const state =
        job.case === undefined || browser === null || job.job.kind === "usability-review"
          ? null
          : await sessionFor(job, job.case, browser.launcher, post, io, !once);
      const context: Context = {
        engine,
        io,
        siteSecrets: secretsOfState(state),
        server:
          answer.agent === undefined
            ? server
            : {
                ...server,
                fetch: forJob(io.fetch, job.job.id, (reason) => {
                  refusal = { reason };
                }),
              },
        post,
        // An exploration shows the console what its browser shows (the live view).
        launcher: ((launcher: unknown) =>
          job.job.kind === "exploration" || job.job.kind === undefined
            ? watched(launcher, (image) =>
                post(`/executor/jobs/${job.job.id}/screen`, {
                  lease: job.job.lease,
                  screen: image.toString("base64"),
                }),
              )
            : launcher)(
          state === null ? (browser?.launcher ?? null) : withState(browser?.launcher, state),
        ),
        playwrightVersion: browser?.version ?? "",
        headed: enabled(parsed, io.env, "headed"),
        resultsDir: join(results, job.job.id),
      };
      if (job.job.kind === "usability-review") await review(job, context);
      else if (job.job.kind === "repair") await repair(job, context);
      else await work(job, context);
      if (refusal !== null) {
        io.err(refused((refusal as { reason: unknown }).reason));
        return EXIT.auth;
      }
      if (once) break;
    } finally {
      release?.();
    }
  }
  if (io.interrupted()) io.out(m.executor.stopped);
  return EXIT.ok;
}

/** Resolves once the machine stayed awake for `SETTLE_MS` in a row, asking the server nothing. */
async function settled(io: ExecutorIo): Promise<void> {
  let left = SETTLE_MS;
  while (left > 0 && !io.interrupted()) {
    const before = io.now().getTime();
    await io.sleep(FIRST_WAIT_MS);
    const slept = io.now().getTime() - before - FIRST_WAIT_MS > SLEPT_MS;
    left = slept ? SETTLE_MS : left - FIRST_WAIT_MS;
  }
}

interface Context {
  readonly engine: Engine;
  readonly io: ExecutorIo;
  /** The same server and token, for the engine's decisions. */
  readonly server: { readonly url: string; readonly token: string; readonly fetch: typeof fetch };
  readonly post: (path: string, body: unknown) => Promise<Answer>;
  readonly launcher: unknown;
  readonly playwrightVersion: string;
  readonly headed: boolean;
  readonly resultsDir: string;
  /** The values of the site's kept session, to keep out of everything sent. */
  readonly siteSecrets: readonly string[];
}

const secretsOfState = (state: SiteState | null): string[] =>
  state === null
    ? []
    : [
        ...state.cookies.map(({ value }) => value),
        ...state.origins.flatMap(({ localStorage }) => localStorage.map(({ value }) => value)),
        // Shorter ones are settings ("true", "en-US"), and hiding them would spoil the record.
      ].filter((value) => value.length >= 16);

/** D-10-028: the session the site's sign-in left, with the job held while a person signs in. */
async function sessionFor(
  job: Job,
  { targetUrl, scope, locale, steps }: ClaimedCase,
  launcher: unknown,
  post: (path: string, body: unknown) => Promise<Answer>,
  io: ExecutorIo,
  attended: boolean,
): Promise<SiteState | null> {
  let cut = false;
  const beat = setInterval(
    () => {
      void post(`/executor/jobs/${job.job.id}/heartbeat`, { lease: job.job.lease }).then(
        ({ status, body }) => {
          if (lostWith(status) || (body as { stop?: unknown } | null)?.stop === true) cut = true;
        },
      );
    },
    Math.max(1, Math.floor(job.job.leaseSeconds / 3)) * 1000,
  );
  const m = io.m.executor;
  // The console shows where the person is to sign in while the window is open.
  let waitingAt: string | null = null;
  const waiting = (host: string | null, screen?: Buffer): void => {
    waitingAt = host;
    void post(`/executor/jobs/${job.job.id}/heartbeat`, {
      lease: job.job.lease,
      signIn: host,
      ...(screen === undefined ? {} : { screen: screen.toString("base64") }),
    });
  };
  try {
    return await siteSession(
      launcher,
      {
        targetUrl,
        domains: scope.domains,
        locale,
        ownSignIn: job.credential == null && asksOwnSignIn(steps ?? []),
      },
      {
        env: io.env,
        sleep: io.sleep,
        stopped: () => cut || io.interrupted(),
        // A person is there to sign in at a terminal, or at the window an agent
        // in the background opens on the machine's screen.
        signIn:
          attended && (io.ask !== null || io.env["BEEVAL_SUPERVISED"] === "1")
            ? (host) => {
                waiting(host);
                io.out(m.signIn(host));
              }
            : null,
        ...(io.window === undefined ? {} : { window: io.window }),
        signInOwn: (host) => {
          waiting(host);
          io.out(m.signInOwn(host));
        },
        signedIn: () => {
          waiting(null);
          io.out(m.signedIn);
        },
        notSignedIn: (host) => {
          waiting(null);
          io.err(m.notSignedIn(host));
        },
        showing: (image) => {
          if (waitingAt !== null) waiting(waitingAt, image);
        },
      },
    );
  } finally {
    clearInterval(beat);
  }
}

/** What a job is, as a claim answers it. */
export interface HeldJob {
  readonly id: string;
  readonly kind?: string;
  readonly lease: string;
  readonly leaseSeconds: number;
  /** The server keeps a numbered message once, so one may be sent again. */
  readonly numbered?: boolean;
}

/**
 * The waits between one sending of a message and the next, about five minutes in
 * all: a machine that slept, a network that changed, a server being deployed.
 */
const SEND_AGAIN_MS = [1, 2, 5, 10, 20, 30, 60, 60, 60, 60].map((seconds) => seconds * 1000);

/**
 * How a job ended for the command: finished on the console, given up there, no
 * longer its own, or with an end the server never took (it stopped answering).
 */
export type JobEnd = "finished" | "failed" | "lost" | "unsent";

/** Replaces every secret of at least four characters, in any text about to be sent. */
export function redactor(secrets: readonly string[]): (text: string) => string {
  const known = [...new Set(secrets)]
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  return (text) => known.reduce((out, secret) => out.split(secret).join("[redacted]"), text);
}

/** Every string of a body with the secrets taken out, except a picture, which is bytes. */
function redacted(value: unknown, redact: (text: string) => string, key = ""): unknown {
  if (typeof value === "string") return key === "jpeg" ? value : redact(value);
  if (Array.isArray(value)) return value.map((item) => redacted(item, redact));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([name, child]) => [name, redacted(child, redact, name)]),
    );
  }
  return value;
}

/**
 * The link between the engine and a job the server holds for this machine: the
 * engine's `report` hook, the heartbeat, and the end of the job.
 *
 * Nothing the run was given in secret leaves: `redact` takes each one out of
 * every string sent, beside what the engine already keeps out of its records.
 */
export function linkJob(
  job: HeldJob,
  post: ReturnType<typeof poster>,
  redact: (text: string) => string,
  io: Pick<ExecutorIo, "sleep"> & { readonly interrupted: () => boolean },
  onMapping?: (stepOrder: number) => void,
) {
  const lease = job.lease;
  const base = `/executor/jobs/${job.id}`;
  const isRun = job.kind === "run";
  let lost = false;
  let stopAsked = false;
  const events: unknown[] = [];
  const mappings: unknown[] = [];

  /** Sends, unless the job was lost. */
  const send = async (path: string, body: Record<string, unknown>): Promise<Answer | null> => {
    if (lost) return null;
    const answer = await post(`${base}${path}`, { lease, ...(redacted(body, redact) as object) });
    if (lostWith(answer.status)) lost = true;
    return answer;
  };
  let messages = 0;
  /**
   * Records something of the job: numbered, and sent again until the server
   * says it has it. One the server refuses keeps its number, so the end of the
   * job shows it missing. A server that never answers has lost the job.
   */
  const record = async (path: string, body: Record<string, unknown>): Promise<Answer | null> => {
    if (lost) return null;
    if (job.numbered !== true) return send(path, body);
    const message = { lease, ...(redacted(body, redact) as object) };
    messages += 1;
    const headers = {
      "x-beeval-message": String(messages),
      "x-beeval-sha256": createHash("sha256").update(JSON.stringify(message)).digest("hex"),
    };
    for (let tries = 0; ; tries += 1) {
      const answer = await post(`${base}${path}`, message, headers);
      if (lostWith(answer.status)) lost = true;
      if (answer.status !== 0 && answer.status < 500) return answer;
      const pause = SEND_AGAIN_MS[tries];
      if (pause === undefined || io.interrupted()) {
        lost = true;
        return answer;
      }
      await io.sleep(pause);
    }
  };
  // Calls go one after the other, so the server sees events in the order they happened.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };
  const flush = (): Promise<void> =>
    inTurn(async () => {
      while (events.length > 0) {
        await record("/events", { events: events.splice(0, EVENTS_PER_CALL) });
      }
      while (mappings.length > 0) {
        await record("/mappings", { mappings: mappings.splice(0, MAPPINGS_PER_CALL) });
      }
    });

  let beating: Promise<void> = Promise.resolve();
  const beat = setInterval(
    () => {
      // Out of turn: a message being sent again must not let the lease run out.
      beating = send("/heartbeat", {}).then((answer) => {
        if ((answer?.body as { stop?: unknown } | null)?.stop === true) stopAsked = true;
      });
      void flush();
    },
    Math.max(1, Math.floor(job.leaseSeconds / 3)) * 1000,
  );

  const report: Report = {
    event: (event) => events.push(event),
    mapping: (mapping) => {
      mappings.push(Object.fromEntries(MAPPING_FIELDS.map((key) => [key, mapping[key]])));
      const order = mapping["stepOrder"];
      if (typeof order === "number") onMapping?.(order);
    },
    screenshot: async (shot) => {
      // The events and mappings before it first, then the picture of the step.
      await flush();
      await inTurn(() => record("/screenshots", { ...shot }));
    },
    step: async (step) => {
      await inTurn(() => record("/steps", { ...step }));
    },
    // Slice A1: each request of an API step on its own, since a body may be 1 MB.
    exchange: async (exchange) => {
      await inTurn(() => record("/exchanges", { exchange }));
    },
  };

  /**
   * Ends the job with the engine's outcome. `stoppedHere` is Ctrl+C on this
   * machine: the job is given up, and the console says interrupted.
   */
  const close = async (outcome: CaseOutcome | null, stoppedHere: boolean): Promise<JobEnd> => {
    clearInterval(beat);
    await flush();
    await beating;
    if (lost) return "lost";
    if (stoppedHere && !stopAsked) {
      await send("/fail", { error: "stopped on the executor's machine" });
      return "failed";
    }
    let finished: Answer | null;
    if (isRun) {
      finished = await record("/finish", {
        state:
          outcome === null
            ? "interrupted"
            : outcome.state === "not_finished"
              ? stopAsked
                ? "stopped"
                : "interrupted"
              : outcome.state,
      });
    } else {
      const ended = outcome?.ended;
      if (outcome === null || ended === undefined) {
        const why = outcome?.detail ?? outcome?.reason ?? "the engine stopped without an outcome";
        await send("/fail", { error: why.slice(0, 2000) });
        return "failed";
      }
      if (outcome.test !== undefined && outcome.test !== null) {
        await record("/generated-test", { ...(outcome.test as Record<string, unknown>) });
      }
      finished = await record("/finish", {
        state: ended.state === "completed" ? "completed" : "interrupted",
        stopReason: ended.stopReason,
      });
    }
    if (lost) return "lost";
    return finished !== null && finished.status >= 200 && finished.status < 300
      ? "finished"
      : "unsent";
  };

  return {
    report,
    close,
    /** The job is no longer this machine's, or a person stopped it from the console. */
    cut: (): boolean => lost || stopAsked,
  };
}

/** The case of a claimed job, as the engine takes it. */
function localCaseOf(job: Job): LocalCase {
  const claimedCase = job.case as ClaimedCase;
  const steps =
    claimedCase.steps ??
    (job.script?.steps ?? []).map((step) => ({ order: step.position, text: step.text }));
  return {
    title: claimedCase.title,
    targetUrl: claimedCase.targetUrl,
    ...(claimedCase.loginUrl === null ? {} : { loginUrl: claimedCase.loginUrl }),
    scope: claimedCase.scope.domains,
    routes: claimedCase.scope.routes,
    locale: claimedCase.locale,
    steps,
    values: job.values ?? {},
    credential: job.credential ?? null,
    ...(job.apiCredentials === undefined ? {} : { apiCredentials: job.apiCredentials }),
    ignoreHttpsErrors: false,
    caseId: claimedCase.id,
    ...(claimedCase.version === undefined ? {} : { version: claimedCase.version }),
    ...(job.session === undefined
      ? {}
      : {
          rateLimitPerMinute: job.session.rateLimitPerMinute,
          timeLimitSeconds: job.session.timeLimitSeconds,
        }),
    ...(job.checks === undefined ? {} : { checks: job.checks }),
  };
}

/** The secrets a job carries, to keep out of everything sent. */
function secretsOfJob(job: Job): string[] {
  return [
    ...(job.credential ? [job.credential.secret] : []),
    ...Object.values(job.values ?? {}),
    ...(job.apiCredentials ?? []).map((credential) => credential.secret),
  ];
}

/** An exploration or a run: the engine drives this machine's browser. */
async function work(job: Job, with_: Context): Promise<void> {
  const { engine, io, post } = with_;
  const m = io.m;
  const claimedCase = job.case as ClaimedCase;
  const isRun = job.job.kind === "run";
  const title = claimedCase.title;
  const link = linkJob(job.job, post, redactor([...secretsOfJob(job), ...with_.siteSecrets]), io);

  const testCase = localCaseOf(job);
  const machine = {
    launcher: with_.launcher,
    playwrightVersion: with_.playwrightVersion,
    headed: with_.headed,
    resultsDir: with_.resultsDir,
    interrupted: () => io.interrupted() || link.cut(),
  };

  io.out(isRun ? m.executor.running(title) : m.executor.started(title));
  let outcome: CaseOutcome | null = null;
  try {
    outcome = isRun
      ? await engine.replay({
          testCase,
          script: job.script,
          machine,
          decisions: null,
          analysis: null,
          report: link.report,
          ...(job.testIdAttribute === undefined ? {} : { testIdAttribute: job.testIdAttribute }),
        })
      : await engine.explore({
          testCase,
          machine,
          decisions: engine.remoteDecisions(with_.server),
          analysis: null,
          report: link.report,
          ...(job.session?.id === undefined ? {} : { sessionId: job.session.id }),
        });
  } catch {
    // The engine reports its own failures as an outcome; this is one it did not see.
  }
  const end = await link.close(outcome, io.interrupted());
  if (end === "lost") io.err(m.executor.lost(title));
  else if (end === "failed") io.err(m.executor.failed(title));
  else io.out(m.executor.finished(title));
}

/**
 * A usability review: the server makes one model call per request and says
 * when the review is over. Heartbeats go on beside the calls, which may each
 * take longer than the lease.
 */
async function review(job: Job, with_: Context): Promise<void> {
  const { io, post } = with_;
  const m = io.m;
  const lease = job.job.lease;
  const base = `/executor/jobs/${job.job.id}`;
  let lost = false;
  const beat = setInterval(
    () => {
      void post(`${base}/heartbeat`, { lease }).then((answer) => {
        if (lostWith(answer.status)) lost = true;
      });
    },
    Math.max(1, Math.floor(job.job.leaseSeconds / 3)) * 1000,
  );
  io.out(m.executor.reviewing);
  let done = false;
  try {
    while (!done && !lost && !io.interrupted()) {
      const answer = await post(`${base}/review`, { lease });
      if (lostWith(answer.status)) lost = true;
      else if (answer.status === 200) done = (answer.body as { done?: unknown }).done === true;
      // A server that did not answer this once is asked again; the review resumes where it was.
      else await io.sleep(FIRST_WAIT_MS);
    }
  } finally {
    clearInterval(beat);
  }
  if (done) {
    io.out(m.executor.reviewed);
    return;
  }
  // Given up here, the review goes back to the queue for the next executor.
  if (!lost) await post(`${base}/fail`, { lease, error: "stopped on the executor's machine" });
}

/**
 * Slice X2. A repair: the engine runs the version in this machine's browser,
 * asks the server for the element of the failing action, proves the candidate,
 * and what it found is sent once, at the end. Heartbeats go on beside it.
 */
async function repair(job: Job, with_: Context): Promise<void> {
  const { engine, io, post } = with_;
  const m = io.m;
  const lease = job.job.lease;
  const base = `/executor/jobs/${job.job.id}`;
  const title = (job.case as ClaimedCase).title;
  const redact = redactor([...secretsOfJob(job), ...with_.siteSecrets]);
  let lost = false;
  const beat = setInterval(
    () => {
      void post(`${base}/heartbeat`, { lease }).then((answer) => {
        if (lostWith(answer.status)) lost = true;
      });
    },
    Math.max(1, Math.floor(job.job.leaseSeconds / 3)) * 1000,
  );
  io.out(m.executor.repairing(title));
  let sent: Answer | null = null;
  try {
    const found = await engine.repair?.({
      testCase: localCaseOf(job),
      script: job.script,
      version: job.repair?.version ?? 0,
      environment: job.environment ?? {},
      request: job.repair?.request ?? "",
      runs: job.repair?.runs ?? [],
      machine: {
        launcher: with_.launcher,
        playwrightVersion: with_.playwrightVersion,
        headed: with_.headed,
        resultsDir: with_.resultsDir,
        interrupted: () => io.interrupted() || lost,
      },
      decisions: engine.remoteDecisions(with_.server),
      ...(job.repair?.id === undefined ? {} : { repairId: job.repair.id }),
    });
    if (found !== undefined && !lost && !io.interrupted()) {
      sent = await post(`${base}/repair`, { lease, ...(redacted(found, redact) as object) });
    }
  } catch {
    // The engine reports its own failures as a finding; this is one it did not see.
  } finally {
    clearInterval(beat);
  }
  if (sent !== null && sent.status >= 200 && sent.status < 300) {
    io.out(m.executor.finished(title));
    return;
  }
  if (lost || (sent !== null && lostWith(sent.status))) {
    io.err(m.executor.lost(title));
    return;
  }
  await post(`${base}/fail`, { lease, error: "the repair did not reach its end on the executor" });
  io.err(m.executor.failed(title));
}
