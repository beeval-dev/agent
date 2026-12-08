/**
 * Feature 012, FR-031. Which of its two languages the command speaks.
 *
 * In order: what the person asked for on the command line (`--lang`), then
 * `BEEVAL_LANG`, then the POSIX locale variables, then the language of the
 * system. The last one matters on Windows, which sets none of `LC_ALL`,
 * `LC_MESSAGES` and `LANG`: before this, the command spoke English to every
 * Windows user whatever their system said.
 *
 * Anything that is not Portuguese is English.
 */
export type Language = "en" | "pt";

function fromTag(tag: string | undefined): Language | null {
  const value = (tag ?? "").trim().toLowerCase();
  if (value === "") return null;
  // `C` and `POSIX` are the absence of a choice, not a choice of English.
  if (value === "c" || value === "posix" || value.startsWith("c.")) return null;
  return value.startsWith("pt") ? "pt" : "en";
}

/** The language the system reports, as a BCP 47 tag, or nothing. */
export function systemLocale(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return undefined;
  }
}

export function languageOf(
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  system: string | undefined = systemLocale(),
): Language {
  return (
    fromTag(flag) ??
    fromTag(env["BEEVAL_LANG"]) ??
    fromTag(env["LC_ALL"]) ??
    fromTag(env["LC_MESSAGES"]) ??
    fromTag(env["LANG"]) ??
    fromTag(system) ??
    "en"
  );
}
