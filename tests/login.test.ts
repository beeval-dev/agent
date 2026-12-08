/**
 * Slice C2. `beeval login` keeps the server and the token for the person.
 */
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { loginFile, readLogin, withLogin } from "../src/login.js";
import { EXIT } from "../src/messages.js";

describe("beeval login and logout", () => {
  const io = (env: Record<string, string>, secret: string | null) => {
    const out: string[] = [];
    const err: string[] = [];
    const run = (...argv: string[]) =>
      main(
        argv,
        {
          env,
          fetch: () => Promise.reject(new Error("no network")),
          out: (line) => out.push(line),
          err: (line) => err.push(line),
          sleep: () => Promise.resolve(),
        },
        {
          cwd: tmpdir(),
          ask: null,
          secret: () => Promise.resolve(secret),
          browser: () => Promise.resolve(null),
          prepare: () => Promise.reject(new Error("no browser")),
          importModule: () => Promise.reject(new Error("no engine")),
          interrupted: () => false,
          now: () => new Date(),
        },
      );
    return { run, out, err };
  };

  it("keeps the server and the token for the user alone, never says the token, and forgets them", async () => {
    const env = { BEEVAL_LANG: "en", BEEVAL_HOME: join(mkdtempSync(join(tmpdir(), "bl-")), "d") };
    const t = io(env, "  secret-token-123\n");
    expect(await t.run("login", "--server", "https://beeval.test/api")).toBe(EXIT.ok);
    expect(await readLogin(env)).toEqual({
      server: "https://beeval.test/api",
      token: "secret-token-123",
    });
    expect([...t.out, ...t.err].join("\n")).not.toContain("secret-token-123");
    if (process.platform !== "win32") {
      // POSIX modes; on Windows the file is in the user's own profile and modes do not apply.
      expect(statSync(loginFile(env)).mode & 0o777).toBe(0o600);
      expect(statSync(env.BEEVAL_HOME).mode & 0o777).toBe(0o700);
    }

    // A variable that is set wins over what was kept.
    expect(await withLogin({ ...env, BEEVAL_TOKEN: "from-env" })).toMatchObject({
      BEEVAL_SERVER: "https://beeval.test/api",
      BEEVAL_TOKEN: "from-env",
    });

    expect(await t.run("logout")).toBe(EXIT.ok);
    expect(existsSync(loginFile(env))).toBe(false);
    expect(await t.run("logout")).toBe(EXIT.ok);
    expect(t.out.at(-1)).toBe("Nothing was kept on this machine.");
  });

  it("refuses a token given on the command line, an empty one, and a server that is not an address", async () => {
    const env = { BEEVAL_LANG: "en", BEEVAL_HOME: mkdtempSync(join(tmpdir(), "bl-")) };
    const given = io(env, "x");
    expect(await given.run("login", "--server", "https://b.test", "secret-token")).toBe(EXIT.usage);
    expect(given.err.join("\n")).not.toContain("secret-token");
    expect(await io(env, "").run("login", "--server", "https://b.test")).toBe(EXIT.usage);
    expect(await io(env, "token").run("login", "--server", "beeval.dev")).toBe(EXIT.usage);
    expect(existsSync(loginFile(env))).toBe(false);
    // A token option is not an option of login.
    expect(await io(env, "x").run("login", "--server", "https://b.test", "--token", "t")).toBe(
      EXIT.usage,
    );
  });
});
