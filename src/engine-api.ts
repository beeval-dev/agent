/**
 * Feature 012. What the command line knows of the engine.
 *
 * The engine is not part of this package (D-14-015): it arrives as one file
 * from the beeval server and is loaded at run time. These are the shapes of
 * what it offers, written out here because there is no module to import them
 * from. The engine's own tests hold the other end.
 */

export interface StepOutcome {
  readonly order: number;
  readonly text: string;
  readonly state: "passed" | "failed" | "pending" | "not_reached";
  readonly durationMs: number;
  readonly failure?: string;
}

export type NotFinished =
  | "unauthorized"
  | "rate_limited"
  | "unreachable"
  | "refused"
  | "interrupted"
  | "time_limit"
  | "browser_failed"
  | "trial_stranded"
  | "blocked";

export interface CaseOutcome {
  readonly state: "passed" | "failed" | "not_finished";
  readonly reason?: NotFinished;
  readonly detail?: string;
  readonly steps: readonly StepOutcome[];
  /** The verified steps of an exploration that passed. Opaque to the command. */
  readonly script: unknown;
  readonly environment: unknown;
  /** Executor mode: how the session ended, and the test when it ran to its end. */
  readonly ended?: { readonly state: string; readonly stopReason: string };
  readonly test?: unknown;
}

export interface LocalCase {
  readonly title: string;
  readonly targetUrl: string;
  readonly loginUrl?: string;
  readonly scope: readonly string[];
  readonly locale: string;
  readonly steps: readonly {
    readonly order: number;
    readonly text: string;
    /** Executor mode (slice A1): the reading of an API step. Opaque to the command. */
    readonly apiRequest?: unknown;
  }[];
  readonly values: Readonly<Record<string, string>>;
  readonly credential: { readonly identifier: string; readonly secret: string } | null;
  /** Executor mode (slice A1): the API credentials the case's API steps name. */
  readonly apiCredentials?: readonly ApiCredential[];
  readonly ignoreHttpsErrors: boolean;
  readonly caseId?: string;
  readonly version?: number;
  readonly routes?: readonly string[];
  readonly rateLimitPerMinute?: number;
  readonly timeLimitSeconds?: number;
  /** Executor mode: what the server asked to be read of each settled screen. */
  readonly checks?: {
    readonly accessibility: "A" | "AA" | "AAA" | null;
    readonly usability: boolean;
    /** The open findings of each screen, by screen key, for the gone rule. */
    readonly known?: Readonly<Record<string, readonly string[]>>;
  };
}

/** Executor mode (slice A1): an API credential as the claim hands it over, secret included. */
export interface ApiCredential {
  readonly name: string;
  readonly kind: "key_header" | "bearer" | "basic" | "oauth2_client";
  readonly settings: Readonly<Record<string, unknown>>;
  readonly secret: string;
}

/** Executor mode: the picture of a settled step. */
export interface Shot {
  readonly address: string;
  readonly screenKey: string;
  readonly width: number;
  readonly height: number;
  readonly jpeg: string;
}

/** Executor mode: what the engine read of a screen. Opaque to the command, sent as it is. */
export interface Readings {
  readonly accessibility?: unknown;
  readonly usability?: unknown;
}

/** Executor mode: what a run records, handed over as it records it. */
export interface Report {
  event(event: {
    readonly occurredAt: string;
    readonly type: string;
    readonly route: string;
    readonly detail: Readonly<Record<string, string | number | boolean>>;
  }): void;
  mapping(mapping: Readonly<Record<string, unknown>>): void;
  screenshot(shot: Shot & Readings & { readonly stepOrder: number }): Promise<void>;
  /** The outcome of one step of a replay. */
  step?(
    step: Readings & {
      readonly order: number;
      readonly state: string;
      readonly durationMs: number;
      readonly failure: string | null;
      readonly failureKind: string | null;
      readonly screenshot?: Shot;
      readonly tree?: string;
    },
  ): Promise<void>;
  /** Slice A1: one request an API step sent, already redacted. Opaque to the command. */
  exchange?(record: Readonly<Record<string, unknown>>): Promise<void>;
}

export interface Machine {
  readonly launcher: unknown;
  readonly playwrightVersion: string;
  readonly headed: boolean;
  readonly resultsDir: string;
  readonly interrupted: () => boolean;
}

export interface Seen {
  readonly caseTitle: string;
  readonly step: number;
  readonly address: string;
  readonly screenshot: string | null;
}

export interface AccessibilityFinding {
  readonly kind: "accessibility";
  readonly rule: string;
  readonly level: string | null;
  readonly criteria: readonly string[];
  readonly criteriaUrl: string | null;
  readonly severity: "critical" | "serious" | "moderate" | "minor";
  readonly needsReview: boolean;
  readonly element: {
    readonly role: string | null;
    readonly name: string | null;
    readonly target: string;
  };
  readonly evidence: string;
  readonly help: { readonly en: string; readonly pt: string };
  readonly seen: readonly Seen[];
}

export interface UsabilityFinding {
  readonly scope: "screen" | "flow";
  readonly kind: string;
  readonly heuristic: number;
  readonly severity: number;
  readonly confidence: number;
  readonly needsLook: boolean;
  readonly element: { readonly role: string; readonly name: string };
  readonly evidence: string;
  readonly why: string;
  readonly fix: string;
  readonly seen: readonly Seen[];
}

/** Explanatory text on a screen, read by plain code. It counts. */
export interface TextFinding {
  readonly kind: "text";
  readonly rule: string;
  readonly severity: number;
  readonly heuristic: number;
  readonly needsLook: false;
  readonly element: {
    readonly role: string | null;
    readonly name: string | null;
    readonly target: string;
  };
  readonly evidence: string;
  readonly seen: readonly Seen[];
}

/** A control the case names that was not found on the screen. A person checks it. */
export interface ReachFinding {
  readonly kind: "reach";
  readonly rule: string;
  readonly heuristic: number;
  readonly needsLook: true;
  readonly step: { readonly order: number; readonly text: string };
  readonly seen: readonly Seen[];
}

export interface AnalysisResult {
  /** Absent in an engine that does not read text. */
  readonly text?: {
    readonly screens: number;
    readonly findings: readonly TextFinding[];
  } | null;
  readonly reach?: { readonly findings: readonly ReachFinding[] };
  readonly accessibility: {
    readonly screens: number;
    readonly notChecked: number;
    readonly findings: readonly AccessibilityFinding[];
  } | null;
  readonly usability: {
    readonly screens: number;
    readonly paths: number;
    readonly findings: readonly UsabilityFinding[];
  } | null;
}

/** Opaque to the command: it is made by the engine and handed back to it. */
export interface Analysis {
  result(): AnalysisResult;
}

export interface Decisions {
  steps(description: string): Promise<{
    readonly steps: readonly { readonly order: number; readonly text: string }[];
    readonly ambiguous: boolean;
  }>;
}

export interface Engine {
  readonly version: string;
  readonly accessibilityEngine: string;
  /** The licence the engine is used under, with a version that changes when its text does. */
  readonly license: { readonly version: string; readonly text: string };
  remoteDecisions(server: {
    readonly url: string;
    readonly token: string;
    readonly fetch: typeof fetch;
  }): Decisions;
  createAnalysis(options: {
    readonly accessibility: "A" | "AA" | "AAA" | null;
    readonly usability: boolean;
    readonly text: boolean;
    readonly screensDir: string;
    readonly locale: string;
    readonly secrets: readonly string[];
  }): Analysis;
  explore(request: {
    readonly testCase: LocalCase;
    readonly machine: Machine;
    readonly decisions: Decisions;
    readonly analysis: Analysis | null;
    readonly onStep?: (step: StepOutcome) => void;
    readonly report?: Report;
    /** Slice F2: the job's session, sent with each plan so the server reads the team's ratings. */
    readonly sessionId?: string;
  }): Promise<CaseOutcome>;
  replay(request: {
    readonly testCase: LocalCase;
    readonly script: unknown;
    readonly machine: Machine;
    readonly decisions: Decisions | null;
    readonly analysis: Analysis | null;
    readonly onStep?: (step: StepOutcome) => void;
    readonly report?: Report;
    /** The test identifier attribute the version froze. An older engine ignores it. */
    readonly testIdAttribute?: string;
  }): Promise<CaseOutcome>;
  /** Slice X2: a repair the server asked for. Absent in an engine before it. */
  repair?(request: {
    readonly testCase: LocalCase;
    readonly script: unknown;
    readonly version: number;
    readonly environment: unknown;
    readonly request: string;
    readonly runs: unknown;
    readonly machine: Machine;
    readonly decisions: Decisions;
    /** Slice F1: the repair's id, sent with each plan so the server reads the team's ratings. */
    readonly repairId?: string;
  }): Promise<RepairOutcome>;
}

/** What a repair found, sent to the server as it is. Opaque to the command but for its state. */
export interface RepairOutcome {
  readonly state: "proposed" | "no_change" | "failed";
  readonly step: number | null;
  readonly cause: string;
  readonly evidence: unknown;
  readonly proof: unknown;
  readonly proposal: unknown;
}

/** Thrown by the engine's decisions when the server ends a run. */
export interface ServerStopLike {
  readonly name: "ServerStop";
  readonly kind: "unauthorized" | "rate_limited" | "unreachable" | "refused";
  readonly code: string | null;
}

export function isServerStop(error: unknown): error is ServerStopLike {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "ServerStop" &&
    typeof (error as { kind?: unknown }).kind === "string"
  );
}
