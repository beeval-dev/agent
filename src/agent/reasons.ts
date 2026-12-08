/**
 * Why the agent cannot run something its system could run (feature 014,
 * FR-028). The same list is in `@beeval/domain` for the server; it is repeated
 * here because this package is installed on its own and carries no other.
 * `packages/domain/tests/enum-alignment.test.ts` holds the two equal.
 */
export const UNAVAILABLE_REASONS = [
  "no_tools",
  "no_image",
  "no_virtualization",
  "no_java",
  "no_memory",
  "no_runtime",
  "install_failed",
  "no_sandbox",
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];
