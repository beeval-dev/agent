/**
 * Feature 007, FR-024. The router refuses any host outside the customer's list,
 * whoever asks, and says which container asked.
 */
import { createServer } from "node:http";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowlistMatcher, startAllowlistProxy } from "../src/agent/allowlist.js";
import type { EgressProxy } from "../src/agent/egress.js";

describe("the allowlist", () => {
  const allows = allowlistMatcher(["shop.internal", "*.corp.example", " Intranet "]);

  it("matches exact hosts and suffix patterns, ignoring case", () => {
    expect(allows("shop.internal")).toBe(true);
    expect(allows("SHOP.INTERNAL")).toBe(true);
    expect(allows("a.corp.example")).toBe(true);
    expect(allows("intranet")).toBe(true);
  });

  it("refuses everything else, including the bare suffix and look-alikes", () => {
    expect(allows("corp.example")).toBe(false);
    expect(allows("shop.internal.evil.com")).toBe(false);
    expect(allows("evilcorp.example")).toBe(false);
    expect(allows("example.com")).toBe(false);
  });

  it("refuses everything when the list is empty", () => {
    expect(allowlistMatcher([])("shop.internal")).toBe(false);
  });
});

describe("the router's proxy", () => {
  let proxy: EgressProxy;
  let target: ReturnType<typeof createServer>;
  let targetPort = 0;
  const refusals: { host: string; from: string }[] = [];

  beforeAll(async () => {
    target = createServer((_req, res) => res.end("inside"));
    // Every interface: `localhost` may resolve to ::1 first.
    await new Promise<void>((resolve) => target.listen(0, resolve));
    const address = target.address();
    targetPort = typeof address === "object" && address ? address.port : 0;
    proxy = await startAllowlistProxy({
      allowlist: ["localhost"],
      host: "127.0.0.1",
      port: 0,
      onRefused: (host, from) => refusals.push({ host, from }),
    });
  });

  afterAll(async () => {
    await proxy.close();
    await new Promise((resolve) => target.close(resolve));
  });

  function connectThrough(host: string): Promise<string> {
    const { port, hostname } = new URL(proxy.url);
    return new Promise((resolve) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nhost: ${host}\r\n\r\n`);
      });
      socket.once("data", (data) => {
        resolve(data.toString().split("\r\n")[0] ?? "");
        socket.destroy();
      });
    });
  }

  it("lets a listed host through, private address and all", async () => {
    expect(await connectThrough("localhost")).toBe("HTTP/1.1 200 Connection Established");
  });

  it("refuses a host outside the list, and names the address that asked", async () => {
    expect(await connectThrough("127.0.0.1")).toBe("HTTP/1.1 403 Forbidden");
    expect(refusals).toEqual([{ host: "127.0.0.1", from: "127.0.0.1" }]);
  });
});
