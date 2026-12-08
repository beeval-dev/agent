/**
 * What the command says, in both of its languages, and the manual that
 * documents it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { languageOf } from "../src/locale.js";
import { LOCAL_DICTIONARIES } from "../src/local-messages.js";
import { DICTIONARIES, EXIT } from "../src/messages.js";

describe("the language of the command", () => {
  it("follows the option, then the variable, then the POSIX variables, then the system", () => {
    expect(languageOf("pt", { BEEVAL_LANG: "en" }, "en-US")).toBe("pt");
    expect(languageOf(undefined, { BEEVAL_LANG: "pt-BR", LANG: "en_US.UTF-8" }, "en-US")).toBe(
      "pt",
    );
    expect(languageOf(undefined, { LC_ALL: "pt_BR.UTF-8", LANG: "en_US.UTF-8" }, "en-US")).toBe(
      "pt",
    );
    expect(languageOf(undefined, { LANG: "en_US.UTF-8" }, "pt-BR")).toBe("en");
    // Windows sets none of the variables: the system's language decides.
    expect(languageOf(undefined, {}, "pt-BR")).toBe("pt");
    expect(languageOf(undefined, { LANG: "C.UTF-8" }, "pt-BR")).toBe("pt");
    expect(languageOf(undefined, {}, "de-DE")).toBe("en");
    // A system that reports no language at all.
    expect(languageOf(undefined, {}, "")).toBe("en");
  });
});

/** Every leaf of a dictionary by path; a function is called with sample arguments. */
function leaves(value: unknown, path = ""): Map<string, string> {
  const found = new Map<string, string>();
  if (typeof value === "function") {
    // A sentence with variables is tried with numbers, then words, then lists:
    // whichever its arguments are, one of them makes it speak.
    const fn = value as (...args: unknown[]) => unknown;
    const shapes: unknown[] = [2, "word", ["one", "two"], true];
    let said = String(value);
    for (const shape of shapes) {
      try {
        said = String(fn(...Array.from({ length: fn.length }, () => shape)));
        break;
      } catch {
        // The next shape.
      }
    }
    found.set(path, said);
  } else if (Array.isArray(value)) {
    found.set(path, value.join("|"));
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      for (const [p, v] of leaves(child, path === "" ? key : `${path}.${key}`)) found.set(p, v);
    }
  } else {
    found.set(path, String(value));
  }
  return found;
}

/** Sentences that are rightly the same in both languages. */
const SAME = /^(stepLine|stepWhy|status\.version)$/;

describe.each([
  ["the agent", LOCAL_DICTIONARIES],
  ["the agent and pipeline commands", DICTIONARIES],
])("what %s says", (_name, dictionaries) => {
  const english = leaves(dictionaries.en);
  const portuguese = leaves(dictionaries.pt);

  it("exists in both languages, key for key", () => {
    expect([...portuguese.keys()].sort()).toEqual([...english.keys()].sort());
  });

  it("was translated: no sentence is the same in both", () => {
    const untranslated = [...english]
      .filter(([path, said]) => !SAME.test(path) && /[A-Za-z]{4}/.test(said))
      .filter(([path, said]) => portuguese.get(path) === said)
      .map(([path]) => path);
    expect(untranslated).toEqual([]);
  });

  it("uses no em dash, which the project's writing rules forbid", () => {
    for (const [path, said] of [...english, ...portuguese]) expect(said, path).not.toContain("—");
  });
});

describe("the user documentation of the agent", () => {
  // FR-033, SC-010: what the help offers is documented for the person who uses
  // it, in both languages, in the pages the user manual is built from.
  const manual = (language: string, file: string): string =>
    readFileSync(
      fileURLToPath(new URL(`../../../docs/manual/${language}/${file}`, import.meta.url)),
      "utf8",
    );
  const pages = {
    en: manual("en", "command-line.md"),
    pt: manual("pt-BR", "linha-de-comando.md"),
  };

  it.each(["en", "pt"] as const)(
    "covers every command, option and variable of the %s help",
    (language) => {
      const help = LOCAL_DICTIONARIES[language].usage;
      const named = [
        ...new Set([
          ...(help.match(/--[a-z][a-z-]+/g) ?? []),
          ...(help.match(/\bBEEVAL_[A-Z_]+\b/g) ?? []),
          ...(help.match(/beeval (?:executor|accept-license|login|logout)/g) ?? []),
        ]),
      ].map((name) => name.replace(/_$/, ""));
      expect(named.length).toBeGreaterThan(8);
      expect(named.filter((name) => !pages[language].includes(name))).toEqual([]);
    },
  );

  it("documents every exit code the command returns, in both languages", () => {
    for (const code of [
      EXIT.ok,
      EXIT.usage,
      EXIT.unreachable,
      EXIT.testsFailed,
      EXIT.testsNotRun,
      EXIT.auth,
    ]) {
      for (const page of Object.values(pages))
        expect(page.split("\n").some((line) => line.startsWith(`| ${String(code)} `))).toBe(true);
    }
  });

  it("says nothing of how the engine works or which model answers", () => {
    // FR-034. The manual teaches the use of the tool and keeps its trade secrets.
    for (const page of Object.values(pages)) {
      for (const word of [
        "prompt",
        "openrouter",
        "anthropic",
        "claude",
        "accessibility tree",
        "árvore de acessibilidade",
        "axe-core",
      ]) {
        expect(page.toLowerCase().includes(word), word).toBe(false);
      }
    }
  });
});
