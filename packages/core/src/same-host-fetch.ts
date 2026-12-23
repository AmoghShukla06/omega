/**
 * A request that carries a key follows a redirect only on the host the key was set for.
 *
 * Fetch follows a redirect to any host. On the way it drops `Authorization`, `Proxy-Authorization` and `Cookie`, but
 * keeps every other header, so a key in `api-key`, `x-api-key` or a header of the caller's own would travel along,
 * and a 307 or 308 sends the body again too. {@link sameHostFetch} follows a redirect as Fetch does while it stays
 * on the same origin, or moves the same host name from http to https. Anything else stops before a request is sent
 * there, with an error that names the two hosts and nothing else of either address.
 *
 * Internal to the package: not exported from it.
 */

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Each one is checked; a service that needs more than this is going round in a circle. */
const MAX_REDIRECTS = 5;
/** What Fetch drops with the body when a redirect turns the request into a GET. */
const BODY_HEADERS = [
  "content-encoding",
  "content-language",
  "content-location",
  "content-type",
  "content-length",
];

/** A redirect that is not followed. It is a plain refusal: sending the request again gives the same answer. */
export class RedirectRefusedError extends Error {
  override readonly name = "RedirectRefusedError";
}

/** Why a request that was answered with a redirect from `from` to `to` stops here, or `undefined` when it may go on. */
function refusal(from: URL | undefined, to: URL | undefined): RedirectRefusedError | undefined {
  const asked = from?.origin ?? "The server";
  if (
    from === undefined ||
    to === undefined ||
    (to.protocol !== "http:" && to.protocol !== "https:")
  ) {
    return new RedirectRefusedError(
      `${asked} redirected the request to an address that cannot be read here, so Omega stopped: a key is only sent to the host it was set for.`,
    );
  }
  const start = `${asked} redirected the request to ${to.origin}`;
  const upgraded =
    from.protocol === "http:" && to.protocol === "https:" && from.hostname === to.hostname;
  if (from.origin !== to.origin && !upgraded) {
    return new RedirectRefusedError(
      from.protocol === "https:" && to.protocol === "http:" && from.hostname === to.hostname
        ? `${start}, so Omega stopped: the key would travel unencrypted. Nothing was sent to ${to.origin}.`
        : `${start}, so Omega stopped: a key is only sent to the host and port it was set for. Nothing was sent to ${to.origin}. If the service has moved there, set that address instead.`,
    );
  }
  if (to.username !== "" || to.password !== "") {
    return new RedirectRefusedError(
      `${start}, with a user name in the address, so Omega stopped. Nothing was sent to that address.`,
    );
  }
  return undefined;
}

/** `failure` with the refusal's reason added when a redirect caused it: a client's own errors keep their type and code. */
export function withRedirectReason<E extends Error>(failure: E, cause: unknown): E {
  if (cause instanceof RedirectRefusedError) {
    Object.defineProperty(failure, "message", {
      value: `${failure.message.replace(/[.:]$/, "")}: ${cause.message}`,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  return failure;
}

/** Fetches that already keep to the host, so a second wrapper does not follow for them. */
const keepsToHost = new WeakSet<object>();

/** Marks a fetch that rewrites requests and then sends them through a {@link sameHostFetch} of its own. */
export function markKeepsToHost<F extends object>(fetchImpl: F): F {
  keepsToHost.add(fetchImpl);
  return fetchImpl;
}

/** A redirect rule the caller chose (`"error"` or `"manual"`) stays the caller's. */
function hasOwnRule(input: unknown, init: RequestInit | undefined): boolean {
  const rule =
    init?.redirect ??
    (typeof Request === "function" && input instanceof Request ? input.redirect : undefined);
  return rule !== undefined && rule !== "follow";
}

function parsed(url: string, base?: URL): URL | undefined {
  try {
    return new URL(url, base);
  } catch {
    return undefined;
  }
}

/** A body Fetch can send a second time: a stream is gone once it was read. */
function canResend(body: unknown): boolean {
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    !(
      typeof (body as { getReader?: unknown }).getReader === "function" ||
      typeof (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
    )
  );
}

/**
 * `fetchImpl`, following redirects only on the request's own host. The first send happens before this returns, as with
 * `fetchImpl` itself. An `init.redirect` of `"error"` or `"manual"` is left as it is.
 *
 * @param fetchImpl - The fetch that sends each request. It is given `redirect: "manual"`.
 * @param onFirstSend - Told the caller's options and the ones sent in their place, just before the first send.
 */
export function sameHostFetch<F>(
  fetchImpl: F,
  onFirstSend?: (asked: RequestInit | undefined, sent: RequestInit) => void,
): F {
  if (typeof fetchImpl !== "function" || keepsToHost.has(fetchImpl)) return fetchImpl;
  const send = fetchImpl as unknown as typeof fetch;
  return markKeepsToHost((async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if (hasOwnRule(input, init)) return send(input, init);
    const manual: RequestInit = { ...init, redirect: "manual" };
    onFirstSend?.(init, manual);
    return sendOnSameHost(send, input, manual);
  }) as unknown as F & object);
}

async function sendOnSameHost(
  send: typeof fetch,
  input: string | URL | Request,
  init: RequestInit,
): Promise<Response> {
  const asked = typeof Request === "function" && input instanceof Request ? input : undefined;
  // A Request's body is read by the send, so a copy is kept for a redirect that sends it again.
  const kept =
    asked !== undefined && asked.body !== null && init.body === undefined
      ? asked.clone()
      : undefined;
  let current = parsed(asked?.url ?? String(input));
  let method = (init.method ?? asked?.method ?? "GET").toUpperCase();
  let response = await send(input, init);
  for (let hop = 0; ; hop += 1) {
    // A stand-in for fetch may answer with less than a Response.
    const location = REDIRECTS.has(response?.status)
      ? (response.headers?.get?.("location") ?? undefined)
      : undefined;
    // The address that really answered: a caller's fetch may send the request somewhere else than it was asked to.
    current = parsed(response?.url || "") ?? current;
    if (response?.type === "opaqueredirect") throw refusal(current, undefined);
    if (location === undefined) return response;
    const next = parsed(location, current);
    await response.body?.cancel().catch(() => undefined);
    const refused = refusal(current, next);
    if (refused !== undefined || current === undefined || next === undefined) throw refused;
    if (hop === MAX_REDIRECTS)
      throw new RedirectRefusedError(
        `${current.origin} redirected the request more than ${MAX_REDIRECTS} times.`,
      );
    const toGet =
      response.status === 303
        ? method !== "GET" && method !== "HEAD"
        : (response.status === 301 || response.status === 302) && method === "POST";
    const headers = new Headers(init.headers ?? asked?.headers);
    const { body: sent, ...rest } = init;
    let body = sent ?? (kept === undefined || toGet ? undefined : await kept.arrayBuffer());
    if (response.status !== 303 && !canResend(body))
      throw new RedirectRefusedError(
        `${current.origin} redirected the request, and its streamed body cannot be sent again.`,
      );
    if (toGet) {
      method = "GET";
      body = undefined;
      for (const name of BODY_HEADERS) headers.delete(name);
    }
    init = {
      ...rest,
      ...(asked?.signal !== undefined && init.signal === undefined ? { signal: asked.signal } : {}),
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    };
    current = next;
    response = await send(next.href, init);
  }
}
