/**
 * Feature 014. What the agent does on its machine, with the machine replaced:
 * what it finds and why it does not, what it writes, what it removes, what it
 * lets the server decide and what it does not.
 *
 * The same code against a real browser is in `integration/browser-session`.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { UNAVAILABLE_REASONS as DOMAIN_REASONS } from "../../domain/src/browser-location.js";
import { browserLauncher } from "../src/agent/browsers.js";
import { removeEarlierAgent } from "../src/agent/legacy.js";
import { leftovers, SESSIONS } from "../src/agent/leftovers.js";
import type { Run, Started } from "../src/agent/processes.js";
import { UNAVAILABLE_REASONS } from "../src/agent/reasons.js";
import { systemName } from "../src/agent/router.js";
import { npmCli, updater } from "../src/agent/update.js";

const temp = (): string => mkdtempSync(join(tmpdir(), "beeval-agent-unit-"));
const ok = (stdout = ""): { code: number; stdout: string; stderr: string } => ({
  code: 0,
  stdout,
  stderr: "",
});

describe("the reasons an agent gives", () => {
  it("are the same list the server knows", () => {
    expect([...UNAVAILABLE_REASONS]).toEqual([...DOMAIN_REASONS]);
  });

  it("names the three systems as beeval does", () => {
    expect([systemName("win32"), systemName("darwin"), systemName("linux")]).toEqual([
      "windows",
      "macos",
      "linux",
    ]);
  });
});

describe("leftovers", () => {
  it("records what was started and strikes what ended", async () => {
    const dir = temp();
    const left = leftovers(dir);
    await left.process(11, "browser");
    await left.process(12, "emulator");
    await left.path(join(dir, "x"));
    await left.simulator("ABC");
    await left.processEnded(11);
    expect(await left.read()).toEqual({
      processes: [{ pid: 12, kind: "emulator" }],
      paths: [join(dir, "x")],
      simulators: ["ABC"],
    });
  });

  it("on start removes what a killed agent left, and only what is still its own", async () => {
    const dir = temp();
    const folder = join(dir, SESSIONS, "abandoned");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "profile"), "x");
    const avd = join(dir, "avd", "beeval-1.avd");
    mkdirSync(avd, { recursive: true });
    writeFileSync(
      join(dir, "leftovers.json"),
      JSON.stringify({
        processes: [
          { pid: 100, kind: "browser" },
          { pid: 200, kind: "emulator" },
          { pid: 300, kind: "browser" },
        ],
        paths: [avd],
        simulators: ["SIM-1"],
      }),
    );
    const killed: number[] = [];
    const deleted: string[] = [];
    const left = leftovers(dir, {
      alive: (pid) => pid !== 300,
      // 200 was reused by a program of the person's since the agent died.
      programOf: (pid) => Promise.resolve(pid === 100 ? "node.exe" : "winword.exe"),
      killTree: (pid) => {
        killed.push(pid);
        return Promise.resolve();
      },
      deleteSimulator: (id) => {
        deleted.push(id);
        return Promise.resolve();
      },
    });
    expect(await left.sweep()).toEqual({ processes: 1, paths: 2, simulators: 1 });
    expect(killed).toEqual([100]);
    expect(deleted).toEqual(["SIM-1"]);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(avd)).toBe(false);
    expect(await left.read()).toEqual({ processes: [], paths: [], simulators: [] });
  });
});

/** A program that prints one line and ends when its input closes, or never. */
function fakeProgram(line: string | null, stubborn = false): Started & { stdinEnded: boolean } {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stdin: PassThrough;
    pid: number;
  };
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 777;
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => (end = resolve));
  const program = { pid: 777, child: child as never, ended, stdinEnded: false };
  child.stdin.on("finish", () => {
    program.stdinEnded = true;
    if (!stubborn) end();
  });
  if (line !== null) setImmediate(() => child.stdout.write(`${line}\n`));
  return Object.assign(program, { end });
}

describe("a web session's programs", () => {
  const proxy = () => {
    const state = { closed: false, refuse: (_host: string): void => undefined };
    return {
      state,
      start: ((options: { onRefused: (host: string, from: string) => void }) => {
        state.refuse = (host) => options.onRefused(host, "127.0.0.1");
        return Promise.resolve({
          url: "http://127.0.0.1:1",
          refused: [],
          close: () => {
            state.closed = true;
            return Promise.resolve();
          },
        });
      }) as never,
    };
  };

  it("starts the browser with the session's folder as its temporary folder and the proxy as its only way out", async () => {
    const dir = temp();
    const left = leftovers(dir);
    const p = proxy();
    const calls: { args: readonly string[]; env: Record<string, string | undefined> }[] = [];
    const program = fakeProgram('{"endpoint":"ws://127.0.0.1:9/abc"}');
    const launcher = browserLauncher({
      dir,
      allowlist: ["shop.internal"],
      images: [{ browser: "chromium", playwright: "1.65.1" }],
      leftovers: left,
      proxy: p.start,
      start: (_command, args, options) => {
        calls.push({ args, env: { ...options.env } });
        return program;
      },
    });
    const refused: string[] = [];
    const launched = await launcher.start("chromium", "1.65.1", {
      onRefused: (h) => refused.push(h),
    });
    expect(launched).toMatchObject({ endpoint: "ws://127.0.0.1:9/abc", image: "chromium" });
    const env = calls[0]?.env ?? {};
    expect(env["BEEVAL_PROXY"]).toBe("http://127.0.0.1:1");
    expect(env["TEMP"]).toBe(env["TMPDIR"]);
    expect(env["TEMP"]).toContain(join(dir, SESSIONS));
    expect(existsSync(String(env["TEMP"]))).toBe(true);
    // No secret and no address of beeval is an argument of the browser's program.
    expect(calls[0]?.args.join(" ")).not.toMatch(/Bearer|credential|token/i);
    p.state.refuse("outside.test");
    expect(refused).toEqual(["outside.test"]);
    expect((await left.read()).processes).toEqual([{ pid: 777, kind: "browser" }]);

    await launcher.remove(launched.id);
    expect(program.stdinEnded).toBe(true);
    expect(p.state.closed).toBe(true);
    expect(existsSync(String(env["TEMP"]))).toBe(false);
    expect(await left.read()).toEqual({ processes: [], paths: [], simulators: [] });
  });

  it("kills a browser that does not close when asked", async () => {
    const dir = temp();
    const killed: number[] = [];
    const launcher = browserLauncher({
      dir,
      allowlist: ["x"],
      images: [{ browser: "chromium", playwright: "1" }],
      leftovers: leftovers(dir),
      proxy: proxy().start,
      start: () => fakeProgram('{"endpoint":"ws://127.0.0.1:9/abc"}', true),
      kill: (pid) => {
        killed.push(pid);
        return Promise.resolve();
      },
      closeMs: 20,
    });
    const launched = await launcher.start("chromium", "1");
    await launcher.remove(launched.id);
    expect(killed).toEqual([777]);
  });

  it("tells the person when the system gave the browser no sandbox, once it has seen it", async () => {
    const dir = temp();
    const launcher = browserLauncher({
      dir,
      allowlist: ["x"],
      images: [{ browser: "chromium", playwright: "1" }],
      leftovers: leftovers(dir),
      proxy: proxy().start,
      // What the browser server prints on a system that refuses a sandbox.
      start: () => fakeProgram('{"endpoint":"ws://127.0.0.1:9/abc","sandbox":false}'),
    });
    expect(launcher.unavailable?.()).toEqual([]);
    const launched = await launcher.start("chromium", "1");
    // The session still runs.
    expect(launched.endpoint).toBe("ws://127.0.0.1:9/abc");
    expect(launcher.unavailable?.()).toEqual([{ what: "sandbox", reason: "no_sandbox" }]);
    await launcher.remove(launched.id);
  });

  it("says why when the browser cannot start, and leaves no folder", async () => {
    const dir = temp();
    const launcher = browserLauncher({
      dir,
      allowlist: ["x"],
      images: [{ browser: "chromium", playwright: "1" }],
      leftovers: leftovers(dir),
      proxy: proxy().start,
      start: () => fakeProgram('{"failed":"no usable sandbox"}'),
      kill: () => Promise.resolve(),
    });
    await expect(launcher.start("chromium", "1")).rejects.toThrow("no usable sandbox");
    expect(await leftovers(dir).read()).toEqual({ processes: [], paths: [], simulators: [] });
  });
});

describe("what an earlier agent left", () => {
  it("is removed when its file is there, and a machine with no engine is not a failure", async () => {
    const dir = temp();
    const calls: string[] = [];
    const run: Run = (command, args) => {
      calls.push(`${command} ${args.slice(0, 3).join(" ")}`);
      return Promise.resolve({ code: 127, stdout: "", stderr: "" });
    };
    expect(await removeEarlierAgent(dir, run)).toBe(false);
    expect(calls).toEqual([]);
    writeFileSync(join(dir, "compose.yaml"), "name: beeval-agent\n");
    expect(await removeEarlierAgent(dir, run)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(existsSync(join(dir, "compose.yaml"))).toBe(false);
  });
});

describe("the agent updating itself", () => {
  it("finds npm beside Node on each system's layout", () => {
    const windows = join("C:", "node", "node_modules", "npm", "bin", "npm-cli.js");
    expect(npmCli(join("C:", "node", "node.exe"), (path) => path === windows)).toBe(windows);
    expect(
      npmCli(
        "/usr/bin/node",
        (path) => path === join("/usr", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
      ),
    ).toContain("npm-cli.js");
    expect(npmCli("/usr/bin/node", () => false)).toBeNull();
  });

  const installing = (
    dir: string,
    succeed: boolean,
  ): { run: Run; calls: (readonly string[])[] } => {
    const calls: (readonly string[])[] = [];
    return {
      calls,
      run: (_command, args) => {
        calls.push(args);
        if (succeed) {
          const home = String(args[args.indexOf("--prefix") + 1]);
          mkdirSync(join(home, "node_modules", "@beeval", "agent", "dist"), { recursive: true });
          writeFileSync(join(home, "node_modules", "@beeval", "agent", "dist", "cli.js"), "");
        }
        return Promise.resolve(succeed ? ok() : { code: 1, stdout: "", stderr: "" });
      },
    };
  };

  it("installs the version beeval named into its own folder and hands back its command", async () => {
    const dir = temp();
    const { run, calls } = installing(dir, true);
    const update = updater({ dir, run, npm: "/npm" });
    const command = await update.install("2.1.0");
    expect(command).toBe(
      join(dir, "versions", "2.1.0", "node_modules", "@beeval", "agent", "dist", "cli.js"),
    );
    expect(calls[0]).toEqual(expect.arrayContaining(["install", "@beeval/agent@2.1.0"]));
    // Already there: nothing is downloaded again.
    expect(await update.install("2.1.0")).toBe(command);
    expect(calls).toHaveLength(1);
  });

  it("does not use a version that is not a version", async () => {
    const { run, calls } = installing(temp(), true);
    const update = updater({ dir: temp(), run, npm: "/npm" });
    for (const version of ["latest", "2.1.0 && rm -rf /", "../../x", ""]) {
      expect(await update.install(version)).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  it("waits a day before trying again an install that failed", async () => {
    const dir = temp();
    const { run, calls } = installing(dir, false);
    let now = 0;
    const update = updater({ dir, run, npm: "/npm", now: () => now });
    expect(await update.install("2.1.0")).toBeNull();
    expect(await update.install("2.1.0")).toBeNull();
    expect(calls).toHaveLength(1);
    now = 25 * 60 * 60 * 1000;
    expect(await update.install("2.1.0")).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
