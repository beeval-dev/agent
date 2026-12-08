/**
 * Feature 014, SC-010: nothing a person reads asks for, or mentions, a
 * container engine. The agent needs the runtime and nothing else, and a
 * sentence left over from the earlier kind of agent would send someone to
 * install what is no longer used.
 *
 * What is read here is what a person reads: the command's messages, the
 * package's page, the manual and the interface's texts. Code comments are not.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCAL_DICTIONARIES } from "../src/local-messages.js";
import { DICTIONARIES } from "../src/messages.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string): string => readFileSync(`${ROOT}${path}`, "utf8");
const files = (folder: string): string[] =>
  readdirSync(`${ROOT}${folder}`).map((name) => `${folder}/${name}`);

/** Every sentence of a dictionary, with the functions called on plain arguments. */
function sentences(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") {
    try {
      return sentences((value as (...args: unknown[]) => unknown)("x", "y", "z"));
    } catch {
      return [];
    }
  }
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(sentences);
  return [];
}

const ENGINE = /docker|kubernetes|\bcompose\b|\bpod\b/i;
const CONTAINER = /container|cont[êe]iner/i;

describe("nothing a person reads mentions a container engine", () => {
  it.each(["en", "pt"] as const)("the command's messages, in %s", (language) => {
    const all = sentences([DICTIONARIES[language], LOCAL_DICTIONARIES[language]]);
    expect(all.length).toBeGreaterThan(30);
    expect(all.filter((text) => ENGINE.test(text) || CONTAINER.test(text))).toEqual([]);
  });

  it.each([
    "packages/agent-cli/README.md",
    "packages/agent-cli/README.pt-BR.md",
    ...files("docs/manual/en"),
    ...files("docs/manual/pt-BR"),
  ])("%s", (path) => {
    const lines = read(path)
      .split("\n")
      .filter((line) => ENGINE.test(line) || CONTAINER.test(line));
    expect(lines).toEqual([]);
  });

  it.each(["apps/web/src/i18n/en.ts", "apps/web/src/i18n/pt-BR.ts"])(
    "the interface's texts about agents and devices, in %s",
    (path) => {
      const text = read(path);
      expect(text.split("\n").filter((line) => ENGINE.test(line))).toEqual([]);
      // The section about where browsers and agents run, to its end marker.
      const from = text.indexOf("  browserLocation: {");
      const section = text.slice(from, text.indexOf("// @end:project", from));
      expect(section.length).toBeGreaterThan(2_000);
      expect(section.split("\n").filter((line) => CONTAINER.test(line))).toEqual([]);
    },
  );

  it("the package asks for nothing but the runtime and its one dependency", () => {
    const manifest = JSON.parse(read("packages/agent-cli/package.json")) as {
      dependencies: Record<string, string>;
      keywords: string[];
      description: string;
    };
    expect(Object.keys(manifest.dependencies)).toEqual(["playwright"]);
    expect(`${manifest.description} ${manifest.keywords.join(" ")}`).not.toMatch(ENGINE);
  });
});
