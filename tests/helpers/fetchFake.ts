/**
 * Network guard + fake fetch.
 *
 * Every test environment starts with `globalThis.fetch` replaced by a function
 * that throws, so a test that forgets to stub an outbound call fails loudly
 * instead of reaching the live internet (the whole suite must pass with the
 * network down). Tests opt in to a fake transport with `installFetch`, which
 * records calls and answers from canned responses.
 */

export interface FetchCall {
  url: string;
  init?: RequestInit;
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

const guardFetch = ((input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  throw new Error(`Blocked outbound network call in tests: ${url}`);
}) as typeof fetch;

export const fetchState = {
  calls: [] as FetchCall[],
  handler: undefined as FetchHandler | undefined,
  reset(): void {
    this.calls = [];
    this.handler = undefined;
  },
};

/** Replace global fetch with a throwing guard (the default posture in every test file). */
export function blockNetwork(): void {
  globalThis.fetch = guardFetch;
  fetchState.handler = undefined;
}

/** Install a fake fetch that records calls and answers via `handler`. */
export function installFetch(handler: FetchHandler): void {
  fetchState.calls = [];
  fetchState.handler = handler;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchState.calls.push({ url, init });
    return fetchState.handler!(url, init);
  }) as typeof fetch;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function textResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

export function callsForUrl(fragment: string): FetchCall[] {
  return fetchState.calls.filter((call) => call.url.includes(fragment));
}
