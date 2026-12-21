/**
 * The live view: what the browser of a job shows, sent to the console about
 * once a second. The engine opens the browser; this wraps the launcher it is
 * given and reads the front page of the browser it opened, so the engine does
 * not change.
 *
 * ponytail: one JPEG a second through the API, the latest kept; a stream over a
 * socket if a smoother view is asked for.
 */
interface Shot {
  isClosed(): boolean;
  screenshot(options: object): Promise<Buffer>;
}
interface Watched {
  contexts(): { pages(): Shot[] }[];
  on?(event: "disconnected", listener: () => void): void;
}

const EVERY_MS = 1_000;

export function watched(
  launcher: unknown,
  show: (image: Buffer) => Promise<unknown>,
  every = EVERY_MS,
): unknown {
  if (launcher === null || launcher === undefined) return launcher;
  // Everything else of the launcher stays as it was; only `launch` is watched.
  const launch = async (options?: object) => {
    const browser = await (launcher as { launch(o?: object): Promise<Watched> }).launch(options);
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      const front = browser
        .contexts()
        .flatMap((context) => context.pages())
        .filter((page) => !page.isClosed())
        .at(-1);
      if (front === undefined) return;
      busy = true;
      void front
        .screenshot({ type: "jpeg", quality: 50, timeout: 2_000, animations: "disabled" })
        .then(show)
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    }, every);
    timer.unref?.();
    browser.on?.("disconnected", () => clearInterval(timer));
    return browser;
  };
  return new Proxy(launcher as object, {
    get: (target, name) => (name === "launch" ? launch : Reflect.get(target, name, target)),
  });
}
