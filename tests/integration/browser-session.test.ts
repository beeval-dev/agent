/**
 * Feature 014, stories 1 and 2, with a real browser and no fake.
 *
 * The launcher starts a real browser server in a child process. Playwright
 * connects to it the way beeval's worker does through the relay. An address on
 * the list opens; an address outside it is refused whether the page navigates
 * to it, is redirected to it, loads a resource from it or opens a socket to it,
 * and each refusal is told to the session. When the session ends nothing of it
 * is left: no process, no folder.
 */
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserLauncher } from "../../src/agent/browsers.js";
import { installedBrowsers } from "../../src/agent/daemon.js";
import { leftovers, SESSIONS } from "../../src/agent/leftovers.js";
import { alive } from "../../src/agent/processes.js";

const installed = existsSync(chromium.executablePath());

describe.skipIf(!installed)("a web session on the agent", () => {
  let site: Server;
  let port = 0;
  const dir = mkdtempSync(join(tmpdir(), "beeval-agent-"));

  beforeAll(async () => {
    site = createServer((request, response) => {
      if (request.url === "/redirect") {
        response.writeHead(302, { location: `http://other.test:${String(port)}/` }).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html" }).end(
        `<h1>shop</h1><img src="http://other.test:${String(port)}/pixel.png">
         <script>
           fetch("http://other.test:${String(port)}/data").catch(() => {});
           try { new WebSocket("ws://socket.test:${String(port)}/"); } catch {}
         </script>`,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    port = (site.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => site.close(resolve));
  });

  it("opens what is on the list, refuses the rest, and leaves nothing behind", async () => {
    const left = leftovers(dir);
    const launcher = browserLauncher({
      dir,
      // `localhost` stands for the customer's application: a name the machine resolves.
      allowlist: ["localhost"],
      images: await installedBrowsers(["chromium"]),
      leftovers: left,
    });
    const refused: string[] = [];
    const launched = await launcher.start("chromium", "", {
      onRefused: (host) => refused.push(host),
    });
    expect(launched.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
    const recorded = await left.read();
    expect(recorded.processes).toHaveLength(1);
    const pid = recorded.processes[0]?.pid ?? 0;
    expect(alive(pid)).toBe(true);
    expect(readdirSync(join(dir, SESSIONS))).toHaveLength(1);

    const browser = await chromium.connect(launched.endpoint);
    try {
      const page = await browser.newPage();
      await page.goto(`http://localhost:${String(port)}/`);
      expect(await page.textContent("h1")).toBe("shop");
      // The resource, the request of the page's script and the socket.
      await expect.poll(() => refused, { timeout: 10_000 }).toContain("socket.test");
      expect(refused).toContain("other.test");

      // A redirect to an address outside the list is refused at the hop.
      const before = refused.length;
      await page.goto(`http://localhost:${String(port)}/redirect`).catch(() => undefined);
      expect(refused.length).toBeGreaterThan(before);
      expect(await page.textContent("body").catch(() => "")).not.toContain("shop");

      // A navigation straight to it.
      const direct = await page
        .goto(`http://other.test:${String(port)}/`)
        .then((response) => response?.status() ?? 0)
        .catch(() => 0);
      expect(direct === 0 || direct === 403).toBe(true);
    } finally {
      await browser.close();
    }

    await launcher.remove(launched.id);
    expect(alive(pid)).toBe(false);
    expect(readdirSync(join(dir, SESSIONS))).toHaveLength(0);
    expect(await left.read()).toEqual({ processes: [], paths: [], simulators: [] });
  }, 120_000);

  it("refuses a browser that is not installed", async () => {
    const launcher = browserLauncher({
      dir,
      allowlist: ["localhost"],
      images: [{ browser: "chromium", playwright: "1" }],
      leftovers: leftovers(dir),
    });
    await expect(launcher.start("webkit", "")).rejects.toThrow(/not installed/);
  });
});
