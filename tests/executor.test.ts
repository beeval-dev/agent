/**
 * Slice F3. `beeval executor` with the token of an agent: what it says of its
 * machine and its browsers on every claim, which browser a job opens, how it
 * stops when revoked, and that a CI/CD token's executor works as before. The
 * engine, the server and the browsers are fakes.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  UnpackError,
  type DeclaredBrowser,
  type Launcher,
  type ReadyBrowser,
} from "../src/agent-browsers.js";
import { main, type Local } from "../src/cli.js";
import type { CaseOutcome, Engine } from "../src/engine-api.js";
import { identity, isNewer, linkJob, poster, redactor } from "../src/executor.js";
import { EXIT } from "../src/messages.js";

const JOB = {
  job: {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "exploration",
    lease: "l",
    leaseSeconds: 60,
  },
  session: { id: "s", rateLimitPerMinute: 60, timeLimitSeconds: 900 },
  case: {
    id: "c",
    title: "Sign in",
    targetUrl: "https://shop.example.com",
    loginUrl: null,
    scope: { domains: ["shop.example.com"], routes: [] },
    locale: "en",
    steps: [{ order: 1, text: "Open the shop" }],
  },
};

function fakeEngine(opened: unknown[]): Engine {
  const outcome: CaseOutcome = {
    state: "passed",
    steps: [],
    script: { steps: [] },
    environment: {},
    ended: { state: "completed", stopReason: "completed" },
  };
  return {
    version: "1.0.0",
    accessibilityEngine: "axe-core 4.14.1",
    license: { version: "abc", text: "LICENCE" },
    // The decisions are the server itself: the fake explore asks one through it.
    remoteDecisions: (server) => server as never,
    createAnalysis: () => ({ result: () => ({ accessibility: null, usability: null }) }),
    explore: async (request) => {
      opened.push(request.machine.launcher);
      const server = request.decisions as unknown as { url: string; fetch: typeof fetch };
      await server.fetch(`${server.url}/local/plan`, {
        method: "POST",
        headers: { authorization: "Bearer agent-token", "content-type": "application/json" },
        body: "{}",
      });
      return outcome;
    },
    replay: () => Promise.resolve(outcome),
  };
}

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });

const launcherOf = (name: string): Launcher & { name: string } => ({
  name,
  launch: () => Promise.resolve({ close: () => Promise.resolve() }),
});

/**
 * The executor against answers given in turn, one per claim; it stops after
 * the last. `prepare` makes a browser ready, or rejects.
 */
function setup(
  claims: (() => Response)[],
  prepare: (browser: DeclaredBrowser, signal: AbortSignal) => Promise<ReadyBrowser>,
  env: Record<string, string> = {},
  /** Whether this package's Chromium is on the machine, and the token is a project's. */
  machine: { chromium: boolean; project: boolean } = { chromium: true, project: true },
  /** How the server answers a decision. */
  decision: () => Response = () => json(200, {}),
  /** How the server answers for its engine, when the test is about that. */
  engine?: () => Response,
) {
  /** The `X-Beeval-Job` of each decision, null when it had none. */
  const jobHeaders: (string | null)[] = [];
  const bodies: Record<string, unknown>[] = [];
  const paths: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const opened: unknown[] = [];
  const chromium = launcherOf("chromium");
  let claim = 0;
  const local: Local = {
    cwd: mkdtempSync(`${tmpdir()}/beeval-executor-`),
    ask: null,
    browser: () =>
      Promise.resolve(machine.chromium ? { launcher: chromium, version: "1.65.1" } : null),
    prepare,
    importModule: () => Promise.resolve(fakeEngine(opened)),
    interrupted: () => claim >= claims.length,
    now: () => new Date("2026-12-07T03:00:00.000Z"),
  };
  /** The machine, with some of it replaced; `registry` answers npm. */
  const runWith = (
    overrides: Partial<Local> & { registry?: () => Response; pause?: (ms: number) => void },
    ...argv: string[]
  ) =>
    main(
      ["executor", ...argv],
      {
        env: {
          BEEVAL_LANG: "en",
          BEEVAL_HOME: mkdtempSync(`${tmpdir()}/beeval-executor-home-`),
          BEEVAL_ENGINE_PATH: "fake",
          BEEVAL_SERVER: "https://beeval.test/api",
          BEEVAL_TOKEN: "agent-token",
          BEEVAL_ACCEPT_LICENSE: "1",
          ...env,
        },
        fetch: async (input, init) => {
          if (String(input).startsWith("https://registry.npmjs.org/")) {
            return overrides.registry?.() ?? json(404, {});
          }
          const path = String(input).replace("https://beeval.test/api", "");
          paths.push(path);
          if (path === "/local/engine" && engine !== undefined) return engine();
          if (path === "/pipeline/tests") return json(machine.project ? 200 : 401, {});
          if (path === "/local/plan") {
            const headers = new Headers(init?.headers);
            expect(headers.get("authorization")).toBe("Bearer agent-token");
            jobHeaders.push(headers.get("x-beeval-job"));
            return decision();
          }
          if (path !== "/executor/claim") return json(200, {});
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          // Lets the browsers being made ready settle between two claims.
          await new Promise((settle) => setTimeout(settle, 5));
          return (claims[claim++] as () => Response)();
        },
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        sleep: (ms) => Promise.resolve(overrides.pause?.(ms)),
      },
      { ...local, ...overrides },
    );
  const run = (...argv: string[]) => runWith({}, ...argv);
  return { run, runWith, bodies, paths, out, err, opened, chromium, jobHeaders };
}

const agentAnswer =
  (browsers: string[], job: unknown = null) =>
  () =>
    json(200, {
      agent: { id: "a", kind: "organization", name: "lab", browsers },
      ...(job === null ? { job: null } : (job as object)),
    });

describe("an agent's identity", () => {
  it("is this machine's name, its system as beeval names it, and this package's version", () => {
    const { version } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    const said = identity();
    expect(said.name).toBe(hostname().trim().slice(0, 100));
    expect(["windows", "linux", "macos"]).toContain(said.os);
    expect(said.version).toBe(version);
  });
});

describe("beeval executor with an agent token", () => {
  it("names the machine on every claim, makes ready the browsers it was given, and says what came of each", async () => {
    const t = setup(
      [
        agentAnswer(["chrome-latest", "firefox-latest", "edge-latest"]),
        agentAnswer([]),
        agentAnswer([]),
      ],
      (browser) =>
        browser === "edge-latest"
          ? Promise.reject(new Error("msedge is not installed"))
          : Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
    );
    expect(await t.run()).toBe(EXIT.ok);
    expect(t.bodies[0]).toMatchObject({ agent: identity(), browsers: {} });
    expect(t.bodies[0]).not.toHaveProperty("platforms");
    expect(t.bodies.at(-1)?.["browsers"]).toEqual({
      "chrome-latest": "ready",
      "firefox-latest": "ready",
      "edge-latest": "unavailable",
    });
    expect(t.out).toContain("Chrome is ready.");
    expect(t.err.join("\n")).toContain("Microsoft Edge is not installed on this machine");
  });

  it("keeps the other browsers when one fails, and prepares each only once", async () => {
    const asked: string[] = [];
    const t = setup(
      [
        agentAnswer(["chrome-latest", "firefox-latest"]),
        agentAnswer(["chrome-latest", "firefox-latest"]),
      ],
      (browser) => {
        asked.push(browser);
        return browser === "chrome-latest"
          ? Promise.reject(new Error("download failed"))
          : Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" });
      },
    );
    await t.run();
    expect(asked).toEqual(["chrome-latest", "firefox-latest"]);
    expect(t.bodies.at(-1)?.["browsers"]).toEqual({
      "chrome-latest": "unavailable",
      "firefox-latest": "ready",
    });
    expect(t.err.join("\n")).toContain("Chrome could not be downloaded or started");
  });

  it("opens the browser the job names", async () => {
    const t = setup(
      [
        agentAnswer(["firefox-latest"]),
        agentAnswer(["firefox-latest"], { ...JOB, browser: "firefox-latest" }),
      ],
      (browser) => Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
    );
    await t.run();
    expect(t.opened.map((launcher) => (launcher as { name: string }).name)).toEqual([
      "firefox-latest",
    ]);
  });

  it("asks the server for its engine again before each job, so a fix needs no restart", async () => {
    const t = setup(
      [
        agentAnswer(["firefox-latest"]),
        agentAnswer(["firefox-latest"], { ...JOB, browser: "firefox-latest" }),
      ],
      (browser) => Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
      { BEEVAL_ENGINE_PATH: "" },
      undefined,
      undefined,
      // A new engine each time it is asked, as after a deploy between the two.
      (() => {
        let sent = 0;
        return () => {
          const bytes = new TextEncoder().encode(`/* engine ${String((sent += 1))} */`);
          const digest = createHash("sha256").update(bytes).digest("hex");
          return new Response(bytes, {
            status: 200,
            headers: { "x-beeval-engine-version": "1.0.0", "x-beeval-engine-sha256": digest },
          });
        };
      })(),
    );
    await t.run();
    // At the start, then before the job: each download is announced.
    expect(t.paths.filter((path) => path === "/local/engine")).toHaveLength(2);
    expect(t.out.filter((line) => line.includes("1.0.0"))).toHaveLength(2);
    expect(t.opened).toHaveLength(1);
  });

  it("restarts as a newer version of itself every quarter of an hour, between jobs", async () => {
    let clock = Date.parse("2026-12-21T10:00:00Z");
    const relaunched: string[] = [];
    const t = setup(
      [
        () => {
          clock += 16 * 60_000;
          return agentAnswer([])();
        },
        agentAnswer([]),
        agentAnswer([]),
      ],
      (browser) => Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
    );
    const code = await t.runWith({
      now: () => new Date(clock),
      relaunch: (version) => {
        relaunched.push(version);
        return Promise.resolve(7);
      },
      registry: () => json(200, { version: "99.0.0" }),
    });
    expect(relaunched).toEqual(["99.0.0"]);
    expect(code).toBe(7);
    expect(t.out.some((line) => line.includes("99.0.0"))).toBe(true);
  });

  it("asks for nothing just after the machine slept, until it stayed awake for a minute", async () => {
    let clock = Date.parse("2026-12-22T17:00:00Z");
    const claimedAt: number[] = [];
    const claim = () => {
      claimedAt.push(clock);
      return agentAnswer([])();
    };
    const t = setup([claim, claim], () => Promise.reject(new Error("none")));
    // Asleep for an hour in the first pause, and again ten pauses later.
    let pauses = 0;
    await t.runWith({
      now: () => new Date(clock),
      pause: (ms) => {
        pauses += 1;
        clock += ms + (pauses === 1 || pauses === 11 ? 3_600_000 : 0);
      },
    });
    // The first pause (2 s), nine of the wait thrown away, the second sleep, a whole minute.
    expect((claimedAt[1] as number) - (claimedAt[0] as number)).toBe(
      2 * 3_600_000 + (1 + 10 + 30) * 2_000,
    );
  });

  it("keeps the machine awake for as long as a job runs, and no longer", async () => {
    const held: string[] = [];
    const t = setup([agentAnswer(["chrome-latest"], JOB), agentAnswer([])], (browser) =>
      Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
    );
    await t.runWith({
      awake: () => {
        held.push(`from ${t.bodies.length}`);
        return () => held.push(`to ${t.bodies.length}`);
      },
    });
    expect(held).toEqual(["from 1", "to 1"]);
  });

  it("goes to the background only once the terminal was told all that would stop it there", async () => {
    const browsers = () => Promise.reject(new Error("none"));
    const started: (number | null)[] = [];
    const background: Local["background"] = async (_stop, _m, _io, check) => {
      const refused = await check();
      started.push(refused);
      return refused ?? EXIT.ok;
    };
    const unanswered = setup([], browsers, { BEEVAL_ACCEPT_LICENSE: "" });
    expect(await unanswered.runWith({ background }, "--background")).toBe(EXIT.usage);
    const refused = setup([], browsers, { BEEVAL_ACCEPT_LICENSE: "" });
    const yes = { background, ask: () => Promise.resolve("yes") };
    expect(await refused.runWith(yes, "--background", "--nonsense=1")).toBe(EXIT.usage);
    const accepted = setup([], browsers, { BEEVAL_ACCEPT_LICENSE: "" });
    expect(await accepted.runWith(yes, "--background")).toBe(EXIT.ok);
    expect(started).toEqual([EXIT.usage, EXIT.usage, null]);
    // It only checks: the work is asked for by the agent in the background.
    expect(accepted.bodies).toEqual([]);
  });

  it("moves at once to the version the installation names, even an older one", async () => {
    const relaunched: string[] = [];
    const t = setup(
      [
        () =>
          json(200, {
            agent: { id: "a", kind: "organization", name: "lab", browsers: [], version: "1.0.0" },
            job: null,
          }),
        agentAnswer([]),
      ],
      (browser) => Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
    );
    const code = await t.runWith({
      relaunch: (version) => {
        relaunched.push(version);
        return Promise.resolve(75);
      },
      registry: () => json(200, { version: "99.0.0" }),
    });
    expect(relaunched).toEqual(["1.0.0"]);
    expect(code).toBe(75);
  });

  it("compares releases by number", () => {
    expect(isNewer("1.2.10", "1.2.9")).toBe(true);
    expect(isNewer("1.2.9", "1.2.9")).toBe(false);
    expect(isNewer("1.2.8", "1.3.0")).toBe(false);
  });

  it("names the job it holds on every decision", async () => {
    const t = setup(
      [
        agentAnswer(["firefox-latest"]),
        agentAnswer(["firefox-latest"], { ...JOB, browser: "firefox-latest" }),
      ],
      (browser) => Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
    );
    expect(await t.run()).toBe(EXIT.ok);
    expect(t.jobHeaders).toEqual([JOB.job.id]);
  });

  it("stops with exit 12 when revoked during a decision", async () => {
    const t = setup(
      [
        agentAnswer(["firefox-latest"]),
        agentAnswer(["firefox-latest"], { ...JOB, browser: "firefox-latest" }),
      ],
      (browser) => Promise.resolve({ launcher: launcherOf(browser), version: "1.65.1" }),
      {},
      undefined,
      () => json(401, { code: "unauthorized", message: "revoked", reason: "revoked" }),
    );
    expect(await t.run()).toBe(EXIT.auth);
    expect(t.err.join("\n")).toContain("this agent or its token was revoked");
  });

  it("gives back a job whose browser is not ready, and goes on", async () => {
    const t = setup([agentAnswer([], { ...JOB, browser: "edge-latest" }), agentAnswer([])], () =>
      Promise.reject(new Error("never asked")),
    );
    expect(await t.run()).toBe(EXIT.ok);
    expect(t.paths).toContain(`/executor/jobs/${JOB.job.id}/fail`);
    expect(t.opened).toEqual([]);
  });

  it("says which program could not unpack a download, and why", async () => {
    const t = setup([agentAnswer(["chrome-latest"]), agentAnswer([])], () =>
      Promise.reject(new UnpackError("unzip", "the program is not installed")),
    );
    await t.run();
    expect(t.err.join("\n")).toContain("Chrome was downloaded, but unzip could not unpack it");
    expect(t.err.join("\n")).toContain("Detail: unzip could not unpack Chrome for Testing");
  });

  it("ends what it is downloading when the command ends, and says nothing more of it", async () => {
    const signals: AbortSignal[] = [];
    const t = setup([agentAnswer(["firefox-latest"])], (_browser, signal) => {
      signals.push(signal);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    });
    expect(await t.run()).toBe(EXIT.ok);
    expect(signals[0]?.aborted).toBe(true);
    await new Promise((settle) => setTimeout(settle, 5));
    expect(t.err).toEqual([]);
  });

  it("takes work with no Chromium on the machine", async () => {
    const t = setup(
      [agentAnswer(["firefox-latest"]), agentAnswer([])],
      () => Promise.resolve({ launcher: launcherOf("firefox-latest"), version: "1.65.1" }),
      {},
      { chromium: false, project: false },
    );
    expect(await t.run()).toBe(EXIT.ok);
    expect(t.bodies).toHaveLength(2);
  });

  it.each([
    ["en", "this agent or its token was revoked"],
    ["pt", "este agente ou o token dele foi revogado"],
  ])("stops with exit 12 when revoked, and says so (%s)", async (lang, said) => {
    const t = setup(
      [() => json(401, { code: "unauthorized", message: "revoked", reason: "revoked" })],
      () => Promise.reject(new Error("never asked")),
      { BEEVAL_LANG: lang },
    );
    expect(await t.run()).toBe(EXIT.auth);
    expect(t.err.join("\n")).toContain(said);
  });
});

describe("beeval executor with a CI/CD token", () => {
  it("ends with --once when there is no work, as in a pipeline", async () => {
    const t = setup([() => json(204)], () => Promise.reject(new Error("never asked")));
    expect(await t.run("--once")).toBe(EXIT.ok);
    expect(t.bodies).toHaveLength(1);
  });

  it("without Chromium, ends with exit 11 before it claims anything", async () => {
    const t = setup(
      [() => json(200, JOB)],
      () => Promise.reject(new Error("never asked")),
      {},
      {
        chromium: false,
        project: true,
      },
    );
    expect(await t.run("--once")).toBe(EXIT.testsNotRun);
    expect(t.bodies).toEqual([]);
    expect(t.err.join("\n")).toContain("npx playwright install chromium");
  });

  it("opens this package's Chromium for a job that names no browser", async () => {
    const t = setup([() => json(200, JOB)], () => Promise.reject(new Error("never asked")));
    expect(await t.run("--once")).toBe(EXIT.ok);
    expect(t.opened.map((launcher) => (launcher as { name: string }).name)).toEqual(["chromium"]);
    expect(t.jobHeaders).toEqual([null]);
  });

  it("refuses the flags of the local mobile engine, which left", async () => {
    const t = setup([], () => Promise.reject(new Error("never asked")));
    expect(await t.run("--android-app", "app.apk")).toBe(EXIT.usage);
  });
});

describe("what the executor sends", () => {
  it("redacts every secret of four characters or more, the longest first", () => {
    const redact = redactor(["abc", "secret", "secret-longer"]);
    expect(redact("a secret-longer and a secret and abc")).toBe(
      "a [redacted] and a [redacted] and abc",
    );
  });
});

describe("what an agent records of a job", () => {
  const outcome = {
    state: "passed",
    steps: [],
    script: null,
    environment: {},
    ended: { state: "completed", stopReason: "completed" },
    test: { fileName: "a.spec.ts", content: "test" },
  } as unknown as CaseOutcome;

  /** A link to a server that answers each path as `answer` says. */
  function linked(answer: (path: string, nth: number) => Response | Error, numbered = true) {
    const sent: { path: string; message: string | null; whole: boolean }[] = [];
    const waits: number[] = [];
    const seen = new Map<string, number>();
    const post = poster("https://beeval.test/api", "t", {
      fetch: (input, init) => {
        const path = String(input).split("/").at(-1) ?? "";
        const headers = new Headers(init?.headers);
        const digest = createHash("sha256").update(String(init?.body)).digest("hex");
        sent.push({
          path,
          message: headers.get("x-beeval-message"),
          whole: headers.get("x-beeval-sha256") === digest,
        });
        const nth = (seen.get(path) ?? 0) + 1;
        seen.set(path, nth);
        const given = answer(path, nth);
        return given instanceof Error ? Promise.reject(given) : Promise.resolve(given);
      },
    });
    const link = linkJob(
      { id: "j", kind: "exploration", lease: "l", leaseSeconds: 60, numbered },
      post,
      (text) => text,
      { sleep: (ms) => Promise.resolve(void waits.push(ms)), interrupted: () => false },
    );
    return { link, sent, waits };
  }

  it("sends the test again, under the same number, until the server has it", async () => {
    const t = linked((path, nth) =>
      path === "generated-test" && nth < 3
        ? nth === 1
          ? new TypeError("fetch failed")
          : json(500, {})
        : json(204),
    );
    t.link.report.event({
      occurredAt: "2026-12-22T00:00:00.000Z",
      type: "route_visited",
      route: "/",
      detail: {},
    });
    expect(await t.link.close(outcome, false)).toBe("finished");
    expect(t.sent).toEqual([
      { path: "events", message: "1", whole: true },
      { path: "generated-test", message: "2", whole: true },
      { path: "generated-test", message: "2", whole: true },
      { path: "generated-test", message: "2", whole: true },
      { path: "finish", message: "3", whole: true },
    ]);
    expect(t.waits).toEqual([1000, 2000]);
  });

  it("never tells of the end when the server did not answer for what came before", async () => {
    const t = linked((path) => (path === "generated-test" ? json(503, {}) : json(204)));
    expect(await t.link.close(outcome, false)).toBe("lost");
    expect(t.sent.some(({ path }) => path === "finish")).toBe(false);
  });

  it("sends each message once to a server that keeps no numbers", async () => {
    const t = linked(() => json(500, {}), false);
    expect(await t.link.close(outcome, false)).toBe("unsent");
    expect(t.sent.map(({ path, message }) => [path, message])).toEqual([
      ["generated-test", null],
      ["finish", null],
    ]);
  });
});
