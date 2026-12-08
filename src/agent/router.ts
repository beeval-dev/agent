/**
 * The agent's connection to beeval, and the sessions it serves (features 007
 * and 014; agent protocol version 2).
 *
 * Every connection is outbound: the control socket, and one socket per session
 * that carries the browser's protocol. Node's own
 * `WebSocket` and `fetch` go through `HTTPS_PROXY` when the agent runs with
 * `NODE_USE_ENV_PROXY=1`, and trust a TLS-inspecting proxy's authority given in
 * `NODE_EXTRA_CA_CERTS`.
 *
 * The agent's credential and each session's token stay in this process: they
 * are sent as headers to beeval and never to a browser.
 */
import { platform } from "node:os";
import { log } from "./log.js";

/** One browser of one session, as the router sees it. */
export interface Launched {
  readonly id: string;
  /** `ws://127.0.0.1:<port>/<random path>` of the session's Playwright server. */
  readonly endpoint: string;
  readonly image: string;
  readonly warm: boolean;
}

export interface SessionHooks {
  /** An address outside the customer's list was asked for and refused. */
  readonly onRefused?: (host: string) => void;
}

/** How browsers are started and removed. */
export interface Launcher {
  readonly name: string;
  /** The browsers this agent may start, with their Playwright version. */
  readonly images: readonly { readonly browser: string; readonly playwright: string }[];
  start(browser: string, playwright: string, hooks?: SessionHooks): Promise<Launched>;
  remove(id: string): Promise<void>;
  /** Everything this launcher started and has not removed. */
  removeAll(): Promise<void>;
  /** What this launcher found the machine cannot give a browser, with a closed reason. */
  unavailable?(): readonly { readonly what: string; readonly reason: string }[];
}

export interface RouterConfig {
  /** `https://beeval.example.com/api`, the API seen from the agent. */
  readonly server: string;
  readonly credential: string;
  readonly version: string;
  readonly allowlist: readonly string[];
  /** Web sessions at once. */
  readonly capacity: number;
  /** Called when the agent must stop: revoked, refused or to be replaced. */
  readonly onStop?: (reason: string) => void;
  /** Called when beeval names a newer version and no session is open. */
  readonly onNewer?: (version: string) => void;
}

const wsUrl = (base: string, path: string): string =>
  `${base.replace(/^http/, "ws").replace(/\/$/, "")}${path}`;

/** The system as beeval names it. */
export function systemName(name: string = platform()): string {
  return name === "win32" ? "windows" : name === "darwin" ? "macos" : "linux";
}

/**
 * Forwards every message between beeval's socket for a session and the
 * session's Playwright server, unchanged, until either end closes.
 */
export function relay(upstream: WebSocket, browser: WebSocket): Promise<void> {
  upstream.binaryType = "arraybuffer";
  browser.binaryType = "arraybuffer";
  const pending: (string | ArrayBuffer)[] = [];
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      upstream.close();
      browser.close();
      resolve();
    };
    upstream.onmessage = (event: { data: string | ArrayBuffer }) => {
      if (browser.readyState === WebSocket.OPEN) browser.send(event.data);
      else pending.push(event.data);
    };
    browser.onopen = () => {
      for (const data of pending.splice(0)) browser.send(data);
    };
    browser.onmessage = (event: { data: string | ArrayBuffer }) => upstream.send(event.data);
    upstream.onclose = finish;
    browser.onclose = finish;
    upstream.onerror = finish;
    browser.onerror = finish;
  });
}

interface Running {
  launched: Launched | null;
  closed: boolean;
}

function newer(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/** Connects to beeval and serves sessions until stopped. */
export async function startRouter(config: RouterConfig, launcher: Launcher) {
  // Nothing a previous run of this agent started may survive it.
  await launcher.removeAll();
  const sessions = new Map<string, Running>();
  const authorization = { authorization: `Bearer ${config.credential}` };
  let control: WebSocket | null = null;
  let stopped = false;
  let newest: string | null = null;

  const send = (message: Record<string, unknown>): void => {
    if (control?.readyState === WebSocket.OPEN) control.send(JSON.stringify(message));
  };
  // A session being taken down no longer holds a place: beeval gives the place
  // to the next session as soon as the first one's socket closes, while this
  // side is still closing the browser.
  const count = (): number => [...sessions.values()].filter((session) => !session.closed).length;
  const report = (degraded: string | null = null): void => {
    send({
      type: "report",
      version: config.version,
      os: systemName(),
      launcher: launcher.name,
      allowlist: config.allowlist,
      capacity: config.capacity,
      appCapacity: 0,
      warmPool: 0,
      inUse: sessions.size,
      images: launcher.images,
      devices: [],
      unavailable: launcher.unavailable?.() ?? [],
      degraded,
    });
  };

  const ended = (id: string): void => {
    sessions.delete(id);
    send({ type: "closed", session: id });
    report();
    log.info("router_sessions", { inUse: sessions.size });
    if (sessions.size === 0 && newest !== null && newer(newest, config.version)) {
      config.onNewer?.(newest);
    }
  };

  const upstreamOf = (id: string, token: string): WebSocket =>
    new WebSocket(wsUrl(config.server, `/agent/sessions/${id}/browser`), {
      headers: { authorization: `Bearer ${token}` },
    } as unknown as string[]);

  async function openBrowser(id: string, message: Record<string, unknown>): Promise<void> {
    const entry: Running = { launched: null, closed: false };
    sessions.set(id, entry);
    if (count() > config.capacity) {
      sessions.delete(id);
      send({ type: "failed", session: id, reason: "the agent holds no more sessions" });
      return;
    }
    const started = Date.now();
    let launched: Launched;
    try {
      launched = await launcher.start(String(message["browser"]), String(message["playwright"]), {
        onRefused: (host) => send({ type: "refused", session: id, host }),
      });
    } catch (error) {
      sessions.delete(id);
      const reason = error instanceof Error ? error.message : String(error);
      send({ type: "failed", session: id, reason });
      report();
      return;
    }
    entry.launched = launched;
    if (entry.closed) {
      await launcher.remove(launched.id).catch(() => undefined);
      sessions.delete(id);
      return;
    }
    send({
      type: "opened",
      session: id,
      image: launched.image,
      readyMs: Date.now() - started,
      warm: launched.warm,
    });
    await relay(upstreamOf(id, String(message["token"])), new WebSocket(launched.endpoint));
    entry.closed = true;
    // However the session ended, its browser and its folder go.
    await launcher.remove(launched.id).catch(() => undefined);
    ended(id);
  }

  async function stop(reason: string): Promise<void> {
    stopped = true;
    control?.close();
    await launcher.removeAll().catch(() => undefined);
    config.onStop?.(reason);
  }

  function connect(): void {
    if (stopped) return;
    const socket = new WebSocket(wsUrl(config.server, "/agent/connect"), {
      headers: authorization,
    } as unknown as string[]);
    control = socket;
    socket.onopen = () => {
      // `beeval status` and `beeval start --wait` read these lines.
      log.info("router_connected", {});
      report();
    };
    socket.onmessage = (event: { data: unknown }) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = String(message["session"]);
      switch (message["type"]) {
        case "accepted":
          newest = typeof message["newest"] === "string" ? message["newest"] : null;
          if (sessions.size === 0 && newest !== null && newer(newest, config.version)) {
            config.onNewer?.(newest);
          }
          return;
        case "open":
          // An app session is never served here (D-09-047); beeval is told at once.
          if (message["kind"] === "device") {
            send({ type: "failed", session: id, reason: "this agent runs no device" });
          } else void openBrowser(id, message);
          return;
        case "close": {
          const entry = sessions.get(id);
          if (entry !== undefined) {
            entry.closed = true;
            if (entry.launched !== null)
              void launcher.remove(entry.launched.id).catch(() => undefined);
          }
          return;
        }
        case "revoked":
          void stop("revoked");
          return;
        case "refused":
          void stop(`refused: ${String(message["reason"])}`);
          return;
        default:
          return;
      }
    };
    // A lost connection is retried; beeval ends sessions it cannot reach after
    // its grace period.
    socket.onclose = () => {
      log.warn("router_disconnected", {});
      if (!stopped) setTimeout(connect, 5_000);
    };
    socket.onerror = () => undefined;
  }

  connect();
  return {
    stop: () => stop("stopped"),
    sessions: () => sessions.size,
  };
}
