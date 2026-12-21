import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { nextFile, supervise, UPDATE } from "../src/supervisor.js";

describe("the supervisor", () => {
  it("starts the version the agent asks for, again after a crash, and stops when refused", async () => {
    const dir = mkdtempSync(`${tmpdir()}/beeval-supervisor-`);
    const started: (string | null)[] = [];
    const codes = [UPDATE, 3, 12];
    const code = await supervise(dir, {
      start: (version) => {
        started.push(version);
        if (started.length === 1) writeFileSync(nextFile(dir), "1.2.10\n");
        return Promise.resolve(codes.shift() ?? 0);
      },
      sleep: () => Promise.resolve(),
      log: () => undefined,
      stopped: () => false,
    });
    expect(started).toEqual([null, "1.2.10", "1.2.10"]);
    expect(code).toBe(12);
  });
});
