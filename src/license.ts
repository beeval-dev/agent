/**
 * D-14-014. The engine's licence, accepted once per machine before anything of
 * the engine runs, and what the commands that use the engine need of the machine.
 */
import { enabled, type Parsed } from "./args.js";
import type { DeclaredBrowser, ReadyBrowser } from "./agent-browsers.js";
import type { Engine } from "./engine-api.js";
import {
  acceptLicense,
  licenseAccepted,
  localDir,
  writeLicenseText,
  type LoaderIo,
} from "./engine-loader.js";
import type { SignInWindow } from "./site-session.js";
import type { Language } from "./locale.js";
import type { LocalMessages } from "./local-messages.js";
import { EXIT } from "./messages.js";

/** What the commands that use the engine need of the machine. Everything here is replaced in tests. */
export interface LocalIo extends LoaderIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** The folder relative paths are read from and results are written to. */
  readonly cwd: string;
  /** Asks at the terminal. Null when there is no terminal to ask in. */
  readonly ask: ((question: string) => Promise<string>) | null;
  /** The Chromium of this package's Playwright, or null when it is not installed. */
  readonly browser: () => Promise<{
    readonly launcher: unknown;
    readonly version: string;
  } | null>;
  /**
   * Slice F3: makes one of the browsers an agent was given ready on this
   * machine, downloading it into the user's folders where it may. Rejects when
   * it cannot be had or does not start. `signal` ends what is under way.
   */
  readonly prepare: (browser: DeclaredBrowser, signal: AbortSignal) => Promise<ReadyBrowser>;
  /** D-10-028: the window a person signs in at. Without it, the job's own browser opens one. */
  readonly window?: SignInWindow;
  /** True once the person pressed Ctrl+C. */
  readonly interrupted: () => boolean;
  readonly now: () => Date;
  /** Keeps the machine from sleeping while a job runs, until what it answers is called. */
  readonly awake?: () => () => void;
  /** Runs this command again as `version` of the package, and answers its exit code. */
  readonly relaunch?: (version: string) => Promise<number>;
  readonly language: Language;
  readonly m: LocalMessages;
}

/**
 * D-14-014. Null when the licence is accepted and the engine may run; otherwise
 * the exit code to stop with.
 */
export async function ensureLicense(
  parsed: Parsed,
  io: LocalIo,
  engine: Engine,
  force = false,
): Promise<number | null> {
  const dir = localDir(io.env);
  if (!force && (await licenseAccepted(dir, engine.license.version))) return null;
  const file = await writeLicenseText(dir, engine.license.text);
  if (enabled(parsed, io.env, "accept-license", "BEEVAL_ACCEPT_LICENSE")) {
    await acceptLicense(dir, engine.license.version, io.now());
    return null;
  }
  io.out(io.m.license.summary);
  io.out(io.m.license.readAt(file));
  if (io.ask === null) {
    io.err(io.m.license.cannotAsk);
    return EXIT.usage;
  }
  const answer = (await io.ask(io.m.license.ask)).trim().toLowerCase();
  if (!io.m.yes.includes(answer)) {
    io.err(io.m.license.refused);
    return EXIT.usage;
  }
  await acceptLicense(dir, engine.license.version, io.now());
  io.out(io.m.license.accepted);
  return null;
}
