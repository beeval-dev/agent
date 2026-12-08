/**
 * Where the browser is allowed to open a connection, per FR-050 and principle V.
 *
 * The API refuses a target whose host is a private name or address
 * (`packages/domain/src/test-case.ts`), and that check is a string check: it
 * never resolves anything. A public name that resolves to 127.0.0.1, a 302 to
 * 169.254.169.254, or a page script fetching `http://10.0.0.5/` all pass it, and
 * the browser runs on a machine that sits next to the database, the API and
 * whatever else the installation's network holds.
 *
 * WHY A PROXY AND NOT `context.route`
 *
 * Playwright's route handler is called for the first request of a redirect
 * chain and never for the hops after it: measured with Playwright 1.63, a 302
 * from an allowed host to 127.0.0.2 was followed by Chromium without the handler
 * seeing the second request, and fulfilling the 302 from `route.fetch` changed
 * nothing. A guard in `route` would therefore be closed to every request except
 * the one that matters most.
 *
 * So every context is given this proxy, with the implicit loopback bypass
 * removed (`<-loopback>`), and Chromium hands it every HTTP request, every
 * redirect hop, every CONNECT for HTTPS and WebSockets, and service worker and
 * page script traffic alike. The proxy resolves the name itself, refuses when any
 * resolved address is not public, and then connects to the address it checked.
 * Connecting to the checked address is what closes the rebinding window a plain
 * "look up, then let Chromium look up again" guard leaves open: there is no
 * second resolution for a TTL 0 answer to change.
 *
 * WHAT THIS DOES NOT CLOSE
 *
 *   - Anything that does not travel over the proxy. WebRTC is told to use only
 *     proxied UDP (see `browser.ts`), which in practice disables it. A Chromium
 *     defect that ignored the proxy setting would bypass all of this.
 *   - A public address that is itself a way in: an open relay on the internet,
 *     or a public IP of the installation's own host that routes back inside.
 *   - The answers are cached per session, so a name that legitimately moves
 *     during a session keeps its first address until the session ends.
 *
 * Egress filtering at the network layer (a firewall, or a network with no
 * route to the private ranges) is the complement, not an alternative: it holds
 * when this process is wrong.
 */
import { lookup } from "node:dns/promises";
import { Agent, createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { BlockList, connect, isIP, type LookupFunction, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { log } from "./log.js";

/** The header a refused request answers with, so the session can tell a refusal from a 403. */
export const EGRESS_REFUSAL_HEADER = "x-beeval-egress";

/**
 * Every range that does not belong to the public internet.
 *
 * IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is covered by the IPv4 entries:
 * `BlockList` checks a mapped address against the IPv4 rules, and the unit
 * suite holds that.
 */
const NOT_PUBLIC = (() => {
  const list = new BlockList();
  for (const [network, prefix] of [
    ["0.0.0.0", 8], // "this network", and 0.0.0.0 reaches the local host
    ["10.0.0.0", 8],
    ["100.64.0.0", 10], // carrier-grade NAT
    ["127.0.0.0", 8],
    ["169.254.0.0", 16], // link-local, and the cloud metadata address
    ["172.16.0.0", 12],
    ["192.0.0.0", 24], // IETF protocol assignments
    ["192.0.2.0", 24], // documentation
    ["192.168.0.0", 16],
    ["198.18.0.0", 15], // benchmarking
    ["198.51.100.0", 24], // documentation
    ["203.0.113.0", 24], // documentation
    ["224.0.0.0", 4], // multicast
    ["240.0.0.0", 4], // reserved, and the broadcast address
  ] as const) {
    list.addSubnet(network, prefix, "ipv4");
  }
  for (const [network, prefix] of [
    ["::", 128], // unspecified
    ["::1", 128], // loopback
    ["::", 96], // IPv4-compatible, deprecated, embeds an IPv4 address
    ["::ffff:0:0:0", 96], // IPv4-translated (SIIT), embeds an IPv4 address
    ["64:ff9b::", 96], // NAT64: embeds an IPv4 address the gateway would reach
    ["64:ff9b:1::", 48], // local-use NAT64
    ["100::", 64], // discard-only
    ["2001::", 32], // Teredo, deprecated, embeds an IPv4 address
    ["2001:db8::", 32], // documentation
    ["2002::", 16], // 6to4, deprecated, embeds an IPv4 address
    ["fc00::", 7], // unique local
    ["fe80::", 10], // link-local
    ["fec0::", 10], // site-local, deprecated
    ["ff00::", 8], // multicast
  ] as const) {
    list.addSubnet(network, prefix, "ipv6");
  }
  return list;
})();

/** Whether an address is outside the public internet. Anything unparseable counts as outside. */
export function isNonPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 0) return true;
  return NOT_PUBLIC.check(bare, family === 4 ? "ipv4" : "ipv6");
}

/**
 * Whether the installation lets a session reach private addresses, per FR-051.
 *
 * The same variable and the same reading as `apps/api/src/routes/dependencies.ts`,
 * so the two processes agree on what "local target allowed" means. They read it
 * separately because they are separate processes; deploy has to give it to both.
 */
export function localTargetsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["BEEVAL_ALLOW_LOCAL_TARGET"];
  return value === "true" || value === "1";
}

/** Resolves a name to every address it has. Injectable so a test can lie about DNS. */
export type Resolver = (host: string) => Promise<readonly string[]>;

export const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

export type Vetted =
  | {
      readonly allowed: true;
      /** The first address the name has. */
      readonly address: string;
      /** Every address the name has, all of them checked, in the order they came. */
      readonly addresses: readonly string[];
    }
  | {
      readonly allowed: false;
      readonly reason: string;
      /** The name resolved, and to an address that is not public. */
      readonly notPublic?: true;
    };

export interface VettingOptions {
  readonly allowLocal: boolean;
  readonly resolve?: Resolver;
  /** Which addresses are refused. Absent means every non-public one. */
  readonly refuses?: (address: string) => boolean;
  /**
   * Feature 007: the hosts an agent's browsers may open, set by the customer on
   * the router (FR-024). Checked before the name is resolved. Absent means any.
   */
  readonly allowsHost?: (host: string) => boolean;
}

/**
 * Decides whether a host may be connected to, and to which address.
 *
 * One per session. The answers are cached so a page with a hundred subresources
 * on one host costs one lookup, and so a name cannot answer differently the
 * second time it is asked within the session.
 */
export function createVetting(options: VettingOptions): (host: string) => Promise<Vetted> {
  const resolve = options.resolve ?? systemResolver;
  const refuses = options.refuses ?? isNonPublicAddress;
  const cache = new Map<string, Promise<Vetted>>();

  async function vet(host: string): Promise<Vetted> {
    const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
    if (bare === "") return { allowed: false, reason: "empty host" };
    if (options.allowsHost !== undefined && !options.allowsHost(bare)) {
      return { allowed: false, reason: `${bare} is not in the agent's allowlist` };
    }
    let addresses: readonly string[];
    if (isIP(bare) !== 0) {
      addresses = [bare];
    } else {
      try {
        addresses = await resolve(bare);
      } catch (error) {
        return { allowed: false, reason: `${bare} does not resolve: ${String(error)}` };
      }
    }
    const first = addresses[0];
    if (first === undefined) return { allowed: false, reason: `${bare} has no address` };
    // Any, not all: connecting to the first address while another one is
    // private would leave the choice of address to whoever runs the DNS.
    const refused = options.allowLocal ? undefined : addresses.find((address) => refuses(address));
    if (refused !== undefined) {
      return {
        allowed: false,
        reason: `${bare} resolves to ${refused}, which is not public`,
        notPublic: true,
      };
    }
    return { allowed: true, address: first, addresses };
  }

  return (host) => {
    const key = host.toLowerCase();
    let answer = cache.get(key);
    if (answer === undefined) {
      answer = vet(key);
      cache.set(key, answer);
    }
    return answer;
  };
}

/**
 * A `lookup` for `node:net`, `node:http` and `node:https` that answers with
 * addresses already vetted and never asks the DNS again. The name stays the
 * request's host, so TLS still checks the certificate against it. With every
 * vetted address given, Node tries the next one when the first does not answer,
 * as it would after a lookup of its own.
 */
export function pinnedLookup(addresses: readonly string[]): LookupFunction {
  const entries = addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
  return ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    const first = entries[0];
    if (options.all === true) callback(null, entries);
    else if (first === undefined) callback(new Error("no vetted address"));
    else callback(null, first.address, first.family);
  }) as unknown as LookupFunction;
}

export interface EgressProxy {
  /** `http://127.0.0.1:<port>`, for the browser context's `proxy.server`. */
  readonly url: string;
  /** What was refused, for the record and for the tests. */
  readonly refused: readonly { readonly host: string; readonly reason: string }[];
  close(): Promise<void>;
}

/**
 * Connects to the first of the checked addresses that answers.
 *
 * A name often has two addresses, one of each family, and the application
 * listens on one: `localhost` is `::1` and `127.0.0.1`, and a development
 * server usually binds only one of them. A browser tries the next address when
 * the first refuses, and so must the proxy that connects in its place, or a
 * person's own application on their own machine does not open. Every address
 * tried was checked, so trying another one never widens what is allowed.
 */
export function dial(addresses: readonly string[], port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const attempt = (index: number): void => {
      const address = addresses[index];
      if (address === undefined) return reject(new Error("no address answered"));
      const socket = connect(port, address);
      socket.once("connect", () => {
        socket.removeAllListeners("error");
        resolve(socket);
      });
      socket.once("error", () => {
        socket.destroy();
        attempt(index + 1);
      });
    };
    attempt(0);
  });
}

/** Headers that describe the hop to the proxy and must not travel further. */
const HOP_HEADERS = new Set([
  "proxy-connection",
  "proxy-authorization",
  "connection",
  "keep-alive",
]);

function splitHostPort(authority: string, fallbackPort: number): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  return {
    host: match?.[1] ?? "",
    port: match?.[2] === undefined ? fallbackPort : Number(match[2]),
  };
}

/**
 * Starts the proxy one session's browser context goes through.
 *
 * Bound to 127.0.0.1 on a port the system picks, and closed with the context.
 */
export async function startEgressProxy(
  options: VettingOptions & {
    /** Where to listen. The router listens on its internal network; the worker on loopback. */
    readonly host?: string;
    readonly port?: number;
    /** Where a refusal is logged. The worker gives its own log, which carries the correlation. */
    readonly warn?: (event: string, fields: Readonly<Record<string, unknown>>) => void;
    /** Feature 007: told of each refusal with the address that asked. */
    readonly onRefused?: (host: string, reason: string, from: string) => void;
  },
): Promise<EgressProxy> {
  const vet = createVetting(options);
  const refused: { host: string; reason: string }[] = [];
  const sockets = new Set<Socket | Duplex>();

  function refuse(host: string, reason: string, from = ""): void {
    refused.push({ host, reason });
    (options.warn ?? log.warn)("egress_refused", { host, reason });
    options.onRefused?.(host, reason, from.replace(/^::ffff:/, ""));
  }

  const server = createServer((incoming: IncomingMessage, outgoing) => {
    let target: URL;
    try {
      target = new URL(incoming.url ?? "");
    } catch {
      outgoing.writeHead(400).end();
      return;
    }
    if (target.protocol !== "http:") {
      refuse(target.host, `scheme ${target.protocol} does not go through this proxy`);
      outgoing.writeHead(400, { [EGRESS_REFUSAL_HEADER]: "refused" }).end();
      return;
    }

    void vet(target.hostname).then((decision) => {
      if (!decision.allowed) {
        refuse(target.hostname, decision.reason, incoming.socket.remoteAddress);
        outgoing
          .writeHead(403, { "content-type": "text/plain", [EGRESS_REFUSAL_HEADER]: "refused" })
          .end("Refused by the beeval egress guard: the address is not public.\n");
        return;
      }
      const headers = Object.fromEntries(
        Object.entries(incoming.headers).filter(([name]) => !HOP_HEADERS.has(name)),
      );
      const unreachable = (): void => {
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end();
      };
      const port = target.port === "" ? 80 : Number(target.port);
      // A checked address, never the name: a second resolution is what DNS
      // rebinding needs.
      void dial(decision.addresses, port).then((socket) => {
        // The request travels on the socket that already answered. An agent of
        // one use is how Node is told to take a socket it did not open.
        const once = new Agent({ keepAlive: false });
        once.createConnection = () => socket;
        const upstream = httpRequest(
          {
            agent: once,
            host: socket.remoteAddress ?? decision.address,
            port,
            method: incoming.method,
            path: `${target.pathname}${target.search}`,
            headers,
            setHost: false,
          },
          (answer) => {
            outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(outgoing);
          },
        );
        upstream.on("error", unreachable);
        incoming.pipe(upstream);
      }, unreachable);
    });
  });

  // HTTPS, WSS and, through an HTTP proxy, plain WebSockets as well.
  server.on("connect", (incoming: IncomingMessage, client: Duplex, head: Buffer) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    const { host, port } = splitHostPort(incoming.url ?? "", 443);
    void vet(host).then((decision) => {
      if (!decision.allowed) {
        refuse(host, decision.reason, incoming.socket.remoteAddress);
        client.end(`HTTP/1.1 403 Forbidden\r\n${EGRESS_REFUSAL_HEADER}: refused\r\n\r\n`);
        return;
      }
      void dial(decision.addresses, port).then(
        (upstream) => {
          sockets.add(upstream);
          upstream.on("close", () => sockets.delete(upstream));
          upstream.on("error", () => client.destroy());
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        },
        () => client.destroy(),
      );
    });
  });

  // An upgrade sent as an absolute-form request rather than a CONNECT. Chromium
  // tunnels WebSockets, so this is refused rather than half-implemented.
  server.on("upgrade", (incoming: IncomingMessage, client: Duplex) => {
    refuse(incoming.url ?? "", "upgrade requests are only accepted through CONNECT");
    client.destroy();
  });

  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve),
  );
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    refused,
    close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
