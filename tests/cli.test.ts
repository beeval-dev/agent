/**
 * The `beeval` command with a fake machine and a fake beeval: argument
 * parsing, the state's permissions, where the secret travels, every refusal
 * and its exit code, idempotency, the JSON status, and the JUnit report.
 */
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import type { Host, Io } from "../src/agent.js";
import { main } from "../src/cli.js";
import { EXIT, messagesFor } from "../src/messages.js";
import { exitFor, renderJunit, type PipelineRun } from "../src/tests.js";

interface FakeHost extends Host {
  readonly spawned: { dir: string; secrets: Record<string, string> }[];
  readonly installed: string[][];
  readonly killed: number[];
  earlier: number;
}

/**
 * A machine whose background process is a number. `spawn` writes the process id
 * and the log lines the real process would write; a `stop` file ends it.
 */
function fakeHost(
  options: {
    log?: string[];
    browsers?: string[];
    installFails?: boolean;
    ignoresStop?: boolean;
  } = {},
): FakeHost {
  const present = new Set(options.browsers ?? ["chromium"]);
  let running: { pid: number; dir: string } | null = null;
  const host: FakeHost = {
    spawned: [],
    installed: [],
    killed: [],
    earlier: 0,
    spawn(dir, secrets) {
      host.spawned.push({ dir, secrets: { ...secrets } });
      running = { pid: 4242, dir };
      writeFileSync(join(dir, "agent.pid"), "4242\n");
      writeFileSync(join(dir, "agent.log"), `${(options.log ?? []).join("\n")}\n`);
      return Promise.resolve();
    },
    alive(pid) {
      if (running === null || running.pid !== pid) return false;
      if (!options.ignoresStop && existsSync(join(running.dir, "stop"))) running = null;
      return running !== null;
    },
    kill(pid) {
      host.killed.push(pid);
      running = null;
      return Promise.resolve();
    },
    browsers: (wanted) => Promise.resolve(wanted.filter((name) => present.has(name))),
    installBrowsers(missing) {
      host.installed.push([...missing]);
      if (options.installFails) return Promise.resolve(false);
      for (const name of missing) present.add(name);
      return Promise.resolve(true);
    },
    removeEarlier() {
      host.earlier += 1;
      return Promise.resolve(false);
    },
  };
  return host;
}

function harness(
  host: Host,
  env: Record<string, string> = {},
  server: (url: string, init?: RequestInit) => Response = () => new Response("{}", { status: 200 }),
) {
  const home = mkdtempSync(join(tmpdir(), "beeval-cli-"));
  const out: string[] = [];
  const err: string[] = [];
  // English unless a test says otherwise, whatever the language of the machine
  // that runs the suite: a test that wants Portuguese sets `LANG`.
  const all = { BEEVAL_AGENT_HOME: home, LANG: "en_US.UTF-8", ...env };
  const io: Io = {
    env: all,
    host,
    fetch: ((url: string, init?: RequestInit) =>
      Promise.resolve(server(String(url), init))) as typeof fetch,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sleep: () => Promise.resolve(),
    m: messagesFor(all),
  };
  return { io, home, out, err };
}

const START = [
  "start",
  "--server",
  "https://beeval.example/api",
  "--code",
  "one-time",
  "--allow",
  "shop.internal, *.corp.example",
];

describe("arguments", () => {
  it("reads commands, flags, switches and positionals", () => {
    const parsed = parseArgs(
      ["test", "run", "a", "b", "--tag", "smoke", "--wait", "--timeout=30"],
      new Set(["wait"]),
    );
    expect(parsed.command).toEqual(["test", "run"]);
    expect(parsed.positionals).toEqual(["a", "b"]);
    expect(parsed.flags.get("tag")).toBe("smoke");
    expect(parsed.flags.get("wait")).toBe(true);
    expect(parsed.flags.get("timeout")).toBe("30");
  });

  it("refuses a flag without its value", async () => {
    const { io, err } = harness(fakeHost());
    expect(await main(["start", "--server"], io)).toBe(EXIT.usage);
    expect(err[0]).toMatch(/--server needs a value/);
  });
});

/**
 * Windows has no permission bits. The state folder sits in the person's
 * profile there, and the profile's access list is what keeps it theirs.
 */
const POSIX = process.platform !== "win32";

describe("beeval start", () => {
  it("writes its state readable by the user alone, keeps the secret out of every file and argument, and leaves a background process", async () => {
    const host = fakeHost();
    const { io, home, out } = harness(host);
    expect(await main(START, io)).toBe(EXIT.ok);
    if (POSIX) {
      expect(statSync(join(home, "state.json")).mode & 0o777).toBe(0o600);
      expect(statSync(home).mode & 0o777).toBe(0o700);
    }
    expect(readFileSync(join(home, "state.json"), "utf8")).not.toContain("one-time");
    // The one-time code reaches the background process in its environment only.
    expect(host.spawned).toEqual([{ dir: home, secrets: { BEEVAL_AGENT_CODE: "one-time" } }]);
    expect(out).toContain("The agent is running.");
    const state = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as object;
    expect(state).toMatchObject({
      capacity: 2,
      browsers: ["chromium"],
      pinned: false,
      allow: ["shop.internal", "*.corp.example"],
    });
  });

  it("refuses to start with no allowed address", async () => {
    const { io, err } = harness(fakeHost());
    expect(await main(["start", "--server", "https://b/api", "--code", "c"], io)).toBe(EXIT.usage);
    expect(err[0]).toMatch(/allowed addresses are empty/);
  });

  it("downloads a missing browser once, and says so", async () => {
    const host = fakeHost({ browsers: [] });
    const { io, out } = harness(host);
    expect(await main(START, io)).toBe(EXIT.ok);
    expect(host.installed).toEqual([["chromium"]]);
    expect(out[0]).toMatch(/Downloading chromium/);
    await main(["stop"], io);
    await main(["start"], io);
    expect(host.installed).toHaveLength(1);
  });

  it("says what to do when the browser cannot be downloaded, in the person's language", async () => {
    const failing = harness(fakeHost({ browsers: [], installFails: true }), {
      LANG: "pt_BR.UTF-8",
    });
    expect(await main(START, failing.io)).toBe(EXIT.machine);
    expect(failing.err[0]).toMatch(/Não foi possível baixar chromium.*HTTPS_PROXY/);
    expect((failing.io.host as FakeHost).spawned).toHaveLength(0);
  });

  it("refuses a browser it does not run", async () => {
    const { io, err } = harness(fakeHost());
    expect(await main([...START, "--browsers", "chromium,opera"], io)).toBe(EXIT.usage);
    expect(err[0]).toMatch(/"opera" is not a browser the agent runs/);
  });

  it("accepts the options that only concerned containers, ignores them and says so", async () => {
    const host = fakeHost();
    const { io, err, home } = harness(host);
    expect(
      await main([...START, "--repository", "x/y", "--subnet", "10.0.0.0/24", "--no-pull"], io),
    ).toBe(EXIT.ok);
    expect(err).toEqual([
      "--repository is no longer needed and was ignored.",
      "--subnet is no longer needed and was ignored.",
      "--no-pull is no longer needed and was ignored.",
    ]);
    expect(readFileSync(join(home, "state.json"), "utf8")).not.toMatch(/repository|subnet/);
  });

  it("removes what an agent of the earlier kind left, before starting", async () => {
    const host = fakeHost();
    const { io } = harness(host);
    await main(START, io);
    expect(host.earlier).toBe(1);
  });

  it("refuses a first start with neither code nor token", async () => {
    const { io, err } = harness(fakeHost());
    expect(await main(["start", "--server", "https://b/api", "--allow", "x"], io)).toBe(EXIT.usage);
    expect(err[0]).toMatch(/pipeline token \(--token\)/);
  });

  it("names the proxy when the server does not answer", async () => {
    const { io, err } = harness(fakeHost(), {}, () => {
      throw new TypeError("fetch failed");
    });
    expect(await main(START, io)).toBe(EXIT.unreachable);
    expect(err[0]).toMatch(/HTTPS_PROXY/);
  });

  it("with --wait, returns once the agent is connected", async () => {
    const host = fakeHost({
      log: ['{"event":"router_started"}', '{"event":"router_connected"}'],
    });
    const { io, out } = harness(host);
    expect(await main([...START, "--wait"], io)).toBe(EXIT.ok);
    expect(out).toContain("The agent is connected to beeval.");
  });

  it("with --wait, fails with the reason when the code was refused, and leaves nothing running", async () => {
    const host = fakeHost({
      log: [
        '{"event":"agent_failed","detail":"registration refused (401): the code is used, expired or unknown"}',
      ],
    });
    const { io, err, home } = harness(host);
    expect(await main([...START, "--wait"], io)).toBe(EXIT.refused);
    expect(err[0]).toMatch(/refused the registration/);
    expect(host.killed).toEqual([4242]);
    expect(() => statSync(join(home, "state.json"))).toThrow();
  });

  it("with --wait, gives up after the timeout and says where the log is", async () => {
    const { io, err, home } = harness(fakeHost({ log: [] }));
    expect(await main([...START, "--wait", "--timeout", "0"], io)).toBe(EXIT.timeout);
    expect(err[0]).toMatch(/did not connect within 0 s/);
    expect(err[0]).toContain(join(home, "agent.log"));
  });

  it("is idempotent: a running agent is reported and left alone", async () => {
    const host = fakeHost();
    const { io, out } = harness(host);
    await main(START, io);
    out.length = 0;
    expect(await main(START, io)).toBe(EXIT.ok);
    expect(out[0]).toBe("The agent is already running.");
    expect(host.spawned).toHaveLength(1);
  });

  it("reuses the saved state and the kept credential on a later start, with no flags", async () => {
    const host = fakeHost();
    const { io, home } = harness(host);
    await main(START, io);
    // The background process keeps the credential beeval answered.
    writeFileSync(join(home, "credential"), "kept\n");
    await main(["stop"], io);
    expect(await main(["start"], io)).toBe(EXIT.ok);
    expect(host.spawned[1]?.secrets).toEqual({});
    expect(readFileSync(join(home, "credential"), "utf8")).toBe("kept\n");
  });

  it("registers again when a new code is given, as replacing an agent does", async () => {
    const host = fakeHost();
    const { io, home } = harness(host);
    await main(START, io);
    writeFileSync(join(home, "credential"), "old\n");
    await main(["stop"], io);
    expect(await main(["start", "--code", "replacement"], io)).toBe(EXIT.ok);
    expect(existsSync(join(home, "credential"))).toBe(false);
    expect(host.spawned[1]?.secrets).toEqual({ BEEVAL_AGENT_CODE: "replacement" });
  });

  it("reads every input from the environment, for a pipeline", async () => {
    const host = fakeHost({ log: ['{"event":"router_connected"}'] });
    const { io, home } = harness(host, {
      BEEVAL_SERVER: "https://beeval.example/api",
      BEEVAL_AGENT_TOKEN: "pipeline-token",
      BEEVAL_AGENT_ALLOW: "shop.internal",
      BEEVAL_AGENT_TAGS: "ci",
      BEEVAL_AGENT_CAPACITY: "3",
    });
    expect(await main(["start", "--ephemeral", "--wait"], io)).toBe(EXIT.ok);
    const state = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(state).toMatchObject({ ephemeral: true, tags: ["ci"], capacity: 3 });
    expect(String(state["name"])).toMatch(/^ci-/);
    expect(host.spawned[0]?.secrets).toEqual({ BEEVAL_AGENT_TOKEN: "pipeline-token" });
  });
});

describe("beeval stop and status", () => {
  it("stop with nothing running exits 0", async () => {
    const { io, out } = harness(fakeHost());
    expect(await main(["stop"], io)).toBe(EXIT.ok);
    expect(out[0]).toBe("No agent is running.");
  });

  it("stop asks the agent to end, and does not kill one that ends by itself", async () => {
    const host = fakeHost();
    const { io, out, home } = harness(host);
    await main(START, io);
    expect(await main(["stop"], io)).toBe(EXIT.ok);
    expect(host.killed).toEqual([]);
    expect(existsSync(join(home, "stop"))).toBe(false);
    expect(existsSync(join(home, "agent.pid"))).toBe(false);
    expect(out).toContain("The agent was stopped.");
  });

  it("stop kills an agent that does not end in time", async () => {
    const host = fakeHost({ ignoresStop: true });
    const { io } = harness(host);
    await main(START, io);
    expect(await main(["stop"], io)).toBe(EXIT.ok);
    expect(host.killed).toEqual([4242]);
  });

  it("status --json has a stable shape", async () => {
    const host = fakeHost({
      log: [
        '{"event":"router_connected"}',
        '{"event":"agent_capabilities","browsers":["chromium"],"devices":[{"platform":"android","versions":["17"]}],"unavailable":[{"what":"ios","reason":"no_tools"}]}',
        '{"event":"router_sessions","inUse":1}',
      ],
    });
    const { io, out } = harness(host);
    await main(START, io);
    out.length = 0;
    expect(await main(["status", "--json"], io)).toBe(EXIT.ok);
    expect(JSON.parse(out[0] ?? "{}")).toEqual({
      schema: 2,
      agent: { state: "running", connected: true },
      sessionsInUse: 1,
      capacity: 2,
      server: "https://beeval.example/api",
      allow: ["shop.internal", "*.corp.example"],
      ephemeral: false,
      runs: { browsers: ["chromium"], android: ["17"], ios: [] },
      unavailable: [{ what: "ios", reason: "no_tools" }],
    });
  });

  it("status says what the machine runs and, in one line each, what it lacks and what to do", async () => {
    const host = fakeHost({
      log: [
        '{"event":"router_connected"}',
        '{"event":"agent_capabilities","browsers":["chromium"],"devices":[],"unavailable":[{"what":"android","reason":"no_virtualization"}]}',
      ],
    });
    const { io, out } = harness(host);
    await main(START, io);
    out.length = 0;
    await main(["status"], io);
    expect(out).toContain("Agent: running");
    expect(out).toContain("Browsers: chromium");
    expect(out.find((line) => line.startsWith("Android emulators:"))).toMatch(
      /not available\. Virtualization is not available on this machine/,
    );
  });

  it("status speaks Portuguese under a Portuguese locale", async () => {
    const { io, out } = harness(fakeHost(), { LANG: "pt_BR.UTF-8" });
    await main(["status"], io);
    expect(out[0]).toBe("Agente: parado");
  });
});

describe("beeval test", () => {
  const run = (state: string, extra: Partial<PipelineRun> = {}): PipelineRun => ({
    id: `run-${state}`,
    testId: "t",
    caseId: "c",
    name: `Buy & <pay> ${state}`,
    state,
    reason: null,
    durationMs: 1500,
    steps: [
      {
        order: 1,
        text: "Open the shop",
        state: state === "failed" ? "failed" : "passed",
        failure: state === "failed" ? "not found" : null,
      },
    ],
    ...extra,
  });

  it("writes JUnit with failures, errors and escaped names", () => {
    const xml = renderJunit([run("passed"), run("failed"), run("refused", { reason: "version" })]);
    expect(xml).toContain('tests="3" failures="1" errors="1"');
    expect(xml).toContain("Buy &#38; &#60;pay&#62; failed");
    expect(xml).toContain('<failure message="not found" type="failed">');
    expect(xml).toContain('<error message="version" type="refused">');
  });

  it("exits 0 only when every run passed", () => {
    expect(exitFor([run("passed")], false)).toBe(EXIT.ok);
    expect(exitFor([run("passed"), run("failed")], true)).toBe(EXIT.testsFailed);
    expect(exitFor([run("running")], true)).toBe(EXIT.timeout);
    expect(exitFor([run("refused")], false)).toBe(EXIT.testsNotRun);
    // A run with a step it did not do is finished, and it is not a pass.
    expect(exitFor([run("incomplete")], false)).toBe(EXIT.testsNotRun);
  });

  it("needs BEEVAL_TOKEN, and says so", async () => {
    const { io, err } = harness(fakeHost(), { BEEVAL_SERVER: "https://b/api" });
    expect(await main(["test", "list"], io)).toBe(EXIT.auth);
    expect(err[0]).toMatch(/BEEVAL_TOKEN/);
  });

  it("runs the named tests, waits, writes JUnit and exits on the outcome, never printing the token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeval-junit-"));
    const seen: { url: string; auth: string | null }[] = [];
    let polls = 0;
    const { io, out, err } = harness(
      fakeHost(),
      { BEEVAL_SERVER: "https://b/api", BEEVAL_TOKEN: "secret-token" },
      (url, init) => {
        seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
        if (url.endsWith("/pipeline/tests")) {
          return Response.json({
            tests: [
              { id: "t1", caseId: "c1", name: "Buy one", suite: null, lastResult: "passed" },
              { id: "t2", caseId: "c2", name: "Other", suite: null, lastResult: null },
            ],
          });
        }
        if (url.endsWith("/pipeline/runs"))
          return Response.json({ ...run("queued"), id: "r1", name: "Buy one" }, { status: 201 });
        polls++;
        return Response.json({
          ...run(polls < 2 ? "running" : "failed"),
          id: "r1",
          name: "Buy one",
        });
      },
    );
    const junit = join(dir, "report.xml");
    expect(await main(["test", "run", "buy one", "--wait", "--junit", junit], io)).toBe(
      EXIT.testsFailed,
    );
    expect(readFileSync(junit, "utf8")).toContain("<failure");
    expect(seen.filter((call) => call.url.endsWith("/pipeline/runs"))).toHaveLength(1);
    expect(seen.every((call) => call.auth === "Bearer secret-token")).toBe(true);
    expect([...out, ...err].join("\n")).not.toContain("secret-token");
    expect(out.join("\n")).toContain("https://b/?screen=test&case=c&tab=runs");
  });

  it("answers 12 when beeval refuses the token", async () => {
    const { io } = harness(
      fakeHost(),
      { BEEVAL_SERVER: "https://b/api", BEEVAL_TOKEN: "x" },
      () => new Response("{}", { status: 401 }),
    );
    expect(await main(["test", "list", "--json"], io)).toBe(EXIT.auth);
  });
});
