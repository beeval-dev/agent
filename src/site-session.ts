/**
 * D-10-028. A site that sends its visitors to a sign-in of somebody else's
 * (Vercel, Okta, a company's SSO) before it answers.
 *
 * Before a job opens the browser, its address is opened once. When that leaves
 * the hosts the case allows, a window opens on this machine and the person
 * signs in. Once the browser is back on the site, the session is kept and every
 * later job on that site starts with it, until it expires and the window opens
 * again.
 *
 * Kept on this machine alone, for this user alone, and only what belongs to the
 * site: the cookies of the sign-in's own host, which are the person's account
 * there, are dropped. The window is the person's: nothing is typed or read in it.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDir } from "./engine-loader.js";
import { writePrivate } from "./login.js";

interface Cookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
}

export interface SiteState {
  /**
   * Kept after the person signed in with their own account, as the case asked.
   * Agent 1.2.6 wrote `own` for a window closed without a sign-in; it is not read.
   */
  readonly signedIn?: boolean;
  readonly cookies: readonly Cookie[];
  readonly origins: readonly {
    readonly origin: string;
    readonly localStorage: readonly { readonly name: string; readonly value: string }[];
  }[];
}

interface Page {
  goto(url: string, options: object): Promise<unknown>;
  url(): string;
  isClosed(): boolean;
  evaluate<T>(script: () => T): Promise<T>;
  screenshot(options: object): Promise<Buffer>;
}

export interface BrowserContext {
  newPage(): Promise<Page>;
  pages(): Page[];
  storageState(): Promise<SiteState>;
  cookies(): Promise<Cookie[]>;
  addCookies(cookies: readonly Cookie[]): Promise<void>;
  close(): Promise<void>;
}

interface Browser {
  newContext(options?: object): Promise<BrowserContext>;
  close(): Promise<void>;
}

/** What opens a browser: Playwright's own browser type, or one made ready here. */
interface Opens {
  launch(options?: object): Promise<Browser>;
}

export interface Site {
  readonly targetUrl: string;
  /** The hosts the case allows, `*.` in front for every host beneath one. */
  readonly domains: readonly string[];
  readonly locale: string;
  /**
   * The case asks the person to sign in with their own account, and gives beeval
   * none to type. The window then opens on the site itself, before the job, and
   * stays open until the person closes it.
   */
  readonly ownSignIn?: boolean;
}

/** "enter your own staging credentials", "suas próprias credenciais": a sign-in only the person can do. */
const OWN_SIGN_IN =
  /\b(?:enter|use|with|type|using)\s+(?:your|their)\s+own\b[^.]{0,40}?\b(?:credentials?|account|password|log ?in|sign-?in)|\b(?:log|sign)\s+in\b[^.]{0,40}?\byour own\b|\bsuas?\s+pr[oó]pri[ao]s?\s+(?:credenciais|conta|senha|login)/i;

export function asksOwnSignIn(steps: readonly { readonly text: string }[]): boolean {
  return steps.some(({ text }) => OWN_SIGN_IN.test(text));
}

/** How often the console is sent what the window shows. */
const SHOW_EVERY_MS = 3_000;

/** How often the window of an own sign-in is read while it is open. */
const OWN_LOOK_EVERY_MS = 1_000;
const SIGN_IN_WAIT_MS = 5 * 60_000;
const LOOK_EVERY_MS = 500;
/** How long an address is watched before it is where the browser stays. */
const SETTLE_MS = 2_000;

export function allows(domains: readonly string[], host: string): boolean {
  return domains.some((domain) => {
    // A case may allow a host with its port; a host read from a page has none.
    const name = domain.toLowerCase().replace(/:\d+$/, "");
    return name.startsWith("*.") ? host.endsWith(name.slice(1)) : host === name;
  });
}

const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).hostname : "");

/** Only what the site itself set: never the account the person signed in with. */
export function ofSite(state: SiteState, site: Site): SiteState {
  const target = hostOf(site.targetUrl);
  return {
    cookies: state.cookies.filter(({ domain }) => {
      const host = domain.replace(/^\./, "").toLowerCase();
      return allows(site.domains, host) || target === host || target.endsWith(`.${host}`);
    }),
    origins: state.origins.filter(({ origin }) => allows(site.domains, hostOf(origin))),
  };
}

type Env = Readonly<Record<string, string | undefined>>;

const fileOf = (site: Site): string =>
  `site-${createHash("sha256").update(new URL(site.targetUrl).origin).digest("hex").slice(0, 16)}.json`;

async function kept(env: Env, site: Site): Promise<SiteState | null> {
  try {
    const state = JSON.parse(
      await readFile(join(localDir(env), fileOf(site)), "utf8"),
    ) as SiteState;
    return Array.isArray(state.cookies) && Array.isArray(state.origins) ? state : null;
  } catch {
    return null;
  }
}

/** The same launcher, whose contexts start with the session. */
export function withState(launcher: unknown, kept: SiteState): unknown {
  const { signedIn: _signedIn, ...state } = kept as SiteState & { own?: boolean };
  delete (state as { own?: boolean }).own;
  return {
    launch: async (options?: object) => {
      const browser = await (launcher as Opens).launch(options);
      return new Proxy(browser, {
        get(target, name) {
          if (name === "newContext") {
            return (given?: object) => target.newContext({ ...given, storageState: state });
          }
          const value: unknown = Reflect.get(target, name, target);
          return typeof value === "function" ? (value.bind(target) as unknown) : value;
        },
      });
    },
  };
}

/** Opens the window a person signs in at, or null where no browser of theirs is installed. */
export type SignInWindow = (locale: string) => Promise<BrowserContext | null>;

/**
 * The person's own Chrome, or Edge. The browsers made ready for the tests cannot
 * reach the passkeys of the machine: the system gives them only to browsers it
 * knows. The profile is empty and is deleted once the window closes.
 */
export function installedWindow(
  chromium: () => Promise<{
    launchPersistentContext(dir: string, options: object): Promise<unknown>;
  }>,
): SignInWindow {
  return async (locale) => {
    for (const channel of ["chrome", "msedge"]) {
      const dir = await mkdtemp(join(tmpdir(), "beeval-sign-in-"));
      const forget = () =>
        rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
      try {
        const context = (await (
          await chromium()
        ).launchPersistentContext(dir, {
          channel,
          headless: false,
          locale,
          viewport: null,
          // Playwright puts a pretend keychain in place of the system's.
          ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic"],
        })) as BrowserContext;
        return {
          newPage: () => context.newPage(),
          pages: () => context.pages(),
          storageState: () => context.storageState(),
          cookies: () => context.cookies(),
          addCookies: (cookies) => context.addCookies([...cookies]),
          close: async () => {
            await context.close().catch(() => undefined);
            await forget();
          },
        };
      } catch {
        await forget();
      }
    }
    return null;
  };
}

export interface SiteIo {
  readonly env: Env;
  readonly sleep: (ms: number) => Promise<void>;
  /** True once the job is stopped or lost, or the person pressed Ctrl+C. */
  readonly stopped: () => boolean;
  /** Null where nobody is at the machine to sign in. */
  readonly signIn: ((host: string) => void) | null;
  /** Said instead of `signIn` when the case asks for the person's own account. */
  readonly signInOwn?: (host: string) => void;
  readonly window?: SignInWindow;
  readonly signedIn: () => void;
  readonly notSignedIn: (host: string) => void;
  /** What the window shows while the person is waited for, so the console can show it. */
  readonly showing?: (image: Buffer) => void;
}

/** The host outside the case where the site's address ends, or null when it stays in. */
async function leadsTo(
  launcher: unknown,
  site: Site,
  state: SiteState | null,
  io: SiteIo,
): Promise<string | null> {
  const browser = await (launcher as Opens).launch({ headless: true });
  try {
    const context = await browser.newContext({
      locale: site.locale,
      serviceWorkers: "block",
      ...(state === null ? {} : { storageState: state }),
    });
    const page = await context.newPage();
    await page.goto(site.targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    // A page may send the browser away with a script, after it loaded.
    for (let waited = 0; ; waited += LOOK_EVERY_MS) {
      const host = hostOf(page.url());
      if (host !== "" && !allows(site.domains, host)) return host;
      if (waited >= SETTLE_MS || io.stopped()) return null;
      await io.sleep(LOOK_EVERY_MS);
    }
  } finally {
    await browser.close();
  }
}

/**
 * The session once the person is back on the site, or null when they gave up.
 * With `untilClosed`, the person says they are done by closing the window, and
 * the session is what it held at that moment.
 */
async function askPerson(
  launcher: unknown,
  site: Site,
  io: SiteIo,
  untilClosed = false,
  kept: SiteState | null = null,
): Promise<SiteState | null> {
  const own = (await io.window?.(site.locale)) ?? null;
  const browser = own === null ? await (launcher as Opens).launch({ headless: false }) : null;
  try {
    const context =
      own ?? (await (browser as Browser).newContext({ locale: site.locale, viewport: null }));
    // What this machine already keeps for the site (a deployment's own gate,
    // say) is in the window, so the person signs in only where nothing is kept.
    if (kept !== null) await context.addCookies(kept.cookies).catch(() => undefined);
    const first = context.pages()[0] ?? (await context.newPage());
    // An own sign-in starts where the site's visitors start, not on a page that
    // sends them there.
    await first.goto(untilClosed ? new URL(site.targetUrl).origin : site.targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    let back = 0;
    let held: SiteState | null = null;
    /** The site's cookies the first time the window was read: what it sets for any visitor. */
    let visitor: Set<string> | null = null;
    const key = ({ name, value }: Cookie) => `${name}=${value}`;
    const limit = untilClosed ? 2 * SIGN_IN_WAIT_MS : SIGN_IN_WAIT_MS;
    let shownAt = 0;
    for (let waited = 0; waited < limit && !io.stopped(); waited += LOOK_EVERY_MS) {
      const open = context.pages().filter((page) => !page.isClosed());
      const front = open.at(-1);
      if (
        io.showing !== undefined &&
        front !== undefined &&
        Date.now() - shownAt >= SHOW_EVERY_MS
      ) {
        shownAt = Date.now();
        const image = await Promise.resolve()
          .then(() => front.screenshot({ type: "jpeg", quality: 60, timeout: 5_000 }))
          .catch(() => null);
        if (image !== null) io.showing(image);
      }
      if (open.length === 0) {
        // A window closed as it opened is not a sign-in: the site set nothing new.
        if (untilClosed && !(held?.cookies ?? []).some((cookie) => !visitor?.has(key(cookie)))) {
          return null;
        }
        return held;
      }
      if (untilClosed) {
        // Read without opening anything: `storageState` opens a hidden page per
        // origin to read its storage, and the window flickered with them.
        const on = open.find((page) => allows(site.domains, hostOf(page.url())));
        // Sent to a sign-in elsewhere before the site showed: nothing was set yet
        // but what this machine already kept.
        if (on === undefined) visitor ??= new Set((kept?.cookies ?? []).map(key));
        if (on !== undefined) {
          const origin = new URL(on.url()).origin;
          const storage = await on
            .evaluate(() => Object.entries(localStorage).map(([name, value]) => ({ name, value })))
            .catch(() => null);
          const cookies = await context.cookies().catch(() => null);
          if (cookies !== null) {
            held = ofSite(
              {
                cookies,
                origins:
                  storage === null ? (held?.origins ?? []) : [{ origin, localStorage: storage }],
              },
              site,
            );
            visitor ??= new Set(held.cookies.map(key));
          }
        }
        await io.sleep(OWN_LOOK_EVERY_MS);
        continue;
      }
      // The sign-in may end in a tab of its own.
      back = open.some((page) => allows(site.domains, hostOf(page.url()))) ? back + 1 : 0;
      if (back * LOOK_EVERY_MS > SETTLE_MS) return ofSite(await context.storageState(), site);
      await io.sleep(LOOK_EVERY_MS);
    }
    return null;
  } finally {
    await (own ?? browser)?.close().catch(() => undefined);
  }
}

/**
 * The session a job on this site starts with, or null when it needs none or
 * none was had. Never throws: the job then runs and says itself where the site
 * led the browser.
 */
export async function siteSession(
  launcher: unknown,
  site: Site,
  io: SiteIo,
): Promise<SiteState | null> {
  try {
    const state = await kept(io.env, site);
    if (site.ownSignIn === true && state?.signedIn !== true) {
      const host = hostOf(site.targetUrl);
      if (io.signIn === null) {
        io.notSignedIn(host);
        return state;
      }
      (io.signInOwn ?? io.signIn)(host);
      const fresh = await askPerson(launcher, site, io, true, state);
      // Signed in means the site set something new while the window was open:
      // a window closed as it opened is not a sign-in.
      const before = new Set((state?.cookies ?? []).map(({ name, value }) => `${name}=${value}`));
      if (
        fresh === null ||
        !fresh.cookies.some(({ name, value }) => !before.has(`${name}=${value}`))
      ) {
        if (!io.stopped()) io.notSignedIn(host);
        return state;
      }
      const own = { ...fresh, signedIn: true };
      await writePrivate(localDir(io.env), fileOf(site), `${JSON.stringify(own)}\n`);
      io.signedIn();
      return own;
    }
    const host = await leadsTo(launcher, site, state, io);
    if (host === null || io.stopped()) return state;
    if (io.signIn === null) {
      io.notSignedIn(host);
      return state;
    }
    io.signIn(host);
    const fresh = await askPerson(launcher, site, io);
    if (fresh === null || (await leadsTo(launcher, site, fresh, io)) !== null) {
      if (!io.stopped()) io.notSignedIn(host);
      return state;
    }
    await writePrivate(localDir(io.env), fileOf(site), `${JSON.stringify(fresh)}\n`);
    io.signedIn();
    return fresh;
  } catch {
    return null;
  }
}
