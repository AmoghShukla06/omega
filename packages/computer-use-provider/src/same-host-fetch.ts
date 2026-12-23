/**
 * A request that carries a key follows a redirect only on the host the key was set for.
 *
 * {@link sameHostFetch} follows a redirect as Fetch does while it stays on the same origin, or moves the same host
 * name from http to https. Anything else stops before a request is sent there, with an error that names the two hosts
 * and nothing else of either address.
 *
 * That is for services: model providers, embedders, vector stores and the like. A tool that fetches something for a
 * person (`download`) has to follow its service to a file on another host, so a GET or HEAD goes on there, but with
 * none of its headers except a few neutral ones, and only to an address the tool may call.
 *
 * A request is left to Fetch only when it can be seen to carry no key: no header that may hold one, and a `fetch` that
 * is the runtime's own. Its query counts as private: when a redirect to another host repeats it, that stops as well.
 *
 * Internal to the package: not exported from it.
 */

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** As many as Fetch follows: a service may answer a long call with a redirect to itself until the result is there. */
const MAX_REDIRECTS = 20;
/** What a download takes along to another host. */
const NEUTRAL_HEADERS = ["accept", "accept-language", "range", "user-agent"];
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

/** Headers that hold no key. Any other may hold one, under a name only its caller knows. */
const KEYLESS_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-length",
  "content-type",
  "idempotency-key",
  "user-agent",
  "traceparent",
  "tracestate",
  "a2a-extensions",
  "a2a-version",
]);

/** Whether a header of a request may hold a key. */
export function mayCarryKey(input: string | URL | Request, init: RequestInit | undefined): boolean {
  const asked = typeof Request === "function" && input instanceof Request ? input : undefined;
  let found = false;
  new Headers(init?.headers ?? asked?.headers).forEach((value, name) => {
    if (!KEYLESS_HEADERS.has(name) && !/^(?:(?:bearer|basic)\s*)?$/i.test(value)) found = true;
  });
  return found;
}

/** Shorter values are only compared with whole parameters: they turn up in other text by chance. */
const TELLING_LENGTH = 8;

/** `text` with each `%XX` read as one character: enough to find a key, and it takes any text. */
function unescaped(text: string): string {
  return text.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

/** The end of a word that names a key: `api_key`, `accessToken`, `X-Amz-Signature`; not `keyword`, `author`, `design`. */
const NAMES_KEY =
  /(?:key|token|secret|sig|signature|auth|authorization|credentials?|password)(?![a-z])/i;
/** `RegExp.prototype.test` as it was when this module loaded, so nothing in the process can change the answer later. */
const REGEXP_TEST = RegExp.prototype.test;
const regExpTest = (pattern: RegExp, value: string): boolean =>
  Reflect.apply(REGEXP_TEST, pattern, [value]) as boolean;
/** Whether a parameter is named like a key. */
const namesKey = (name: string) => regExpTest(NAMES_KEY, name.replace(/([a-z])([A-Z])/g, "$1 $2"));

/**
 * Why a request stops at a redirect from `from` to `to` that repeats its query, or `undefined` when it may go on. A
 * query counts as private. A tool that fetches things for a person knows the `keys` it put there. The rest of its query
 * is the person's question, which a service that moved or keeps its files elsewhere has to repeat, so of that only a
 * parameter named like a key counts.
 */
export function repeatedQueryRefusal(
  asked: URL | undefined,
  from: URL,
  to: URL,
  keys?: readonly string[],
): RedirectRefusedError | undefined {
  if (asked === undefined || refusal(from, to) === undefined) return undefined;
  const parts = [...asked.searchParams]
    .filter(([name]) => keys === undefined || namesKey(name))
    .map(([name, value]) => value || name);
  const there = [...to.searchParams].flat();
  // An address in the address is encoded a second time.
  const once = unescaped(to.href);
  const text = [to.href, once, unescaped(once)].join(" ");
  const repeated =
    (keys ?? []).some((key) => key !== "" && (there.includes(key) || text.includes(key))) ||
    parts.some(
      (part) =>
        part !== "" &&
        (there.includes(part) || (part.length >= TELLING_LENGTH && text.includes(part))),
    );
  const what =
    keys === undefined
      ? "its query there, so Omega stopped: a query may hold a key"
      : "a key from its query there, so Omega stopped";
  return repeated
    ? new RedirectRefusedError(
        `${from.origin} redirected the request to ${to.origin} and repeated ${what}. Nothing was sent to ${to.origin}. If the service has moved there, set that address instead.`,
      )
    : undefined;
}

/** What a caller of {@link sameHostFetch} may tell it. */
export interface SameHostFetchOptions {
  /** The body holds the key, so a request is kept to its host whatever its headers are. */
  readonly keyInBody?: boolean;
  /**
   * The fetch belongs to a tool that fetches things for a person, so a GET or HEAD may be redirected to another host,
   * without its headers. `allowed` is the tool's own check of the addresses it calls: `to` is the new address, `first`
   * the one that was asked. `keys` are the keys the tool put in the query.
   */
  readonly download?: {
    readonly allowed: (to: URL, first: URL) => boolean;
    readonly keys?: readonly string[];
  };
  /** Told the caller's options and the ones sent in their place, just before the first send. */
  readonly onFirstSend?: (asked: RequestInit | undefined, sent: RequestInit) => void;
}

/** Fetches that already keep to the host, with what their callers told, so a second wrapper does not follow for them. */
const keepsToHost = new WeakMap<object, SameHostFetchOptions>();

/** Marks a fetch that rewrites requests and then sends them through a {@link sameHostFetch} of its own. */
export function markKeepsToHost<F extends object>(fetchImpl: F): F {
  keepsToHost.set(fetchImpl, {});
  return fetchImpl;
}

/** Wrappers of the runtime's own fetch that add nothing a key could be in. */
const addsNoKey = new WeakSet<object>();

/** Marks `wrapper`, which sends each request through `inner` with no header, query or body added. */
export function sendsAsIs<F extends object>(wrapper: F, inner: unknown): F {
  if (showsEveryKey(inner)) addsNoKey.add(wrapper);
  return wrapper;
}

/** Whether every key a request carries can be seen before it is sent: a `fetch` of someone else's may add one. */
export function showsEveryKey(fetchImpl: unknown): boolean {
  return (
    typeof fetchImpl === "function" && (fetchImpl === globalThis.fetch || addsNoKey.has(fetchImpl))
  );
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
 * `fetchImpl`, following redirects of a request that may carry a key only on the request's own host. The first send
 * happens before this returns, as with `fetchImpl` itself. A request with an `init.redirect` of `"error"` or
 * `"manual"` is sent as it is, and so is one that carries neither a key nor a query.
 *
 * @param fetchImpl - The fetch that sends each request. It is given `redirect: "manual"`. Any other than the runtime's
 * own (or a wrapper marked with {@link sendsAsIs}) may add a key itself, so its requests always keep to their host.
 */
export function sameHostFetch<F>(fetchImpl: F, options: SameHostFetchOptions = {}): F {
  if (typeof fetchImpl !== "function") return fetchImpl;
  const inner = keepsToHost.get(fetchImpl);
  if (
    inner !== undefined &&
    (inner.keyInBody === true || options.keyInBody !== true) &&
    (inner.download === undefined || options.download !== undefined)
  )
    return fetchImpl;
  const send = fetchImpl as unknown as typeof fetch;
  const showsAll = showsEveryKey(fetchImpl);
  const always = options.keyInBody === true || !showsAll;
  const kept = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (hasOwnRule(input, init)) return send(input, init);
    const strict = always || mayCarryKey(input, init);
    if (!strict && !hasQuery(input) && options.download === undefined) return send(input, init);
    const manual: RequestInit = { ...init, redirect: "manual" };
    inner?.onFirstSend?.(init, manual);
    options.onFirstSend?.(init, manual);
    const { download } = options;
    return sendOnSameHost(send, input, manual, strict, download, !showsAll);
  }) as unknown as F & object;
  keepsToHost.set(kept, options);
  return kept;
}

function hasQuery(input: string | URL | Request): boolean {
  const search = parsed(
    input instanceof URL ? input.href : typeof input === "string" ? input : input.url,
  )?.search;
  return search !== undefined && search !== "";
}

async function sendOnSameHost(
  send: typeof fetch,
  input: string | URL | Request,
  init: RequestInit,
  strict: boolean,
  download: SameHostFetchOptions["download"],
  ownFetch: boolean,
): Promise<Response> {
  const asked = typeof Request === "function" && input instanceof Request ? input : undefined;
  // A Request's body is read by the send, so a copy is kept for a redirect that sends it again.
  const kept =
    asked !== undefined && asked.body !== null && init.body === undefined
      ? asked.clone()
      : undefined;
  const first = parsed(asked?.url ?? String(input));
  let current = first;
  let method = (init.method ?? asked?.method ?? "GET").toUpperCase();
  let response = await send(input, init);
  for (let hop = 0; ; hop += 1) {
    // A stand-in for fetch may answer with less than a Response.
    const location = REDIRECTS.has(response?.status)
      ? (response.headers?.get?.("location") ?? undefined)
      : undefined;
    if (response?.status === 0 && response.type === "opaqueredirect")
      throw refusal(current, undefined);
    if (location === undefined) return response;
    // The address that really answered: a caller's fetch may send the request somewhere else than it was asked to.
    current = parsed(response.url || "") ?? current;
    const next = parsed(location, current);
    await response.body?.cancel().catch(() => undefined);
    const refused = refusal(current, next);
    if (current === undefined || next === undefined || !/^https?:$/.test(next.protocol))
      throw refused;
    const leaves = refused !== undefined;
    // Without a key a user name in the address stops here too: Fetch takes no such address.
    if (next.username !== "" || next.password !== "") throw refused;
    if (leaves) {
      const reads = (method === "GET" || method === "HEAD") && (init.body ?? kept) === undefined;
      if (strict && (download === undefined || !reads)) throw refused;
      const known = download === undefined ? undefined : (download.keys ?? []);
      const repeated = repeatedQueryRefusal(first, current, next, known);
      if (repeated !== undefined) throw repeated;
      // The caller's own fetch decides what it sends, so the rule for a download cannot hold for it.
      if (ownFetch && download !== undefined)
        throw new RedirectRefusedError(
          `${current.origin} redirected the request to ${next.origin}, so Omega stopped: the \`fetch\` you passed may add a key there. Nothing was sent to ${next.origin}. Leave that option out, or follow the redirect in your own \`fetch\` (send with \`redirect: "follow"\`). Your \`fetch\` then has to keep the keys on their host.`,
        );
      if (download !== undefined && !download.allowed(next, first ?? current))
        throw new RedirectRefusedError(
          `${current.origin} redirected the request to ${next.origin}, so Omega stopped: this tool may not call that address. Nothing was sent to ${next.origin}.`,
        );
    }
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
    if (leaves && download !== undefined) {
      const taken = body === undefined ? NEUTRAL_HEADERS : [...NEUTRAL_HEADERS, ...BODY_HEADERS];
      const left: string[] = [];
      headers.forEach((_value, name) => void (taken.includes(name) || left.push(name)));
      for (const name of left) headers.delete(name);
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
