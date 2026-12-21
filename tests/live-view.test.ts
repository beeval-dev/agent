import { describe, expect, it } from "vitest";
import { watched } from "../src/live-view.js";

describe("the live view", () => {
  it("sends what the front page of the opened browser shows, until it closes", async () => {
    const shown: string[] = [];
    let closed: (() => void) | undefined;
    const page = (name: string) => ({
      isClosed: () => false,
      screenshot: () => Promise.resolve(Buffer.from(name)),
    });
    const browser = {
      contexts: () => [{ pages: () => [page("first"), page("front")] }],
      on: (_: string, listener: () => void) => {
        closed = listener;
      },
    };
    const launcher = watched(
      { launch: () => Promise.resolve(browser) },
      (image) => Promise.resolve(shown.push(image.toString())),
      10,
    ) as { launch(): Promise<typeof browser> };
    expect(await launcher.launch()).toBe(browser);
    await new Promise((settle) => setTimeout(settle, 35));
    closed?.();
    const count = shown.length;
    await new Promise((settle) => setTimeout(settle, 30));
    expect(count).toBeGreaterThan(0);
    expect(new Set(shown)).toEqual(new Set(["front"]));
    expect(shown.length).toBe(count);
  });
});
