/**
 * @module http
 *
 * The one `fetch` wrapper both hosted providers use. It adds the deadline, maps failures to
 * {@link HostedSandboxError}, and keeps credentials out of every message: only the method, the
 * service-relative path and the status are ever reported, never headers, bodies or full URLs with
 * tokens. `fetchImpl` is injectable so tests run against a fake server or a stub.
 */
import { isIP } from "node:net";
import { HostedSandboxError, httpFailure } from "./errors.js";

/**
 * Validate a backend control-plane or data-plane base URL: require HTTPS (or loopback HTTP for local tests)
 * without embedded credentials, query string, or fragment.
 */
export function assertSafeBaseUrl(service: string, raw: string, label = "apiUrl"): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HostedSandboxError("invalid_command", "bad_request", service, `${service} sandbox ${label} is not a valid URL.`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "[::1]" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
  const schemeOk = parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback);
  if (!schemeOk || parsed.username.length > 0 || parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new HostedSandboxError(
      "invalid_command",
      "bad_request",
      service,
      `${service} sandbox ${label} must use HTTPS (or loopback HTTP) without credentials, query, or fragment.`
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

/** `fetch`-compatible function. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** What a request needs besides the URL. */
export interface HostedRequest {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: BodyInit;
  /** Short label for error messages, such as `create sandbox`. */
  readonly what: string;
  /** Deadline for the whole request, in milliseconds. */
  readonly timeoutMs: number;
  /** Aborts the request when it fires. */
  readonly signal?: AbortSignal;
}

/** Connection settings shared by a provider's requests. */
export interface HostedHttpConfig {
  readonly service: string;
  /** Environment variable that holds the key, named in auth errors. */
  readonly keyVariable: string;
  readonly fetchImpl: FetchLike;
}

/** A 2xx response whose body was read inside the request's deadline. */
export interface HostedResponse {
  readonly status: number;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  text(): string;
  json<T>(): T;
}

/**
 * Send one request and return the fully read response when it is 2xx; throw a typed error otherwise.
 * The deadline covers reading the body too, so a stream that never ends cannot hang the caller.
 */
export async function hostedRequest(config: HostedHttpConfig, request: HostedRequest): Promise<HostedResponse> {
  const controller = new AbortController(), signal = ownField(request, "signal"), body = ownField(request, "body"), headers = ownField(request, "headers"); // as the backend set them
  const timer = setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), request.timeoutMs);
  const onAbort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted === true) controller.abort(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await config.fetchImpl(request.url, {
      method: request.method,
      headers: { ...headers },
      ...(body === undefined ? {} : { body }),
      signal: controller.signal
    });
    if (response.ok) {
      const hdrs = ownField(response as unknown as { readonly headers?: Headers }, "headers");
      const contentType = hdrs !== undefined && typeof hdrs.get === "function" ? (hdrs.get("content-type") ?? "").toLowerCase() : "";
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, contentType, bytes, text: () => new TextDecoder().decode(bytes), json: <T>() => JSON.parse(new TextDecoder().decode(bytes)) as T };
    }
    throw httpFailure(config.service, config.keyVariable, response.status, await readDetail(response), request.what);
  } catch (error) {
    if (error instanceof HostedSandboxError) throw error;
    if (signal?.aborted === true) throw error;
    if (controller.signal.aborted) {
      throw new HostedSandboxError("spawn_failed", "timeout", config.service, `${config.service} ${request.what} timed out after ${request.timeoutMs}ms.`);
    }
    // Network failure: report safe host[:port] and error code (never credentials, path tokens, query, or headers).
    const name = error instanceof Error ? error.name : "Error";
    const code = safeNetworkErrorCode(error);
    const target = safeHostLabel(request.url) ?? "the service";
    const detail = code !== undefined ? `${name}: ${code}` : name;
    throw withRedirectReason(new HostedSandboxError("spawn_failed", "unavailable", config.service, `${config.service} ${request.what} could not reach ${target} (${detail}).`, { cause: error }), error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** The service's error text, at most 300 characters, whitespace collapsed. JSON `message` fields win. */
async function readDetail(response: Response): Promise<string> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return "";
  }
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    const field = ownField(parsed, "message") ?? ownField(parsed, "error");
    if (typeof field === "string") text = field;
  } catch {
    // not JSON: keep the raw text
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}
// PPOLL-SANDBOX-b: a request's optional fields and the service's error body as their owners hold them.
import { ownField } from "./own-fields.js";

/** Safe host[:port] from a request URL (never username, password, path, query, or fragment). */
function safeHostLabel(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    return parsed.host.length > 0 ? parsed.host : undefined;
  } catch {
    return undefined;
  }
}

/** Safe network error code from an error or its cause chain (e.g. UND_ERR_CONNECT_TIMEOUT, ECONNREFUSED). */
function safeNetworkErrorCode(error: unknown): string | undefined {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor !== null && typeof cursor === "object"; depth += 1) {
    const code = ownField(cursor as { readonly code?: unknown }, "code");
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{2,64}$/.test(code)) {
      return code;
    }
    cursor = ownField(cursor as { readonly cause?: unknown }, "cause");
  }
  return undefined;
}
import { withRedirectReason } from "./same-host-fetch.js";
