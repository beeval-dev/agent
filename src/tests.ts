/**
 * `beeval test list | run | stop`: a pipeline drives the tests of one project,
 * with the project's pipeline token in BEEVAL_TOKEN. The token is sent as a
 * header and never printed.
 */
import { writeFile } from "node:fs/promises";
import { enabled, option, serverOf, type Parsed } from "./args.js";
import { EXIT, type Messages } from "./messages.js";

/** What the commands need of the process: its variables, the network, its output, a clock. */
export interface Io {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof fetch;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly m: Messages;
}

export interface PipelineTest {
  readonly id: string;
  readonly caseId: string;
  readonly name: string;
  readonly suite: string | null;
  readonly lastResult: string | null;
}

export interface PipelineRun {
  readonly id: string;
  readonly testId: string;
  readonly caseId: string;
  readonly name: string;
  readonly state: string;
  readonly reason: string | null;
  readonly durationMs: number | null;
  readonly steps: readonly {
    readonly order: number;
    readonly text: string;
    readonly state: string;
    readonly failure: string | null;
  }[];
}

const FINISHED = new Set(["passed", "incomplete", "failed", "stopped", "interrupted", "refused"]);

class AuthError extends Error {}

function client(parsed: Parsed, io: Io) {
  const server = serverOf(parsed, io.env).replace(/\/$/, "");
  const token = io.env["BEEVAL_TOKEN"];
  return {
    server,
    token,
    async call<T>(method: string, path: string, body?: unknown): Promise<T> {
      const answer = await io.fetch(`${server}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token ?? ""}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (answer.status === 401 || answer.status === 403) throw new AuthError();
      const text = await answer.text();
      const json = (text === "" ? null : JSON.parse(text)) as T & { message?: string };
      if (!answer.ok) throw new Error(json?.message ?? `HTTP ${String(answer.status)}`);
      return json;
    },
  };
}

/** The address of a test in the app, from the API's address (`…/api` is the app plus `/api`). */
export function testLink(server: string, caseId: string): string {
  return `${server.replace(/\/api$/, "")}/?screen=test&case=${encodeURIComponent(caseId)}&tab=runs`;
}

const xml = (text: string): string =>
  text.replace(/[<>&"']/g, (c) => `&#${String(c.charCodeAt(0))};`);

/** JUnit XML, the shape Azure DevOps, Jenkins and GitHub test reporters read. */
export function renderJunit(runs: readonly PipelineRun[]): string {
  const failures = runs.filter((run) => run.state === "failed").length;
  const errors = runs.filter((run) => run.state !== "passed" && run.state !== "failed").length;
  const seconds = (ms: number | null): string => ((ms ?? 0) / 1000).toFixed(3);
  const total = runs.reduce((sum, run) => sum + (run.durationMs ?? 0), 0);
  const cases = runs.map((run) => {
    const open = `    <testcase classname="beeval" name="${xml(run.name)}" time="${seconds(run.durationMs)}">`;
    const steps = run.steps
      .map(
        (step) =>
          `${String(step.order)}. ${step.text}: ${step.state}${step.failure ? ` (${step.failure})` : ""}`,
      )
      .join("\n");
    if (run.state === "passed") return `${open}</testcase>`;
    const tag = run.state === "failed" ? "failure" : "error";
    const message = run.reason ?? run.steps.find((step) => step.failure)?.failure ?? run.state;
    return `${open}\n      <${tag} message="${xml(message)}" type="${xml(run.state)}">${xml(steps)}</${tag}>\n    </testcase>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="beeval" tests="${String(runs.length)}" failures="${String(failures)}" errors="${String(errors)}" time="${seconds(total)}">
  <testsuite name="beeval" tests="${String(runs.length)}" failures="${String(failures)}" errors="${String(errors)}" time="${seconds(total)}">
${cases.join("\n")}
  </testsuite>
</testsuites>
`;
}

/** The exit code of a set of runs: failures first, then timeouts, then runs that did not finish. */
export function exitFor(runs: readonly PipelineRun[], timedOut: boolean): number {
  if (runs.some((run) => run.state === "failed")) return EXIT.testsFailed;
  if (timedOut) return EXIT.timeout;
  if (runs.some((run) => run.state !== "passed")) return EXIT.testsNotRun;
  return EXIT.ok;
}

async function guarded(
  io: Io,
  parsed: Parsed,
  work: (api: ReturnType<typeof client>) => Promise<number>,
) {
  const api = client(parsed, io);
  if (api.token === undefined || api.token === "") {
    io.err(io.m.noTestToken);
    return EXIT.auth;
  }
  try {
    return await work(api);
  } catch (error) {
    if (error instanceof AuthError) {
      io.err(io.m.authRefused);
      return EXIT.auth;
    }
    if (error instanceof TypeError || (error as Error).name === "TimeoutError") {
      io.err(io.m.unreachable(api.server));
      return EXIT.unreachable;
    }
    io.err((error as Error).message);
    return EXIT.testsNotRun;
  }
}

async function listTests(api: ReturnType<typeof client>, suite: string | undefined) {
  const query = suite === undefined ? "" : `?suite=${encodeURIComponent(suite)}`;
  return (await api.call<{ tests: PipelineTest[] }>("GET", `/pipeline/tests${query}`)).tests;
}

export function testList(parsed: Parsed, io: Io): Promise<number> {
  return guarded(io, parsed, async (api) => {
    const tests = await listTests(api, option(parsed, io.env, "tag", "BEEVAL_TEST_TAG"));
    if (enabled(parsed, io.env, "json")) io.out(JSON.stringify({ schema: 1, tests }));
    else if (tests.length === 0) io.out(io.m.noTests);
    else for (const test of tests) io.out(`${test.id}  ${test.lastResult ?? "-"}  ${test.name}`);
    return EXIT.ok;
  });
}

export function testRun(parsed: Parsed, io: Io): Promise<number> {
  return guarded(io, parsed, async (api) => {
    const suite = option(parsed, io.env, "tag", "BEEVAL_TEST_TAG");
    const tests = await listTests(api, suite);
    const wanted = parsed.positionals.map((word) => word.toLowerCase());
    const chosen =
      enabled(parsed, io.env, "all") || (suite !== undefined && wanted.length === 0)
        ? tests
        : tests.filter(
            (test) =>
              wanted.includes(test.id.toLowerCase()) || wanted.includes(test.name.toLowerCase()),
          );
    if (chosen.length === 0) {
      io.err(io.m.noTests);
      return EXIT.usage;
    }
    let runs: PipelineRun[] = [];
    for (const test of chosen) {
      runs.push(await api.call<PipelineRun>("POST", "/pipeline/runs", { testId: test.id }));
    }
    const json = enabled(parsed, io.env, "json");
    if (!json) io.out(io.m.started_runs(runs.length));

    let timedOut = false;
    if (enabled(parsed, io.env, "wait", "BEEVAL_TEST_WAIT")) {
      const seconds = Number(option(parsed, io.env, "timeout", "BEEVAL_TEST_TIMEOUT") ?? "1800");
      const deadline = Date.now() + seconds * 1000;
      while (runs.some((run) => !FINISHED.has(run.state))) {
        if (Date.now() > deadline) {
          timedOut = true;
          if (!json) io.err(io.m.runsTimeout(seconds));
          break;
        }
        await io.sleep(5000);
        runs = await Promise.all(
          runs.map((run) =>
            FINISHED.has(run.state)
              ? run
              : api.call<PipelineRun>("GET", `/pipeline/runs/${run.id}`),
          ),
        );
      }
    }

    const junit = option(parsed, io.env, "junit", "BEEVAL_TEST_JUNIT");
    if (junit !== undefined) {
      await writeFile(junit, renderJunit(runs));
      if (!json) io.out(io.m.junit(junit));
    }
    if (json) {
      io.out(
        JSON.stringify({
          schema: 1,
          runs: runs.map((run) => ({ ...run, url: testLink(api.server ?? "", run.caseId) })),
        }),
      );
    } else {
      for (const run of runs)
        io.out(`${run.state.padEnd(11)} ${run.name}  ${testLink(api.server ?? "", run.caseId)}`);
      const passed = runs.filter((run) => run.state === "passed").length;
      const failed = runs.filter((run) => run.state === "failed").length;
      io.out(io.m.summary(passed, failed, runs.length - passed - failed));
    }
    return exitFor(runs, timedOut);
  });
}

export function testStop(parsed: Parsed, io: Io): Promise<number> {
  return guarded(io, parsed, async (api) => {
    const ids = enabled(parsed, io.env, "all")
      ? (await api.call<{ runs: PipelineRun[] }>("GET", "/pipeline/runs?active=true")).runs.map(
          (run) => run.id,
        )
      : parsed.positionals;
    if (ids.length === 0 && !enabled(parsed, io.env, "all")) {
      io.err(io.m.usage);
      return EXIT.usage;
    }
    for (const id of ids) await api.call("POST", `/pipeline/runs/${encodeURIComponent(id)}/stop`);
    io.out(io.m.stoppedRuns(ids.length));
    return EXIT.ok;
  });
}
