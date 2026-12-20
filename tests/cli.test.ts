/**
 * The `beeval` command with a fake beeval: argument parsing, the pipeline's
 * test commands, every refusal and its exit code, and the JUnit report.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SERVER, parseArgs, serverOf } from "../src/args.js";
import { main } from "../src/cli.js";
import { withServerKey } from "../src/server-key.js";
import { EXIT, messagesFor } from "../src/messages.js";
import { exitFor, renderJunit, type Io, type PipelineRun } from "../src/tests.js";

function harness(
  env: Record<string, string> = {},
  server: (url: string, init?: RequestInit) => Response = () => new Response("{}", { status: 200 }),
) {
  const out: string[] = [];
  const err: string[] = [];
  // English unless a test says otherwise, whatever the language of the machine
  // that runs the suite: a test that wants Portuguese sets `LANG`.
  const all = { LANG: "en_US.UTF-8", ...env };
  const io: Io = {
    env: all,
    fetch: ((url: string, init?: RequestInit) =>
      Promise.resolve(server(String(url), init))) as typeof fetch,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sleep: () => Promise.resolve(),
    m: messagesFor(all),
  };
  return { io, out, err };
}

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
    const { io, err } = harness();
    expect(await main(["test", "list", "--server"], io)).toBe(EXIT.usage);
    expect(err[0]).toMatch(/--server needs a value/);
  });

  it.each(["start", "stop", "restart", "status"])(
    "has no background agent: %s is an unknown command",
    async (command) => {
      const { io, err } = harness();
      expect(await main([command], io)).toBe(EXIT.usage);
      expect(err.join("\n")).toContain("beeval executor");
      expect(err.join("\n")).not.toMatch(/beeval (start|stop|restart|status)\b/);
    },
  );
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
    const { io, err } = harness({ BEEVAL_SERVER: "https://b/api" });
    expect(await main(["test", "list"], io)).toBe(EXIT.auth);
    expect(err[0]).toMatch(/BEEVAL_TOKEN/);
  });

  it("runs the named tests, waits, writes JUnit and exits on the outcome, never printing the token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeval-junit-"));
    const seen: { url: string; auth: string | null }[] = [];
    let polls = 0;
    const { io, out, err } = harness(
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
      { BEEVAL_SERVER: "https://b/api", BEEVAL_TOKEN: "x" },
      () => new Response("{}", { status: 401 }),
    );
    expect(await main(["test", "list", "--json"], io)).toBe(EXIT.auth);
  });
});

describe("the server", () => {
  it("is beeval.dev unless --server or BEEVAL_SERVER names another", () => {
    expect(DEFAULT_SERVER).toBe("https://beeval.dev/api");
    expect(serverOf(parseArgs([], new Set()), {})).toBe("https://beeval.dev/api");
    expect(serverOf(parseArgs([], new Set()), { BEEVAL_SERVER: "" })).toBe(
      "https://beeval.dev/api",
    );
    expect(
      serverOf(parseArgs([], new Set()), { BEEVAL_SERVER: "https://staging.beeval.dev/api" }),
    ).toBe("https://staging.beeval.dev/api");
    expect(
      serverOf(parseArgs(["--server", "https://other.test/api"], new Set()), {
        BEEVAL_SERVER: "https://staging.beeval.dev/api",
      }),
    ).toBe("https://other.test/api");
  });
});

describe("a server behind deployment protection", () => {
  const list = async (env: Record<string, string>): Promise<(string | null)[]> => {
    const sent: (string | null)[] = [];
    const { io } = harness({ BEEVAL_TOKEN: "t", ...env }, (_url, init) => {
      sent.push(new Headers(init?.headers).get("x-vercel-protection-bypass"));
      return new Response("[]", { status: 200 });
    });
    await main(["test", "list", "--server", "https://b.test/api"], io);
    return sent;
  };

  it("gets the key, and nothing when there is none", async () => {
    expect(await list({ BEEVAL_SERVER_KEY: "k" })).toEqual(["k"]);
    expect(await list({})).toEqual([null]);
  });

  it("is the only host that gets it", async () => {
    const sent: (string | null)[] = [];
    const fake = ((_url: string, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("x-vercel-protection-bypass"));
      return Promise.resolve(new Response());
    }) as typeof fetch;
    const reach = withServerKey(fake, "https://b.test/api", "k");
    await reach("https://b.test/api/x", { headers: { authorization: "Bearer t" } });
    await reach("https://browsers.test/chrome.zip");
    await reach("https://b.test.evil.test/api");
    expect(sent).toEqual(["k", null, null]);
  });
});
