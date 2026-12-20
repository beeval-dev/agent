/**
 * A server behind Vercel's deployment protection answers a program with a
 * sign-in page. The key lets this agent through. It goes to that server only:
 * the same `fetch` also downloads browsers from other hosts.
 */
export function withServerKey(
  fetcher: typeof fetch,
  server: string,
  key: string | undefined,
): typeof fetch {
  if (key === undefined || key === "" || !URL.canParse(server)) return fetcher;
  const { origin } = new URL(server);
  return (input, init) => {
    const address = input instanceof Request ? input.url : String(input);
    if (!URL.canParse(address) || new URL(address).origin !== origin) return fetcher(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
    headers.set("x-vercel-protection-bypass", key);
    // A redirect would carry the key to another host; the API never redirects.
    return fetcher(input, { ...init, headers, redirect: "error" });
  };
}
