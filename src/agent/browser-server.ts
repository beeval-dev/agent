/**
 * The browser of one web session, in a process of its own (feature 014).
 *
 * The agent starts this file with its own Node, with the temporary folder of
 * the session as the process's temporary folder, so everything the browser
 * writes (its profile, its cache, a download) is in a place the agent owns and
 * removes. It listens on loopback only, at a random path, so another program on
 * the machine cannot drive this browser by guessing a port.
 *
 * Every connection the browser makes goes to the proxy it is given, loopback
 * included (`<-loopback>`), and WebRTC may use only proxied UDP, which a plain
 * HTTP proxy does not carry: in practice it is off. That proxy is the agent's
 * list of allowed addresses.
 *
 * The browser's own sandbox is asked for. Some systems do not let a program
 * start one (Ubuntu 23.10 and later, unless the person allows it), and the
 * browser then refuses to start at all. Rather than leave such a machine with
 * an agent that runs nothing, the browser is started again without it, and the
 * first line says so, so the agent can tell the person (feature 014, found on a
 * hosted Linux machine on 2026-12-02).
 *
 * It ends when its standard input closes. The agent closes it to end the
 * session, and the system closes it if the agent dies, so a browser never
 * outlives the agent that started it.
 */
import { randomBytes } from "node:crypto";
import { chromium, firefox, webkit, type BrowserServer, type BrowserType } from "playwright";

const types: Readonly<Record<string, BrowserType>> = { chromium, firefox, webkit };
const type = types[process.env["BEEVAL_BROWSER"] ?? "chromium"];
const proxy = process.env["BEEVAL_PROXY"];

async function main(): Promise<void> {
  if (type === undefined || !proxy) {
    throw new Error("BEEVAL_BROWSER and BEEVAL_PROXY are required");
  }
  const wsPath = `/${randomBytes(24).toString("hex")}`;
  const launch = (sandbox: boolean): Promise<BrowserServer> =>
    type.launchServer({
      host: "127.0.0.1",
      port: 0,
      wsPath,
      headless: true,
      proxy: { server: proxy, bypass: "<-loopback>" },
      ...(type === chromium
        ? {
            chromiumSandbox: sandbox,
            args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
          }
        : {}),
    });
  let sandbox = true;
  const server: BrowserServer = await launch(true).catch((error: unknown) => {
    if (type !== chromium || !/sandbox/i.test(String(error))) throw error;
    sandbox = false;
    return launch(false);
  });
  process.stdout.write(`${JSON.stringify({ endpoint: server.wsEndpoint(), sandbox })}\n`);

  let closing = false;
  const close = (): void => {
    if (closing) return;
    closing = true;
    void server
      .close()
      .catch(() => undefined)
      .then(() => process.exit(0));
  };
  process.stdin.on("end", close);
  process.stdin.on("close", close);
  process.stdin.resume();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, close);
}

main().catch((error: unknown) => {
  process.stdout.write(
    `${JSON.stringify({ failed: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
