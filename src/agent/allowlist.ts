/**
 * The agent's list of allowed addresses (features 007 and 014).
 *
 * Every browser the agent starts has one proxy and no other way out, and this
 * is that proxy: it refuses every host outside the list the customer gave when
 * starting the agent.
 *
 * It is the worker's egress proxy (`egress.ts`) with the list in place of the
 * private-address rule: reaching private addresses is the point of an agent, so
 * they are allowed, and names are resolved with the DNS of the network the
 * agent runs in. The list lives on the agent; beeval only reads it in the
 * agent's report and cannot change it.
 */
import { startEgressProxy, type EgressProxy } from "./egress.js";

/**
 * Hosts and `*.suffix` patterns, case-insensitive. `*.corp.example` matches
 * `a.corp.example` and not `corp.example` itself.
 */
export function allowlistMatcher(patterns: readonly string[]): (host: string) => boolean {
  const clean = patterns.map((p) => p.trim().toLowerCase()).filter((p) => p !== "");
  return (host) => {
    const name = host.toLowerCase().replace(/^\[|\]$/g, "");
    return clean.some((pattern) =>
      pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : name === pattern,
    );
  };
}

export function startAllowlistProxy(options: {
  readonly allowlist: readonly string[];
  readonly host: string;
  readonly port: number;
  readonly onRefused: (host: string, from: string) => void;
}): Promise<EgressProxy> {
  return startEgressProxy({
    allowLocal: true,
    allowsHost: allowlistMatcher(options.allowlist),
    host: options.host,
    port: options.port,
    onRefused: (host, _reason, from) => options.onRefused(host, from),
  });
}
