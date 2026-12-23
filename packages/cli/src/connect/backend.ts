import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  chatCompletionsTransportFlags,
  codexResponsesTransportFlags,
  createAzureOpenAIProvider,
  createOpenAIAdaptiveProvider,
  meetLimits,
  normalizeOpenAIBaseUrl,
  openAiApiRefusesTemperature,
  openAiApiSupportsOriginalImageDetail,
  vendorToolChoiceNoneOptions,
  withVendorToolChoiceNoneRecovery,
  createVertexGeminiStreamingProvider,
  type ModelCapabilitySet,
  type ModelProvider
} from "@omega/core";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { RedactedSecret } from "./redacted-secret.js";
import { AZURE_RESOURCE_PATTERN, readAzureCliToken } from "./azure-cli.js";
import { readProviderKeyFile } from "./key-file.js";
import {
  ANTHROPIC_OAUTH_BETA,
  CONNECT_OAUTH_PROVIDERS,
  normalizeEnterpriseHost,
  normalizeSnowflakeAccount,
  resolveOAuthInferenceRoute,
  resolveOAuthProviderConfig
} from "./providers.js";
import { refreshTokens } from "./oauth-flow.js";
import {
  OmegaConnectStore,
  type ConnectCredential, type ConnectVendor
} from "./store.js";
import { ollamaHostBaseUrl } from "./ollama-host.js";
import { canonicalizeModelAlias } from "./model-aliases.js";
import { providerListedLimits } from "./models-dev.js";
import { codexModelVerbosity } from "./codex-catalog.js";
import { synchronizeReusedCredential } from "./reuse-sync.js";
import { retryDelayMs } from "../chat/retry-policy.js";
import { catalogBackedRegistry } from "../providers/catalog-registry.js";
import { withRouteIdentity } from "../providers/resolve-selection.js";
import { quotaAccountsToTry, withQuotaAccountFallback } from "../providers/quota-failover.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { loadAuthKeyring, saveProviderCredential } from "../auth/keyring.js";
import {
  API_KEY_ENV,
  CONNECT_VENDORS,
  DEFAULT_MODELS,
  MODEL_ENV,
  VENDOR_PROFILES,
  anthropicBaseUrlFromEnv,
  normalizeAnthropicBaseUrl,
  vendorApiKeyEnvNames,
  vendorEnvApiKey,
  vendorForBackend,
  type VendorProfile
} from "./vendor-metadata.js";

export {
  VENDOR_PROFILES,
  CONNECT_VENDORS,
  vendorForBackend,
  vendorApiKeyEnvNames,
  vendorEnvApiKey,
  normalizeAnthropicBaseUrl,
  anthropicBaseUrlFromEnv,
  type VendorProfile
};

/**
 * The ChatGPT-account Codex backend only accepts the models real Codex exposes — its own default is
 * Codex-native ids (mirrored from the Codex model registry). General OpenAI API ids such as `gpt-4o`,
 * the `-pro` variants, the `-codex` variants, and `o*` are rejected outright:
 * `{"detail":"The '<id>' model is not supported when using Codex with a ChatGPT account."}` (verified
 * live). Those `-pro`/other ids ARE real OpenAI API models — they just require an OpenAI API KEY, not a
 * ChatGPT-account (Codex) login. So on the OAuth path we (a) default to the Codex model, and (b) list
 * only Codex-supported ids in the picker. An explicit `/model <id>` or `OMEGA_OPENAI_MODEL` still
 * overrides the default (and then the backend's own clear 400 explains an unsupported choice).
 */
const CODEX_OAUTH_DEFAULT_MODEL = "gpt-5.6-terra";

/**
 * Models the ChatGPT-account Codex backend actually accepts (evidence-based; extend if OpenAI widens
 * it). Empty-safe: callers treat "is this in the set" as the Codex-usable check, never a hard block on
 * the api-key path. Kept here next to the default so the two never drift.
 */
export const CODEX_SUPPORTED_MODELS: readonly string[] = [
  CODEX_OAUTH_DEFAULT_MODEL,
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.5"
];

/** True when this vendor+auth combination is the ChatGPT-account Codex backend (openai + oauth). */
export function isCodexBackend(vendor: ConnectVendor, authMode: ConnectCredential["authMode"] | undefined): boolean {
  return (vendor === "openai" || vendor === "openai-chatgpt") && authMode === "oauth";
}

/**
 * The default model a vendor should ADVERTISE + resolve to, given how it is authenticated. openai on the
 * Codex (oauth) path defaults to `gpt-5.6-terra` (api-key `gpt-4o` is Codex-rejected); everything else keeps
 * its profile default. This is the single source both `resolveConnectBackend` and the picker's advertised
 * default read, so what the picker shows can never drift from what actually resolves.
 */
export function defaultModelForVendor(vendor: ConnectVendor, authMode?: ConnectCredential["authMode"]): string {
  if (isCodexBackend(vendor, authMode)) return CODEX_OAUTH_DEFAULT_MODEL;
  if (authMode === "oauth") {
    const oauthModel = resolveOAuthInferenceRoute(vendor)?.defaultModel;
    if (oauthModel !== undefined) return oauthModel;
  }
  return VENDOR_PROFILES[vendor]?.defaultModel ?? "default";
}

/**
 * Replays allowed for a PROVABLY pre-dispatch transport failure (`isProvablyReplaySafeBeforeDispatch`
 * — a native HTTPS failure before TLS secureConnect, or a DNS/connect/certificate code that cannot
 * coexist with a delivered request body).
 *
 * This used to be 0, which made the entire replay-safety proof dead code on every default run: the
 * transport built the proof, then threw anyway. The outer turn loop could not cover the gap either,
 * because its `attemptLeftNoTrace` guard refuses to rerun a turn that has already executed a tool —
 * so from the first tool call onward, a DNS blip that provably never reached OpenAI ended the turn.
 *
 * Raising it cannot overrun the caller's budget: `retryAttemptCost` charges the OUTER retry budget by
 * this transport's own `attempts` count, so total POSTs stay bounded by the turn-level `--max-retries`
 * exactly as before. Only failures carrying the proof consume it; everything else still throws on the
 * first attempt. Callers that need single-POST semantics (the Terminal-Bench release gate) set
 * `OMEGA_CODEX_FETCH_RETRIES=0` explicitly and are unaffected by this default.
 */
export const DEFAULT_CODEX_TRANSPORT_MAX_RETRIES = 2;
export const MAX_CODEX_TRANSPORT_RETRIES = 20;

export type CodexTransportPhase = "request" | "stream";
export type CodexTransportErrorCode =
  | "CODEX_TRANSPORT_REQUEST_FAILED"
  | "CODEX_TRANSPORT_STREAM_DISCONNECTED";

/**
 * Explicit low-level retry controls. Turn-level retry still owns everything else; this budget is
 * spent ONLY on failures carrying the pre-dispatch replay proof.
 */
export interface CodexTransportRetryOptions {
  /** Provably pre-dispatch fetch replays after the first POST. Defaults to `DEFAULT_CODEX_TRANSPORT_MAX_RETRIES`. */
  readonly maxRetries?: number;
  /** Start every Codex OAuth operation on a fresh, non-pooled HTTP/1 connection. */
  readonly forceHttp1?: boolean;
  /** Full-jitter source; defaults to `Math.random`. */
  readonly random?: () => number;
  /** Override the shared full-jitter delay calculation. */
  readonly delayFor?: (retry: number) => number;
  /** Injectable abort-aware wait for deterministic tests or embedding. */
  readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /** Injectable fresh-connection fallback used after Node invalidates its pooled HTTP/2 session. */
  readonly http1Fetch?: typeof fetch;
}

interface CodexTransportDiagnostic {
  readonly kind: string;
  readonly causeCode?: string;
  readonly causeName?: string;
}

/** A replay-aware transport failure whose public text never includes the raw provider/cause message. */
export class CodexTransportError extends Error {
  readonly code: CodexTransportErrorCode;
  readonly phase: CodexTransportPhase;
  readonly attempts: number;
  readonly requestAttempts: number;
  readonly replaySafe: boolean;
  readonly retryable: boolean;
  readonly causeCode: string | undefined;
  readonly causeName: string | undefined;

  constructor(input: {
    readonly phase: CodexTransportPhase;
    readonly cause: unknown;
    readonly requestInit?: RequestInit;
    readonly attempts: number;
    readonly retryable: boolean;
    /** False when headers are absent but delivery of the request body is still ambiguous. */
    readonly replaySafe?: boolean;
  }) {
    const attempts = Math.max(1, Math.floor(input.attempts));
    const diagnostic = codexTransportDiagnostic(input.cause);
    const phaseText = input.phase === "request"
      ? `request transport failed before response headers after ${attempts} attempt(s)`
      : `response stream disconnected after response headers (request_attempts=${attempts})`;
    const detail = [
      diagnostic.kind,
      ...(diagnostic.causeCode !== undefined ? [`cause_code=${diagnostic.causeCode}`] : []),
      ...(diagnostic.causeName !== undefined ? [`cause_name=${diagnostic.causeName}`] : [])
    ].join(" ");
    super(`Codex ${phaseText} (${codexRequestShape(input.requestInit)}): ${detail}`, { cause: input.cause });
    this.name = "CodexTransportError";
    this.code = input.phase === "request"
      ? "CODEX_TRANSPORT_REQUEST_FAILED"
      : "CODEX_TRANSPORT_STREAM_DISCONNECTED";
    this.phase = input.phase;
    this.attempts = attempts;
    this.requestAttempts = attempts;
    // A rejected fetch does not by itself prove that a POST was never dispatched. Callers must opt
    // into replay safety only for a typed failure whose semantics establish that fact.
    this.replaySafe = input.replaySafe === true;
    this.retryable = input.phase === "request" && this.replaySafe && input.retryable;
    this.causeCode = diagnostic.causeCode;
    this.causeName = diagnostic.causeName;
  }
}

export function isCodexTransportError(error: unknown): error is CodexTransportError {
  return error instanceof CodexTransportError;
}

// This symbol is intentionally module-private. A network error's message or code never proves that
// a POST was not delivered; only the native HTTPS lifecycle below may create this proof.
const CODEX_PRE_DISPATCH_TRANSPORT_PROOF = Symbol("omega.codex.pre-dispatch-transport-proof");

/** A native HTTPS failure observed before TLS secureConnect, before application bytes can be sent. */
class CodexPreDispatchTransportError extends Error {
  readonly [CODEX_PRE_DISPATCH_TRANSPORT_PROOF] = true;
  readonly replaySafe = true;

  constructor(cause: unknown) {
    super("Codex HTTPS network connection failed before TLS secure connection.", { cause });
    this.name = "CodexPreDispatchTransportError";
  }
}

function hasCodexPreDispatchTransportProof(error: unknown): boolean {
  return transportErrorChain(error).some((entry) => {
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) return false;
    try {
      return (entry as { readonly [CODEX_PRE_DISPATCH_TRANSPORT_PROOF]?: unknown })[
        CODEX_PRE_DISPATCH_TRANSPORT_PROOF
      ] === true;
    } catch {
      return false;
    }
  });
}

function codexFetchRetryCount(
  explicit: CodexTransportRetryOptions | undefined,
  env: NodeJS.ProcessEnv | undefined
): number {
  if (explicit?.maxRetries !== undefined) {
    return boundedCodexRetryCount(explicit.maxRetries);
  }
  // Compatibility only: new callers should use `codexTransport.maxRetries`. With no explicit env
  // override the inner budget is zero, so a TUI `--max-retries N` means at most N+1 POSTs.
  const configured = env?.OMEGA_CODEX_FETCH_RETRIES;
  return configured === undefined
    ? DEFAULT_CODEX_TRANSPORT_MAX_RETRIES
    : boundedCodexRetryCount(Number.parseInt(configured, 10));
}

function codexForceHttp1(
  explicit: CodexTransportRetryOptions | undefined,
  env: NodeJS.ProcessEnv | undefined
): boolean {
  return explicit?.forceHttp1 ?? (env?.OMEGA_CODEX_FORCE_HTTP1 === "1");
}

function boundedCodexRetryCount(value: number): number {
  return Number.isFinite(value)
    ? Math.max(0, Math.min(MAX_CODEX_TRANSPORT_RETRIES, Math.floor(value)))
    : DEFAULT_CODEX_TRANSPORT_MAX_RETRIES;
}

const REPLAY_SAFE_PRE_DISPATCH_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT",
  "UND_ERR_CONNECT_TIMEOUT"
]);

/** Typed failures that establish no HTTP request bytes could have reached the peer. */
function isProvablyReplaySafeBeforeDispatch(error: unknown): boolean {
  const chain = transportErrorChain(error);
  if (chain.some((entry) => readErrorProperty(entry, "replaySafe") === false)) {
    return false;
  }
  return hasCodexPreDispatchTransportProof(error) || chain.some((entry) => {
    const code = safeErrorCode(entry);
    return code !== undefined && (
      REPLAY_SAFE_PRE_DISPATCH_CODES.has(code) ||
      /^(?:CERT_|DEPTH_|ERR_TLS_CERT_|SELF_SIGNED_CERT_|UNABLE_TO_)/u.test(code)
    );
  });
}

function shouldRetirePooledSession(error: unknown): boolean {
  const text = transportErrorChain(error)
    .map((entry) => `${errorMessage(entry)} ${safeErrorCode(entry) ?? ""}`)
    .join(" ");
  return /ERR_HTTP2_INVALID_SESSION|bad record mac|ssl3_read_bytes|ERR_SSL_[A-Z0-9_/]*BAD_RECORD_MAC/i.test(text);
}

function canRetryOnFreshHttp1BeforeDispatch(error: unknown): boolean {
  const chain = transportErrorChain(error);
  return !chain.some((entry) => readErrorProperty(entry, "replaySafe") === false) &&
    chain.some((entry) => safeErrorCode(entry) === "ERR_HTTP2_INVALID_SESSION");
}

function codexRequestShape(init?: RequestInit): string {
  const body = typeof init?.body === "string" ? init.body : "";
  let inputItems: number | "unknown" = "unknown";
  let tools: number | "unknown" = "unknown";
  let instructionsChars: number | "unknown" = "unknown";
  // Error handling must not amplify an already-large request with an unbounded parse and byte copy.
  if (body.length > 0 && body.length <= 2_000_000) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      inputItems = Array.isArray(parsed["input"]) ? parsed["input"].length : 0;
      tools = Array.isArray(parsed["tools"]) ? parsed["tools"].length : 0;
      instructionsChars = typeof parsed["instructions"] === "string" ? parsed["instructions"].length : 0;
    } catch {
      // Shape diagnostics remain useful even when a non-JSON body reaches this transport.
    }
  }
  const bodyBytes = Buffer.byteLength(body, "utf8");
  return `body_bytes=${bodyBytes} input_items=${inputItems} tools=${tools} instructions_chars=${instructionsChars}`;
}

function withCodexStreamDiagnostics(
  response: Response,
  init: RequestInit | undefined,
  attempts: number,
  onStreamError?: (error: unknown) => void
): Response {
  if (response.body === null) return response;
  const signal = init?.signal ?? undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch (error) {
    throw codexTransportError("stream", error, init, attempts, false);
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        onStreamError?.(error);
        controller.error(isAbortFailure(error, signal)
          ? abortReason(signal, error)
          : codexTransportError("stream", error, init, attempts, false));
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    }
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

function codexTransportError(
  phase: CodexTransportPhase,
  error: unknown,
  init: RequestInit | undefined,
  attempts: number,
  retryable: boolean,
  replaySafe?: boolean
): CodexTransportError {
  return new CodexTransportError({
    phase,
    cause: error,
    ...(init !== undefined ? { requestInit: init } : {}),
    attempts,
    retryable,
    ...(replaySafe !== undefined ? { replaySafe } : {})
  });
}

function codexTransportDiagnostic(error: unknown): CodexTransportDiagnostic {
  const chain = transportErrorChain(error);
  const text = chain.map((entry) => `${errorMessage(entry)} ${safeErrorCode(entry) ?? ""}`).join(" ");
  const causeCode = chain.map(safeErrorCode).find((value): value is string => value !== undefined);
  const causeName = [...chain].reverse().map(safeErrorName).find((value): value is string => value !== undefined);
  const kind = /bad record mac|ssl3_read_bytes/i.test(text) ? "TLS record integrity failure"
    : /econnreset|connection reset/i.test(text) ? "connection reset"
    : /ERR_HTTP2_INVALID_SESSION/i.test(text) ? "invalid HTTP/2 session"
    : /und_err_(?:connect|headers|body)_timeout|etimedout|timed? out/i.test(text) ? "connection timed out"
      : /eai_again|enotfound|\bdns\b/i.test(text) ? "temporary DNS failure"
        : /und_err_socket|terminated|socket/i.test(text) ? "socket terminated"
          : /network/i.test(text) ? "network error"
            : /fetch failed/i.test(text) ? "fetch failed"
              : "transport error";
  return {
    kind,
    ...(causeCode !== undefined ? { causeCode } : {}),
    ...(causeName !== undefined ? { causeName } : {})
  };
}

function transportErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 5 && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    current = readErrorProperty(current, "cause");
  }
  return chain;
}

function readErrorProperty(error: unknown, key: string): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return typeof error === "string" ? error : "unknown transport failure";
}

function safeErrorCode(error: unknown): string | undefined {
  const raw = readErrorProperty(error, "code") ?? readErrorProperty(error, "errno");
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const code = String(raw);
  return regExpTest(/^(?:-?\d{1,10}|E[A-Z0-9_]{1,58}|UND_ERR_[A-Z0-9_]{1,51}|ERR_[A-Z0-9_]{1,55})$/u, code)
    ? code
    : undefined;
}

function safeErrorName(error: unknown): string | undefined {
  const raw = readErrorProperty(error, "name");
  if (typeof raw !== "string") return undefined;
  return regExpTest(/^(?:Error|TypeError|DOMException|AbortError|TimeoutError|ConnectTimeoutError|HeadersTimeoutError|BodyTimeoutError|SocketError|SystemError)$/u, raw)
    ? raw
    : undefined;
}

function isAbortFailure(error: unknown, signal: AbortSignal | undefined): boolean {
  return signalAborted(signal) || readErrorProperty(error, "name") === "AbortError";
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortReason(signal: AbortSignal | undefined, fallback?: unknown): unknown {
  if (signal?.aborted === true && signal.reason !== undefined) return signal.reason;
  if (fallback !== undefined) return fallback;
  return new DOMException("The operation was aborted.", "AbortError");
}

function abortableTransportSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

/** Native HTTP/1 fallback. The request factory is injectable for deterministic lifecycle tests. */
export function codexHttp1Fetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  requestImpl: typeof httpsRequest = httpsRequest
): Promise<Response> {
  return codexHttp1FetchResolved(input, init, requestImpl);
}

async function codexHttp1FetchResolved(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  requestImpl: typeof httpsRequest
): Promise<Response> {
  const url = input instanceof URL
    ? input
    : new URL(typeof input === "string" ? input : input.url);
  if (url.protocol !== "https:") {
    return Promise.reject(new TypeError(`Codex HTTP/1 fallback requires https, received ${url.protocol}`));
  }
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  headers.set("accept-encoding", "identity");
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  // Fetch merges omitted init fields from a Request. The HTTP/1 fallback must do the same, including
  // consuming a Request body before constructing its native request.
  const body = init?.body ?? (input instanceof Request && input.body !== null
    ? await bufferRequestBody(input, signal)
    : undefined);
  if (body !== undefined && body !== null && typeof body !== "string" && !ArrayBuffer.isView(body) && !(body instanceof ArrayBuffer)) {
    return Promise.reject(new TypeError("Codex HTTP/1 fallback received an unsupported request body"));
  }
  if (signalAborted(signal)) throw abortReason(signal);
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let responseBody: Readable | undefined;
    let secureConnectObserved = false;
    let socket: { removeListener?: (event: string, listener: () => void) => unknown } | undefined;
    const onSecureConnect = (): void => {
      secureConnectObserved = true;
    };
    const requestHeaders: Record<string, string> = {};
    headers.forEach((value, name) => {
      requestHeaders[name] = value;
    });
    const request = requestImpl(url, {
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers: requestHeaders,
      agent: false,
    });
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
      socket?.removeListener?.("secureConnect", onSecureConnect);
    };
    const fail = (error: unknown, provePreDispatch = true): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(provePreDispatch && !secureConnectObserved ? new CodexPreDispatchTransportError(error) : error);
    };
    const onAbort = (): void => {
      const reason = abortReason(signal);
      const error = reason instanceof Error ? reason : new Error(String(reason));
      responseBody?.destroy(error);
      fail(reason, false);
      request.destroy(error);
    };
    request.once("socket", (candidate) => {
      if (candidate === null || (typeof candidate !== "object" && typeof candidate !== "function")) return;
      const observable = candidate as {
        readonly secureConnecting?: unknown;
        once?: (event: string, listener: () => void) => unknown;
        removeListener?: (event: string, listener: () => void) => unknown;
      };
      socket = observable;
      // `agent: false` makes this a fresh connection. A socket already past its TLS handshake is
      // nevertheless treated conservatively as dispatched if Node reports it as secure.
      if (observable.secureConnecting === false) {
        secureConnectObserved = true;
        return;
      }
      observable.once?.("secureConnect", onSecureConnect);
    });
    request.once("error", fail);
    request.once("response", (response) => {
      if (settled) return;
      responseBody = response;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      settled = true;
      // Keep cancellation connected through the full SSE body. Removing this listener at headers
      // leaves a stalled HTTP/1 response immune to the provider's request timeout.
      response.once("end", cleanup);
      response.once("close", cleanup);
      response.once("error", cleanup);
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(name, item);
        } else if (value !== undefined) {
          responseHeaders.set(name, String(value));
        }
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status: response.statusCode ?? 500,
        statusText: response.statusMessage ?? "",
        headers: responseHeaders,
      }));
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof body === "string") request.end(body);
    else if (body instanceof ArrayBuffer) request.end(Buffer.from(body));
    else if (body !== undefined && body !== null) request.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
    else request.end();
  });
}

async function bufferRequestBody(request: Request, signal: AbortSignal | undefined): Promise<ArrayBuffer> {
  const body = request.body;
  if (body === null) return new ArrayBuffer(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let onAbort: (() => void) | undefined;
  const aborted = signal === undefined
    ? undefined
    : new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          const reason = abortReason(signal);
          reject(reason);
          void reader.cancel(reason).catch(() => undefined);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });

  try {
    while (true) {
      const next = aborted === undefined
        ? await reader.read()
        : await Promise.race([reader.read(), aborted]);
      if (signalAborted(signal)) throw abortReason(signal);
      if (next.done) break;
      chunks.push(next.value);
      byteLength += next.value.byteLength;
    }
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // An abort can leave the losing read promise pending until stream cancellation settles.
    }
  }

  const buffered = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    buffered.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffered.buffer;
}

export interface CodexHttpSessionFallbackFetchOptions {
  /** Pooled/default transport. Omit in production so the global fetch implementation is used. */
  readonly fetch?: typeof fetch;
  /** Fresh HTTP/1 transport. Required alongside an injected fetch so tests never fall through to the network. */
  readonly http1Fetch?: typeof fetch;
  /** Start on a fresh HTTP/1 connection instead of waiting for the pooled session to fail. */
  readonly forceHttp1?: boolean;
}

/**
 * Keeps Codex OAuth requests on the normal pooled transport until Node reports a poisoned HTTP/2
 * session. Only a typed local invalid-session failure can be retried immediately on a fresh HTTP/1
 * connection. Ambiguous POST failures remain replay-unsafe. A native HTTP/1 failure is replay-safe
 * only when its own lifecycle observed it before TLS secureConnect; the outer controller owns that
 * retry. A failure after headers only marks the pool unusable and propagates.
 */
export function createCodexHttpSessionFallbackFetch(
  options: CodexHttpSessionFallbackFetchOptions = {}
): typeof fetch {
  const pooledFetch = options.fetch ?? fetch;
  const http1Fetch = options.http1Fetch ?? (options.fetch === undefined ? codexHttp1Fetch : undefined);
  let preferFreshHttp1 = options.forceHttp1 === true;

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signalAborted(signal)) throw abortReason(signal);
    // A pooled fetch can consume a Request body before reporting a typed pre-dispatch HTTP/2
    // session failure. Keep a clone for the only replay path so HTTP/1 receives an intact body.
    const http1ReplayInput = input instanceof Request && input.body !== null ? input.clone() : input;
    let attempts = 1;
    let response: Response;
    const useFreshHttp1 = preferFreshHttp1 && http1Fetch !== undefined;
    try {
      response = await (useFreshHttp1 ? http1Fetch : pooledFetch)(input, init);
    } catch (error) {
      if (isAbortFailure(error, signal)) throw abortReason(signal, error);
      if (!useFreshHttp1 && http1Fetch !== undefined && shouldRetirePooledSession(error)) {
        preferFreshHttp1 = true;
        // An invalid local HTTP/2 session cannot dispatch a request. TLS record failures are
        // ambiguous and must fail this call; only subsequent calls use the fresh connection.
        if (!canRetryOnFreshHttp1BeforeDispatch(error)) {
          throw codexTransportError("request", error, init, attempts, false, false);
        }
        if (signalAborted(signal)) throw abortReason(signal, error);
        attempts += 1;
        try {
          response = await http1Fetch(http1ReplayInput, init);
        } catch (fallbackError) {
          if (isAbortFailure(fallbackError, signal)) throw abortReason(signal, fallbackError);
          const replaySafe = isProvablyReplaySafeBeforeDispatch(fallbackError);
          throw codexTransportError("request", fallbackError, init, attempts, replaySafe, replaySafe);
        }
      } else {
        const replaySafe = isProvablyReplaySafeBeforeDispatch(error) ||
          (!useFreshHttp1 && canRetryOnFreshHttp1BeforeDispatch(error));
        throw codexTransportError("request", error, init, attempts, replaySafe, replaySafe);
      }
    }

    return withCodexStreamDiagnostics(response, init, attempts, (error) => {
      if (http1Fetch !== undefined && shouldRetirePooledSession(error)) {
        preferFreshHttp1 = true;
      }
    });
  }) as typeof fetch;
}

export interface ResolveConnectBackendOptions {
  readonly vendor: ConnectVendor;
  readonly model?: string;
  readonly store?: OmegaConnectStore;
  readonly env?: NodeJS.ProcessEnv;
  /** Injected for tests; defaults to global fetch. */
  readonly fetch?: typeof fetch; /** The wall-clock limit of each model call (`totalTimeoutMs`); the chat passes its client default. */ readonly totalTimeoutMs?: number;
  /** The first streamed answer byte limit; local routes otherwise use the longer route default. */
  readonly firstByteTimeoutMs?: number;
  /** The silence limit between streamed answer bytes; local routes otherwise use the longer route default. */
  readonly streamIdleTimeoutMs?: number;
  /** Explicit Codex OAuth pre-header retry controls. Omitted means no nested transport replay. */
  readonly codexTransport?: CodexTransportRetryOptions;
  /** @deprecated Not read: only the Anthropic OAuth route used it, and Connect sends no Claude token. */
  readonly onUnauthorized?: () => Promise<void> | void;
  /** Require the stored OpenAI OAuth session to name the ChatGPT account sent on Codex requests. */
  readonly requireChatGptAccountBinding?: boolean;
  /** Project a supported non-secret stored principal for trusted identity composition. */
  readonly includeCredentialPrincipal?: boolean;
}

/**
 * A principal asserted by provider-specific, non-secret credential metadata.
 *
 * This deliberately excludes API keys, tokens, token fingerprints, and arbitrary metadata keys.
 * Absence means the credential principal is not verifiable.
 */
export interface ConnectCredentialPrincipal {
  readonly kind: "openai-chatgpt-account";
  readonly id: string;
  readonly source: "stored-metadata";
}

/** The outcome of resolving a backend: a usable provider, or a typed reason it could not be built. */
export type ConnectBackendResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly authMode: ConnectCredential["authMode"];
      readonly source: "store" | "env" | "key-file" | "local";
      readonly model: string;
      /** Present only when trusted, non-secret stored metadata identifies the credential principal. */
      readonly principal?: ConnectCredentialPrincipal;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolve a chat model backend for a vendor. Credential precedence (live-audited defect,
 * a 2026-08-05 live society audit, "Defect 0" — a DEAD stored apiKey in
 * connect.json shadowed a working `~/.omega/openrouter.key` and every chat turn 401'd
 * "User not found"):
 *   1. a stored OAUTH credential — refresh tokens / account binding that env vars and key files
 *      cannot express, so it keeps top precedence unchanged;
 *   2. the vendor's api-key ENV VAR (the explicit this-process choice);
 *   3. the zero-setup KEY FILE `<omega home>/<vendor>.key` (see `./key-file.ts`);
 *   4. a stored API KEY from connect.json (`omega login`) — a copy that may be stale, so 2 and 3 win over it;
 *   5. an account in providers.json (`omega providers add`), default first, then a sign-in in auth.json;
 *   6. a keyless local server (Ollama / LM Studio).
 * Returns a typed failure (never throws) so the chat loop can present a clear "run `omega setup`"
 * message instead of crashing. Reused OpenAI subscription OAuth is synchronized read-only from
 * Codex before the ChatGPT-account provider is constructed.
 */
export async function resolveConnectBackend(
  options: ResolveConnectBackendOptions
): Promise<ConnectBackendResolution> {
  const env = options.env ?? process.env;
  const vendor = options.vendor;
  // An EXPLICIT choice (a --model / picker value, or the vendor's OMEGA_*_MODEL env) always wins;
  // only in its ABSENCE does the default depend on how the vendor is authenticated (below).
  const modelEnv = vendor === "vertex" ? "OMEGA_AGENT_LOOP_MODEL" : MODEL_ENV[vendor];
  const explicitModel = options.model ?? (modelEnv !== undefined ? env[modelEnv]?.trim() || undefined : undefined);

  const store = options.store ?? new OmegaConnectStore({ env });
  const config = await store.load();
  const stored = await synchronizeReusedCredential({
    vendor,
    config,
    store,
    ...(options.env !== undefined ? { env: options.env } : {})
  });
  const storedUsable = stored;

  // Codex ChatGPT-account (openai + oauth) rejects the standard `gpt-4o` default — pick the Codex
  // default instead when the caller didn't ask for a specific model. Every other path keeps the
  // vendor's api-key default. Canonicalize a model-NAME shorthand (M7): `/model opus` →
  // `claude-opus-4-8`; canonical ids and unknown strings pass through untouched.
  // Only the OAuth default model is read here. A vendor whose OAuth endpoints need more input (the
  // Snowflake account) has no default to offer yet; the credential check below explains what is missing.
  let configuredOAuthForModel: ReturnType<typeof resolveOAuthProviderConfig> | undefined;
  try {
    configuredOAuthForModel = resolveOAuthProviderConfig(vendor, {
      env,
      ...(storedUsable?.meta?.oauthClientId !== undefined ? { clientId: storedUsable.meta.oauthClientId } : {}),
      ...(storedUsable?.meta?.oauthAuthorizeUrl !== undefined && storedUsable.meta.oauthTokenUrl !== undefined
        ? {
            oauthEndpoints: {
              authorizeUrl: storedUsable.meta.oauthAuthorizeUrl,
              tokenUrl: storedUsable.meta.oauthTokenUrl,
              ...(storedUsable.meta.oauthDeviceAuthorizationUrl !== undefined
                ? { deviceAuthorizationUrl: storedUsable.meta.oauthDeviceAuthorizationUrl }
                : {})
            }
          }
        : {})
    });
  } catch {
    configuredOAuthForModel = undefined;
  }
  const model = canonicalizeModelAlias(
    vendor,
    explicitModel ?? configuredOAuthForModel?.defaultModel ?? defaultModelForVendor(vendor, storedUsable?.authMode)
  );

  if (vendor === "vertex") {
    const storedVertex = storedUsable?.authMode === "oauth" ? storedUsable : undefined;
    const resolved = storedVertex === undefined
      ? await resolveGoogleAdcCredential({ env, ...(options.fetch !== undefined ? { fetch: options.fetch } : {}) })
      : {
          ok: true as const,
          path: storedVertex.meta?.adcPath ?? "",
          token: {
            accessToken: storedVertex.secret.reveal(),
            expiresAt: storedVertex.expiresAt ?? 0
          },
          projectId: storedVertex.meta?.projectId
        };
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    const project = env.GOOGLE_CLOUD_PROJECT?.trim() || resolved.projectId;
    if (!project) return { ok: false, reason: "Vertex needs a Google Cloud project; set GOOGLE_CLOUD_PROJECT or gcloud config set project <id>." };
    const tokenSource = createGoogleAdcTokenSource({
      env,
      ...(resolved.path.length > 0 ? { adcPath: resolved.path } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(storedVertex?.refreshToken !== undefined ? { refreshToken: storedVertex.refreshToken.reveal() } : {}),
      initialAccessToken: resolved.token.accessToken,
      initialExpiresAt: resolved.token.expiresAt
    });
    const provider = createVertexGeminiStreamingProvider({
      model,
      project,
      location: env.GOOGLE_CLOUD_LOCATION?.trim() || "global",
      tokenSource,
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
    });
    return { ok: true, provider, authMode: "oauth", source: "store", model };
  }

  // Connect is the common construction path for bare `--backend`, `/model`, daemon, auth-probe and
  // web-command providers. Stamp the route HERE, once, so none of those callers inherit a transport
  // class's optimistic media declarations. The catalog loader is disk-only and falls back to the
  // builtin registry; an absent model therefore resolves with unknown media gates and fails closed.
  const routeRegistry = (await catalogBackedRegistry({ env, cacheDir: store.dir })).registry;

  // Config-declared OAuth providers are intentionally not added to the built-in vendor table.
  // Their OAuth token still needs the same refresh-on-expiry / refresh-on-401 behavior, so the
  // direct Connect path handles a stored OAuth credential before capability-registry routing.
  const configuredOAuth = CONNECT_VENDORS.includes(vendor) ? undefined : resolveOAuthProviderConfig(vendor, {
    env,
    ...(storedUsable?.meta?.oauthClientId !== undefined ? { clientId: storedUsable.meta.oauthClientId } : {}),
    ...(storedUsable?.meta?.oauthAuthorizeUrl !== undefined && storedUsable.meta.oauthTokenUrl !== undefined
      ? {
          oauthEndpoints: {
            authorizeUrl: storedUsable.meta.oauthAuthorizeUrl,
            tokenUrl: storedUsable.meta.oauthTokenUrl,
            ...(storedUsable.meta.oauthDeviceAuthorizationUrl !== undefined
              ? { deviceAuthorizationUrl: storedUsable.meta.oauthDeviceAuthorizationUrl }
              : {})
          }
        }
      : {})
  });
  if (configuredOAuth !== undefined && !CONNECT_VENDORS.includes(vendor)) {
    if (storedUsable?.authMode !== "oauth") {
      return { ok: false, reason: `No ${vendor} OAuth credential found. Run \`omega auth login --provider ${vendor} --oauth\`.` };
    }
    const tokenManager = createOAuthTokenManager(vendor, storedUsable, options);
    const baseFetch = options.fetch ?? fetch;
    const oauthFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal ?? undefined;
      await tokenManager.ensureFresh(signal);
      const send = async (token: string): Promise<Response> => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${token}`);
        return await baseFetch(input, { ...(init ?? {}), headers });
      };
      const attempted = tokenManager.getToken();
      const response = await send(attempted);
      return response.status === 401 && await tokenManager.refreshOnUnauthorized(attempted, signal)
        ? await send(tokenManager.getToken())
        : response;
    }) as typeof fetch;
    const provider = new ChatCompletionsCompatibleProvider({
      id: model,
      model,
      baseUrl: configuredOAuth.inferenceBaseUrl ?? "",
      apiKey: "omega-managed-oauth",
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
      fetch: oauthFetch
    });
    return { ok: true, provider, authMode: "oauth", source: "store", model };
  }

  const routeAwareProvider = (credential: ConnectCredential):
    | { readonly ok: true; readonly provider: ModelProvider }
    | { readonly ok: false; readonly reason: string } => {
    const registryVendor = vendor === "openai-chatgpt" ? "openai" : vendor;
    const providerId = routeRegistry.providerId(registryVendor);
    const providerDescriptor = providerId === undefined ? undefined : routeRegistry.provider(providerId);
    if (providerId === undefined || providerDescriptor === undefined) {
      return { ok: false, reason: `No capability registry entry exists for Connect vendor "${vendor}".` };
    }

    const authMethod = credential.authMode === "oauth" ? "oauth" : "api-key";
    const matchingEndpoints = routeRegistry
      .listEndpoints(providerId)
      .filter((endpoint: { readonly authMethods: readonly string[] }) => endpoint.authMethods.includes(authMethod));
    const endpoint = matchingEndpoints.length === 1
      ? matchingEndpoints[0]
      : matchingEndpoints.find((candidate: { readonly id: string }) => candidate.id === providerDescriptor.defaultEndpointId);
    if (endpoint === undefined) {
      return {
        ok: false,
        reason: `No ${providerId} capability route accepts ${authMethod} authentication.`
      };
    }

    // Capability stamping must not become a second model-allowlist policy. Existing Connect callers
    // intentionally attempt unlisted/deprecated explicit ids and let their owning surface decide how
    // to report them. The route still resolves conservatively: absent model facts remain `unknown`.
    const resolved = routeRegistry.resolveRoute({
      ref: { providerId, endpointId: endpoint.id, modelId: model },
      allowUnlistedModel: true,
      allowDeprecated: true
    });
    if (!resolved.ok) {
      return { ok: false, reason: `Could not resolve capabilities for ${providerId}/${model}: ${resolved.message}` };
    }
    const built = buildProvider(vendor, credential, model, options, resolved.route.capabilities);
    const providerReported = providerListedLimits(vendor, model);
    // Provider account/server metadata is the most specific live fact, while the route registry remains
    // the offline fallback. Keep the narrower value if a provider reports a partial limit set.
    const liveLimits = providerReported === undefined
      ? built.limits ?? {}
      : { ...(built.limits ?? {}), ...providerReported };
    // The stamp replaces the provider's limits with the route's. For a model the registry does not list
    // under this vendor (OpenRouter's `google/gemini-3.5-flash` with no catalog cache) the route's are
    // empty, which erased what the provider read from the model's own catalog entry and left a hard
    // budget's calls at max_tokens 1,024. Meet the two instead: the narrower declared limit wins.
    return {
      ok: true,
      provider: withRouteIdentity(built, {
        ...resolved.route,
        limits: meetLimits(liveLimits, resolved.route.limits)
      }, undefined, authMethod) // an OAuth route is plan-billed: omega chat gives its turns no USD figure
    };
  };

  /** Every credential source converges here before a provider leaves Connect. */
  const credentialResolution = (
    credential: ConnectCredential,
    source: "store" | "env" | "key-file" | "local"
  ): ConnectBackendResolution => {
    if (
      options.requireChatGptAccountBinding === true &&
      (vendor === "openai" || vendor === "openai-chatgpt") &&
      credential.authMode === "oauth" &&
      !credential.meta?.chatgptAccountId?.trim()
    ) {
      return {
        ok: false,
        reason: "The stored OpenAI OAuth session is missing its ChatGPT account binding. Run `omega login openai` again."
      };
    }
    const routed = routeAwareProvider(credential);
    if (!routed.ok) return routed;
    const principal = options.includeCredentialPrincipal === true
      ? credentialPrincipal(vendor, credential)
      : undefined;
    return {
      ok: true,
      provider: routed.provider,
      authMode: credential.authMode,
      source,
      model,
      ...(principal !== undefined ? { principal } : {})
    };
  };

  // Tier 1: stored OAUTH (see the precedence note on the docstring above).
  // When an explicit OPENAI_BASE_URL + OPENAI_API_KEY override is active, honor it instead of
  // routing traffic to chatgpt.com/backend-api/codex via stored OAuth.
  const explicitOpenAiBaseUrlOverride =
    (vendor === "openai" || vendor === "openai-chatgpt") &&
    Boolean(env.OPENAI_BASE_URL?.trim()) &&
    Boolean(API_KEY_ENV[vendor] !== undefined && env[API_KEY_ENV[vendor]]?.trim());
  if (storedUsable !== undefined && storedUsable.authMode === "oauth" && !explicitOpenAiBaseUrlOverride) {
    return credentialResolution(storedUsable, "store");
  }

  // Tier 2: a bare API key in the environment (Mode C, no setup needed).
  // Honors vendor env aliases too (e.g. ANTHROPIC_AUTH_TOKEN alongside ANTHROPIC_API_KEY).
  const envKeyEntry = vendorEnvApiKey(vendor, env);
  const envKey = envKeyEntry?.value;
  if (envKey) {
    const credential: ConnectCredential = {
      vendor,
      authMode: "apiKey",
      secret: new RedactedSecret(envKey, `${vendor}-apiKey-env`),
      source: "manual"
    };
    return credentialResolution(credential, "env");
  }

  // Tier 3: the zero-setup key file (`<store dir>/<vendor>.key`). Read from the store's own dir so
  // OMEGA_HOME / OMEGA_PROFILE scoping — and test isolation — match connect.json exactly.
  const fileKey = await readProviderKeyFile(store.dir, vendor, VENDOR_PROFILES[vendor]?.aliases ?? []);
  if (fileKey !== undefined) {
    const credential: ConnectCredential = {
      vendor,
      authMode: "apiKey",
      secret: new RedactedSecret(fileKey, `${vendor}-apiKey-key-file`),
      source: "manual"
    };
    return credentialResolution(credential, "key-file");
  }

  // Tier 4: a stored API KEY (`omega login`). Below env/key-file on purpose: a dead persisted key must not
  // shadow the working runtime-set sources. The key the person signed in with is the one sent.
  if (storedUsable !== undefined) {
    return credentialResolution(storedUsable, "store");
  }

  // Tier 4b: accounts stored via `omega providers add <vendor>` in providers.json (v2 provider store)
  // or `omega login --provider <vendor>` in auth.json. Build every usable account in default-first
  // order so a quota response can move the request to the next key without another /login.
  try {
    const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
      ? new OmegaProviderStore({ env })
      : new OmegaProviderStore({ env, ...(options.store !== undefined ? { dir: store.dir } : {}) });
    const configuredAccounts = await providerStore.accountsFor(vendor);
    // Rotate only between accounts billed the same way as the default (its sign-in, or its key), even while the
    // default is cooling down: a plan sign-in that runs out never moves the turn onto a metered key, or back.
    const defaultMethod = configuredAccounts.find((account) => account.status === "active" || account.status === "unverified")?.authMethod;
    const accounts = quotaAccountsToTry(configuredAccounts.filter((account) => account.authMethod === defaultMethod));
    const candidates: Array<{ readonly account: (typeof accounts)[number]; readonly provider: ModelProvider; readonly authMode: ConnectCredential["authMode"] }> = [];
    const expectedSecrets = new Map<string, { readonly kind: "api-key" | "oauth"; readonly secret: string }>();
    for (const account of accounts) {
      const material = await providerStore.resolveSecret(account.id);
      let credential: ConnectCredential | undefined;
      if (material?.kind === "api-key") {
        const rawKey = material.secret.reveal().trim();
        if (rawKey.length > 0) {
          expectedSecrets.set(account.id, { kind: "api-key", secret: rawKey });
          credential = {
            vendor,
            authMode: "apiKey",
            secret: new RedactedSecret(rawKey, `${vendor}-providers-v2`),
            source: "manual"
          };
        }
      }
      if (material?.kind === "oauth") {
        const rawAccess = material.access.reveal().trim();
        if (rawAccess.length > 0) {
          expectedSecrets.set(account.id, { kind: "oauth", secret: rawAccess });
          credential = {
            vendor,
            authMode: "oauth",
            secret: new RedactedSecret(rawAccess, `${vendor}-providers-v2-oauth`),
            source: "login",
            ...(material.refresh !== undefined ? { refreshToken: material.refresh } : {}),
            ...(material.expiresAt !== undefined ? { expiresAt: material.expiresAt } : {})
          };
          // A refresh rotates the tokens in providers.json, so the next launch does not spend a refresh token
          // the provider has already rotated. Another process that rotated them first wins.
          rotatedOAuthPersisters.set(credential, async (expected, next) => {
            const stored = await providerStore.resolveSecret(account.id);
            if (stored?.kind !== "oauth" || stored.refresh?.reveal() !== expected.refreshToken?.reveal()) return;
            await providerStore.replaceSecret(account.id, {
              kind: "oauth",
              access: next.secret,
              ...(next.refreshToken !== undefined ? { refresh: next.refreshToken } : {}),
              ...(next.expiresAt !== undefined ? { expiresAt: next.expiresAt } : {})
            });
            expectedSecrets.set(account.id, { kind: "oauth", secret: next.secret.reveal().trim() });
          });
        }
      }
      if (credential === undefined) continue;
      const resolved = credentialResolution(credential, "store");
      if (resolved.ok) candidates.push({ account, provider: resolved.provider, authMode: resolved.authMode });
    }
    if (candidates.length > 0) {
      // The same rule on the credentials actually built, so no account can change who pays without the person choosing it.
      const primaryAuthMode = candidates[0]!.authMode;
      const provider = withQuotaAccountFallback({
        candidates: candidates.filter((candidate) => candidate.authMode === primaryAuthMode),
        markExhausted: async (accountId, until) => { await providerStore.markQuotaExhausted(accountId, until); },
        verifyCredential: async (accountId) => {
          const expected = expectedSecrets.get(accountId);
          if (expected === undefined) return false;
          const storedAccount = await providerStore.account(accountId).catch(() => undefined);
          if (storedAccount === undefined || storedAccount.status === "revoked") return false;
          const current = await providerStore.resolveSecret(accountId).catch(() => undefined);
          if (current === undefined || current.kind !== expected.kind) return false;
          const currentSecret =
            current.kind === "api-key" ? current.secret.reveal().trim() : current.access.reveal().trim();
          return currentSecret.length > 0 && currentSecret === expected.secret;
        },
      });
      return { ok: true, provider, authMode: primaryAuthMode, source: "store", model };
    }
  } catch {
    // Best-effort fallback; continue to keyring / local / refusal.
  }

  try {
    const keyring = loadAuthKeyring(env);
    const entry = keyring.providers[vendor as keyof typeof keyring.providers];
    const token = entry?.accessToken?.trim();
    const authMode = entry?.authMethod?.includes("oauth") ? "oauth" : "apiKey";
    const expiresAt = authMode === "oauth" ? parseOAuthExpiry(entry?.expiresAt) : undefined;
    const refreshToken = authMode === "oauth" ? entry?.refreshToken?.trim() : undefined;
    if (token && token.length > 0) {
      const credential: ConnectCredential = {
        vendor,
        authMode,
        secret: new RedactedSecret(token, `${vendor}-auth-keyring`),
        source: "login",
        ...(refreshToken !== undefined && refreshToken.length > 0
          ? { refreshToken: new RedactedSecret(refreshToken, `${vendor}-auth-keyring-refresh`) }
          : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(authMode === "oauth" && entry?.clientId !== undefined ? { meta: { oauthClientId: entry.clientId } } : {})
      };
      if (authMode === "oauth") {
        // Write a refresh's rotated tokens back to auth.json, unless another process already replaced the one read.
        rotatedOAuthPersisters.set(credential, async (expected, next) => {
          const current = loadAuthKeyring(env).providers[vendor as keyof typeof keyring.providers];
          if (current === undefined || current.refreshToken?.trim() !== expected.refreshToken?.reveal()) return;
          const { connectedAt: _connectedAt, updatedAt: _updatedAt, ...kept } = current;
          saveProviderCredential({
            ...kept,
            accessToken: next.secret.reveal(),
            ...(next.refreshToken !== undefined ? { refreshToken: next.refreshToken.reveal() } : {}),
            ...(next.expiresAt !== undefined ? { expiresAt: new Date(next.expiresAt).toISOString() } : {}),
            setActive: false
          }, env);
        });
      }
      return credentialResolution(credential, "store");
    }
  } catch {
    // Best-effort fallback.
  }

  // Tier 5 — LOCAL keyless server (Ollama / LM Studio): no key is required. Resolve with a placeholder token
  // (the local server ignores it) so a running local model works with zero setup. A non-running
  // server surfaces at request time as a connection error, not here — resolution is credential-only.
  if (VENDOR_PROFILES[vendor]?.keyless === true) {
    const credential: ConnectCredential = {
      vendor,
      authMode: "apiKey",
      secret: new RedactedSecret(envKey && envKey.length > 0 ? envKey : "local", `${vendor}-local`),
      source: "manual"
    };
    return credentialResolution(credential, "local");
  }

  return {
    ok: false,
    reason:
      `No ${vendor} credential found. Run \`omega setup\` for guided setup, \`omega login ${vendor} --api-key\`, ` +
      `set ${API_KEY_ENV[vendor]}, or drop the key in ${store.dir}/${vendor}.key.`
  };
}

/** @deprecated Retained for compatibility with legacy status/help callers; OAuth credentials are now supported. */
export const UNUSED_CLAUDE_TOKEN_REASON = "Anthropic OAuth credentials are supported through native subscription OAuth.";

const MAX_CONNECT_PRINCIPAL_BYTES = 1_024;

function credentialPrincipal(
  vendor: ConnectVendor,
  credential: ConnectCredential
): ConnectCredentialPrincipal | undefined {
  if ((vendor !== "openai" && vendor !== "openai-chatgpt") || credential.authMode !== "oauth") {
    return undefined;
  }
  const id = credential.meta?.chatgptAccountId;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id !== id.trim() ||
    Buffer.byteLength(id, "utf8") > MAX_CONNECT_PRINCIPAL_BYTES ||
    /[\u0000-\u001f\u007f]/u.test(id)
  ) {
    return undefined;
  }
  return Object.freeze({
    kind: "openai-chatgpt-account",
    id,
    source: "stored-metadata"
  });
}

/** Build the concrete ModelProvider for a resolved credential. */
/**
 * The chat-completions endpoint of an OpenAI-compatible vendor. Ollama's follows `OLLAMA_HOST` (the variable
 * Ollama itself reads: `host:port`, or a URL, with or without `/v1`), so a container or another machine can
 * reach a model server that is not on localhost; every other vendor, and Ollama with the variable unset or
 * blank, keeps the profile's address.
 */
function vendorBaseUrl(
  vendor: ConnectVendor,
  profile: VendorProfile,
  env: NodeJS.ProcessEnv,
  credential?: ConnectCredential
): string {
  // Read the same way for `--model ollama/<model>` (providers/resolve-selection.ts): connect/ollama-host.ts.
  if (vendor === "ollama") {
    return ollamaHostBaseUrl(env) ?? profile.baseUrl ?? "";
  }
  if (vendor === "snowflake-cortex") {
    const rawAccount = credential?.meta?.snowflakeAccount?.trim() || env["SNOWFLAKE_ACCOUNT"]?.trim();
    const account = normalizeSnowflakeAccount(rawAccount);
    return (profile.baseUrl ?? "").replace("${SNOWFLAKE_ACCOUNT}", account);
  }
  if (vendor === "github-copilot") {
    const enterpriseHost = credential?.meta?.enterpriseHost?.trim() || env["GH_HOST"]?.trim();
    if (enterpriseHost) {
      try {
        const normalized = normalizeEnterpriseHost(enterpriseHost);
        if (normalized !== undefined) {
          return `https://copilot-api.${normalized.host}`;
        }
      } catch {
        // Ignore malformed GH_HOST overrides and fall back to the default endpoint.
      }
    }
  }
  return profile.baseUrl ?? "";
}

/** Proactive refresh window (60 seconds before expiry). */
const OAUTH_PROACTIVE_REFRESH_LEEWAY_MS = 60_000;

function parseOAuthExpiry(expiresAt: string | undefined): number | undefined {
  if (expiresAt === undefined) return undefined;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Shared automatic OAuth token manager for Anthropic and OpenAI-compatible OAuth providers
 * (`anthropic`, `github-copilot`, `xai`, `google`). Handles proactive expiry refresh and
 * deduplicated 401 refresh-and-retry, persisting rotated tokens atomically (`0600`).
 */
type RotatedOAuthExpected = Parameters<OmegaConnectStore["compareAndSetOAuthCredential"]>[1];

/**
 * Where a refreshed OAuth credential is written back, by the store it was read from (providers.json, auth.json).
 * A credential with no entry came from connect.json.
 */
const rotatedOAuthPersisters = new WeakMap<
  ConnectCredential,
  (expected: RotatedOAuthExpected, next: ConnectCredential) => Promise<void>
>();

async function persistRotatedOAuthCredential(
  store: OmegaConnectStore,
  credential: ConnectCredential,
  expected: RotatedOAuthExpected,
  next: ConnectCredential
): Promise<void> {
  const persist = rotatedOAuthPersisters.get(credential);
  if (persist !== undefined) await persist(expected, next);
  else await store.compareAndSetOAuthCredential(credential.vendor, expected, next);
}

function createOAuthTokenManager(
  vendor: ConnectVendor,
  credential: ConnectCredential,
  options: ResolveConnectBackendOptions
): {
  readonly getToken: () => string;
  readonly ensureFresh: (signal?: AbortSignal) => Promise<void>;
  readonly refreshOnUnauthorized: (failedToken?: string, signal?: AbortSignal) => Promise<boolean>;
} {
  let accessToken = credential.secret.reveal();
  let refreshToken = credential.refreshToken;
  let expiresAt = credential.expiresAt;
  const env = options.env ?? process.env;
  const oauthCfg = resolveOAuthProviderConfig(vendor, {
    env,
    // Refresh with the client ID and discovered endpoints the login used; the token belongs to that client.
    ...(credential.meta?.oauthClientId !== undefined ? { clientId: credential.meta.oauthClientId } : {}),
    ...(credential.meta?.oauthAuthorizeUrl !== undefined && credential.meta.oauthTokenUrl !== undefined
      ? {
          oauthEndpoints: {
            authorizeUrl: credential.meta.oauthAuthorizeUrl,
            tokenUrl: credential.meta.oauthTokenUrl,
            ...(credential.meta.oauthDeviceAuthorizationUrl !== undefined
              ? { deviceAuthorizationUrl: credential.meta.oauthDeviceAuthorizationUrl }
              : {})
          }
        }
      : {}),
    ...(credential.meta?.enterpriseHost !== undefined
      ? { enterpriseUrl: credential.meta.enterpriseHost }
      : credential.meta?.gitlabInstanceUrl !== undefined
        ? { enterpriseUrl: credential.meta.gitlabInstanceUrl }
        : {}),
    ...(credential.meta?.snowflakeAccount !== undefined ? { account: credential.meta.snowflakeAccount } : {})
  });
  const fetchImpl = options.fetch ?? fetch;
  const store = options.store ?? new OmegaConnectStore({ env });
  let inFlight: Promise<boolean> | undefined;

  const doRefresh = async (signal?: AbortSignal): Promise<boolean> => {
    const currentAccess = accessToken;
    const currentRefresh = refreshToken;
    if (currentRefresh === undefined || oauthCfg === undefined) {
      return false;
    }
    try {
      const rotated = await refreshTokens({
        provider: oauthCfg,
        refreshToken: currentRefresh.reveal(),
        fetch: fetchImpl,
        now: () => Date.now(),
        ...(signal !== undefined ? { signal } : {})
      });
      accessToken = rotated.accessToken.reveal();
      refreshToken = rotated.refreshToken ?? currentRefresh;
      expiresAt = rotated.expiresAt ?? expiresAt;
      try {
        await persistRotatedOAuthCredential(
          store,
          credential,
          {
            accessToken: new RedactedSecret(currentAccess, `${vendor}-oauth`),
            refreshToken: currentRefresh
          },
          {
            vendor,
            authMode: "oauth",
            secret: rotated.accessToken,
            refreshToken,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(credential.source !== undefined ? { source: credential.source } : {}),
            ...(credential.meta !== undefined ? { meta: credential.meta } : {})
          }
        );
      } catch {
        // The refreshed in-memory token remains usable for this process.
      }
      return true;
    } catch {
      return false;
    }
  };

  const runDeduplicated = async (signal?: AbortSignal): Promise<boolean> => {
    if (inFlight === undefined) {
      inFlight = doRefresh(signal).finally(() => {
        inFlight = undefined;
      });
    }
    return await inFlight;
  };

  return {
    getToken: () => accessToken,
    ensureFresh: async (signal?: AbortSignal) => {
      if (
        refreshToken !== undefined &&
        expiresAt !== undefined &&
        Date.now() >= expiresAt - OAUTH_PROACTIVE_REFRESH_LEEWAY_MS
      ) {
        await runDeduplicated(signal);
      }
    },
    refreshOnUnauthorized: async (failedToken?: string, signal?: AbortSignal) => {
      if (failedToken !== undefined && accessToken !== failedToken) {
        return true;
      }
      return await runDeduplicated(signal);
    }
  };
}

function buildProvider(
  vendor: ConnectVendor,
  credential: ConnectCredential,
  model: string,
  options: ResolveConnectBackendOptions,
  routeCapabilities: ModelCapabilitySet
): ModelProvider {
  // The provider id IS the agent's routing key: the runtime resolves `agent.spec.model` against the
  // registered provider id. The managed Anthropic Sonnet 5 route is vendor-qualified; existing
  // Connect backend/model pairs retain their bare-model identities.
  const profile = VENDOR_PROFILES[vendor] ?? {
    label: vendor,
    defaultModel: "default",
    apiKeyEnv: "",
    modelEnv: "",
    kind: "openai-compatible" as const,
    baseUrl: ""
  };
  if (vendor === "azure") {
    const env = options.env ?? process.env;
    const endpoint = env.AZURE_OPENAI_ENDPOINT?.trim() || (() => {
      const resource = credential.meta?.resourceName?.trim() || env.AZURE_OPENAI_RESOURCE?.trim() || env.AZURE_OPENAI_RESOURCE_NAME?.trim();
      if (!resource) return undefined;
      if (!AZURE_RESOURCE_PATTERN.test(resource)) {
        throw new Error(`Invalid Azure OpenAI resource name "${resource}": must contain only letters, digits, and hyphens.`);
      }
      return `https://${resource}.openai.azure.com`;
    })();
    if (!endpoint) {
      throw new Error("Azure OpenAI needs AZURE_OPENAI_ENDPOINT or AZURE_OPENAI_RESOURCE (the resource name).");
    }
    const apiVersion = env.AZURE_OPENAI_API_VERSION?.trim();
    const azureOptions = {
      id: model,
      endpoint,
      deployment: model,
      ...(apiVersion !== undefined && apiVersion.length > 0 ? { apiVersion } : {}),
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
    };
    if (credential.authMode === "oauth") {
      return createAzureOpenAIProvider({
        ...azureOptions,
        token: async () => (await readAzureCliToken({
          env,
          ...(credential.meta?.resourceName !== undefined ? { resourceName: credential.meta.resourceName } : {})
        })).accessToken.reveal()
      });
    }
    return createAzureOpenAIProvider({ ...azureOptions, apiKey: credential.secret.reveal() });
  }
  if (profile.kind === "anthropic") {
    // Honor ANTHROPIC_BASE_URL (for proxies, LiteLLM, CLIProxy, local relays) so private proxy keys
    // never leak upstream to public https://api.anthropic.com.
    const customAnthropicBaseUrl = anthropicBaseUrlFromEnv(options.env ?? process.env);
    const oauth = credential.authMode === "oauth";
    const tokenManager = oauth ? createOAuthTokenManager(vendor, credential, options) : undefined;
    const apiKey = credential.secret.reveal();
    return new AnthropicMessagesProvider({
      id: model === "claude-sonnet-5" ? `${vendor}:${model}` : model,
      model,
      authMode: oauth ? "oauth" : "apiKey",
      token: async () => {
        if (tokenManager !== undefined) await tokenManager.ensureFresh();
        return tokenManager?.getToken() ?? apiKey;
      },
      ...(oauth ? { onUnauthorized: async () => { await tokenManager?.refreshOnUnauthorized(); } } : {}),
      ...(oauth ? { betas: [ANTHROPIC_OAUTH_BETA] } : {}),
      ...(customAnthropicBaseUrl !== undefined ? { baseUrl: customAnthropicBaseUrl } : {}),
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
    });
  }
  if (profile.kind === "openai-responses") {
    if (credential.authMode === "oauth") {
      let accessToken = credential.secret.reveal();
      let refreshToken = credential.refreshToken;
      let accountId = credential.meta?.chatgptAccountId?.trim();
      const oauthCfg = resolveOAuthProviderConfig(vendor, {
        env: options.env ?? process.env,
        ...(credential.meta?.oauthClientId !== undefined ? { clientId: credential.meta.oauthClientId } : {}),
        ...(credential.meta?.oauthAuthorizeUrl !== undefined && credential.meta.oauthTokenUrl !== undefined
          ? {
              oauthEndpoints: {
                authorizeUrl: credential.meta.oauthAuthorizeUrl,
                tokenUrl: credential.meta.oauthTokenUrl,
                ...(credential.meta.oauthDeviceAuthorizationUrl !== undefined
                  ? { deviceAuthorizationUrl: credential.meta.oauthDeviceAuthorizationUrl }
                  : {})
              }
            }
          : {})
      }) ?? CONNECT_OAUTH_PROVIDERS[vendor];
      const fetchImpl = options.fetch ?? fetch;
      const store = options.store ?? new OmegaConnectStore({ env: options.env ?? process.env });
      let refreshInFlight: {
        readonly promise: Promise<boolean>;
        readonly controller: AbortController;
        waiters: number;
      } | undefined;
      let preferFreshHttp1 = codexForceHttp1(options.codexTransport, options.env ?? process.env);
      const performRefresh = async (signal: AbortSignal | undefined): Promise<boolean> => {
        const currentAccessToken = accessToken;
        const currentRefreshToken = refreshToken;
        if (currentRefreshToken === undefined || oauthCfg === undefined) {
          return false;
        }
        try {
          const t = await refreshTokens({
            provider: oauthCfg,
            refreshToken: currentRefreshToken.reveal(),
            fetch: fetchImpl,
            now: () => Date.now(),
            ...(signal !== undefined ? { signal } : {})
          });
          // A refresh is bound to the account selected at login. Do not adopt an account returned by
          // a different session, and never send the rejected prompt with that account's header.
          if (t.accountId !== undefined && t.accountId.trim() !== accountId) return false;
          accessToken = t.accessToken.reveal();
          refreshToken = t.refreshToken ?? currentRefreshToken;
          const meta = {
            ...(credential.meta ?? {}),
            ...(accountId !== undefined ? { chatgptAccountId: accountId } : {})
          };
          try {
            await persistRotatedOAuthCredential(store, credential, {
              accessToken: new RedactedSecret(currentAccessToken, `${vendor}-oauth`),
              refreshToken: currentRefreshToken,
              ...(accountId !== undefined ? { accountId } : {})
            }, {
              vendor,
              authMode: "oauth",
              secret: t.accessToken,
              refreshToken,
              ...(t.expiresAt !== undefined ? { expiresAt: t.expiresAt } : {}),
              ...(credential.source !== undefined ? { source: credential.source } : {}),
              ...(Object.keys(meta).length > 0 ? { meta } : {})
            });
          } catch {
            // The refreshed in-memory token is still usable for this process.
          }
          return true;
        } catch (error) {
          if (isAbortFailure(error, signal)) throw abortReason(signal, error);
          return false;
        }
      };
      const refreshAccessToken =
        refreshToken !== undefined && oauthCfg !== undefined
          ? async (failedAccessToken: string, signal: AbortSignal | undefined): Promise<boolean> => {
              if (accessToken !== failedAccessToken) {
                return true;
              }
              let operation = refreshInFlight;
              if (operation?.controller.signal.aborted) {
                if (refreshInFlight === operation) refreshInFlight = undefined;
                operation = undefined;
              }
              if (operation === undefined) {
                const controller = new AbortController();
                let created!: NonNullable<typeof refreshInFlight>;
                const promise = performRefresh(controller.signal).finally(() => {
                  if (refreshInFlight === created) refreshInFlight = undefined;
                });
                created = { promise, controller, waiters: 0 };
                refreshInFlight = created;
                operation = created;
              }
              operation.waiters += 1;
              try {
                return await awaitWithAbortSignal(operation.promise, signal);
              } finally {
                operation.waiters -= 1;
                if (
                  operation.waiters === 0 &&
                  refreshInFlight === operation &&
                  !operation.controller.signal.aborted
                ) {
                  operation.controller.abort(new DOMException("No OAuth refresh callers remain.", "AbortError"));
                }
              }
            }
          : undefined;
      const withCurrentAuthorization = (init?: RequestInit, token = accessToken): RequestInit => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${token}`);
        if (accountId !== undefined && vendor !== "openai-chatgpt") {
          headers.set("chatgpt-account-id", accountId);
        }
        return { ...(init ?? {}), headers };
      };
      const fetchWithRefresh = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const transport = options.codexTransport;
        const maxTransportRetries = codexFetchRetryCount(transport, options.env ?? process.env);
        const random = transport?.random ?? Math.random;
        const delayFor = transport?.delayFor ?? ((retry: number) => {
          const sample = random();
          const unit = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0;
          return Math.floor(retryDelayMs(retry) * unit);
        });
        const sleepFor = transport?.sleep ?? abortableTransportSleep;
        const http1Fetch = transport?.http1Fetch ?? (options.fetch === undefined ? codexHttp1Fetch : undefined);
        const signal = init?.signal ?? undefined;
        const state = { requestAttempts: 0, transportRetries: 0 };

        const fetchBeforeHeaders = async (token: string): Promise<Response> => {
          while (true) {
            if (signalAborted(signal)) throw abortReason(signal);
            state.requestAttempts += 1;
            const useFreshHttp1 = preferFreshHttp1 && http1Fetch !== undefined;
            try {
              const requestInit = withCurrentAuthorization(init, token);
              return await (useFreshHttp1 ? http1Fetch : fetchImpl)(input, requestInit);
            } catch (error) {
              if (isAbortFailure(error, signal)) throw abortReason(signal, error);
              if (!useFreshHttp1 && shouldRetirePooledSession(error)) {
                if (http1Fetch !== undefined) preferFreshHttp1 = true;
                const replaySafe = canRetryOnFreshHttp1BeforeDispatch(error);
                if (http1Fetch !== undefined && replaySafe) continue;
                throw codexTransportError(
                  "request",
                  error,
                  init,
                  state.requestAttempts,
                  replaySafe,
                  replaySafe
                );
              }
              const replaySafe = isProvablyReplaySafeBeforeDispatch(error);
              if (!replaySafe || state.transportRetries >= maxTransportRetries) {
                throw codexTransportError(
                  "request",
                  error,
                  init,
                  state.requestAttempts,
                  replaySafe,
                  replaySafe
                );
              }
              state.transportRetries += 1;
              const proposedDelay = delayFor(state.transportRetries);
              const delay = Number.isFinite(proposedDelay) ? Math.max(0, Math.floor(proposedDelay)) : 0;
              const resumeFirstByte = pauseModelStreamFirstByte(); try { await sleepFor(delay, signal); } finally { resumeFirstByte(); }
              if (signalAborted(signal)) throw abortReason(signal);
            }
          }
        };

        const attemptedAccessToken = accessToken;
        let response = await fetchBeforeHeaders(attemptedAccessToken);
        if (
          response.status === 401 &&
          refreshAccessToken !== undefined &&
          await refreshAccessToken(attemptedAccessToken, signal)
        ) {
          // A rejected credential cannot have started generation, so one authenticated re-send is
          // safe. It shares the same transport-retry state and does not reset the replay budget.
          response = await fetchBeforeHeaders(accessToken);
        }

        // This call is deliberately outside the fetch rejection loop. From the instant a Response
        // exists, every body failure is stream-phase and can never replay this POST.
        return withCodexStreamDiagnostics(response, init, state.requestAttempts, (error) => {
          if (http1Fetch !== undefined && shouldRetirePooledSession(error)) {
            preferFreshHttp1 = true;
          }
        });
      }) as typeof fetch;
      // Codex CLI parity: the catalog row's default output verbosity (gpt-6-luna: "low"), or the
      // OMEGA_CHAT_VERBOSITY override. Absent when the model has no row or its row says unsupported.
      // Every consumer of this provider — the foreground turn, background lanes, verifier, metacog —
      // sends the same value.
      const verbosity = codexModelVerbosity(model, options.env ?? process.env);
      // EXPERIMENTAL ChatGPT-subscription path (Codex/Hermes parity): a subscription token is rejected
      // by the standard OpenAI API, so it drives OpenAI's PRIVATE backend instead. Undocumented + ToS-
      // gray; the chatgpt-account-id header comes from the token's JWT claims (captured at login).
      return new StructuredResponsesProvider({
        id: model,
        model,
        ...(vendor === "openai-chatgpt"
          ? { baseUrl: "https://api.openai.com/v1" }
          : { baseUrl: "https://chatgpt.com/backend-api/codex" }),
        // fetchWithRefresh injects the live token at egress. Keep raw OAuth material out of the
        // provider's enumerable options so backend diagnostics/inspection cannot disclose it.
        apiKey: "omega-managed-oauth",
        // The capability flags this route needs are DERIVED from the model registry, not
        // restated here. Restating them is how `supportsTemperature: false` was set on this site and
        // missing from the identical construction in `code-worker-provider-setup.ts`, so every
        // code-worker document deliverable kept taking the 400 this site had already fixed.
        //   honorsMaxOutputTokens  400 "Unsupported parameter: max_output_tokens"
        //   supportsToolChoiceNone 400s the follow-up that sends tool_choice:"none"
        //   store                  400 {"detail":"Store must be set to false"}
        //   requireStream          400 {"detail":"Stream must be set to true"}
        //   supportsTemperature    400 {"detail":"Unsupported parameter: temperature"}
        // See `codexResponsesTransportFlags` and `connect/codex-capability-parity.test.ts`.
        ...codexResponsesTransportFlags(model),
        ...(verbosity !== undefined ? { verbosity } : {}),
        defaultHeaders: vendor === "openai-chatgpt"
          ? {}
          : {
              originator: "codex_cli_rs",
              "OpenAI-Beta": "responses=experimental"
            },
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}), fetch: fetchWithRefresh
      });
    }
    // OpenAI API-key path: honor OPENAI_BASE_URL (for proxies, LiteLLM, vLLM, local relays) so requests
    // never leak to public api.openai.com when a custom base URL is configured.
    const effectiveEnv = options.env ?? process.env;
    const customOpenAiBaseUrl = effectiveEnv.OPENAI_BASE_URL?.trim();
    if (customOpenAiBaseUrl && customOpenAiBaseUrl.length > 0) {
      return createOpenAIAdaptiveProvider({
        id: model,
        model,
        baseUrl: normalizeOpenAIBaseUrl(customOpenAiBaseUrl),
        apiKey: credential.secret.reveal(),
        env: effectiveEnv,
        ...(openAiApiRefusesTemperature(model) ? { supportsTemperature: false } : {}),
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
      });
    }
    return new StructuredResponsesProvider({
      id: model,
      model,
      baseUrl: "https://api.openai.com/v1", keepsTurnHints: true, // As the core `openai:` route: hints stay out of the cached instructions.
      apiKey: credential.secret.reveal(),
      supportsOriginalImageDetail: openAiApiSupportsOriginalImageDetail(model),
      // The same registry fact the core `openai:` route reads: OpenAI 400s a temperature on these.
      ...(openAiApiRefusesTemperature(model) ? { supportsTemperature: false } : {}),
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
    });
  }
  // OpenAI-compatible vendors (Gemini/Groq/OpenRouter/xAI/GitHub Copilot/OpenCode/HuggingFace/Moonshot/...):
  // the chat-completions provider against the vendor's base URL. OAuth credentials get proactive
  // expiry refresh and deduplicated 401 refresh-and-retry, keeping raw tokens off enumerable options.
  const effectiveEnv = options.env ?? process.env;
  const oauthRoute = credential.authMode === "oauth"
    ? resolveOAuthInferenceRoute(vendor, effectiveEnv, credential.meta)
    : undefined;
  const configuredOAuth = credential.authMode === "oauth" ? resolveOAuthProviderConfig(vendor, {
    env: effectiveEnv,
    ...(credential.meta?.oauthClientId !== undefined ? { clientId: credential.meta.oauthClientId } : {}),
    ...(credential.meta?.oauthAuthorizeUrl !== undefined && credential.meta.oauthTokenUrl !== undefined
      ? {
          oauthEndpoints: {
            authorizeUrl: credential.meta.oauthAuthorizeUrl,
            tokenUrl: credential.meta.oauthTokenUrl,
            ...(credential.meta.oauthDeviceAuthorizationUrl !== undefined
              ? { deviceAuthorizationUrl: credential.meta.oauthDeviceAuthorizationUrl }
              : {})
          }
        }
      : {})
  }) : undefined;
  const compatBaseUrl = oauthRoute?.baseUrl ?? configuredOAuth?.inferenceBaseUrl ?? vendorBaseUrl(vendor, profile, effectiveEnv, credential);
  if (credential.authMode === "oauth") {
    const tokenManager = createOAuthTokenManager(vendor, credential, options);
    const baseFetch = options.fetch ?? fetch;
    const oauthFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal ?? undefined;
      await tokenManager.ensureFresh(signal);
      const sendWithCurrent = async (token: string): Promise<Response> => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${token}`);
        return await baseFetch(input, { ...(init ?? {}), headers });
      };
      const attempted = tokenManager.getToken();
      let response = await sendWithCurrent(attempted);
      if (response.status === 401 && await tokenManager.refreshOnUnauthorized(attempted, signal)) {
        response = await sendWithCurrent(tokenManager.getToken());
      }
      return response;
    }) as typeof fetch;
    return withVendorToolChoiceNoneRecovery(vendor, new ChatCompletionsCompatibleProvider({
      id: model,
      model,
      baseUrl: compatBaseUrl,
      apiKey: "omega-managed-oauth",
      ...(oauthRoute?.defaultHeaders !== undefined ? { defaultHeaders: { ...oauthRoute.defaultHeaders } } : {}),
      ...chatCompletionsTransportFlags(routeCapabilities),
      ...vendorToolChoiceNoneOptions(vendor),
      ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
      fetch: vendor === "github-copilot"
        ? createCopilotOAuthFetch({ tokenManager, baseFetch, compatBaseUrl, enterpriseHost: credential.meta?.enterpriseHost, env: effectiveEnv })
        : vendor === "gitlab"
          ? createGitLabOAuthFetch({
              tokenManager,
              baseFetch,
              compatBaseUrl,
              instanceUrl: credential.meta?.gitlabInstanceUrl?.trim() || effectiveEnv["GITLAB_INSTANCE_URL"]?.trim() || "https://gitlab.com"
            })
          : oauthFetch
    }));
  }
  const gitlabApiKeyFetch = vendor === "gitlab"
    ? createGitLabOAuthFetch({
        tokenManager: {
          getToken: () => credential.secret.reveal(),
          ensureFresh: async () => undefined,
          refreshOnUnauthorized: async () => false
        },
        baseFetch: options.fetch ?? fetch,
        compatBaseUrl,
        instanceUrl: credential.meta?.gitlabInstanceUrl?.trim() || effectiveEnv["GITLAB_INSTANCE_URL"]?.trim() || "https://gitlab.com"
      })
    : options.fetch;
  return withVendorToolChoiceNoneRecovery(vendor, new ChatCompletionsCompatibleProvider({
    id: model,
    model,
    baseUrl: compatBaseUrl,
    apiKey: credential.secret.reveal(),
    ...chatCompletionsTransportFlags(routeCapabilities),
    ...vendorToolChoiceNoneOptions(vendor),
      ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}), ...(gitlabApiKeyFetch !== undefined ? { fetch: gitlabApiKeyFetch } : {})
  }));
}

export { DEFAULT_MODELS, API_KEY_ENV };

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest } from "../own-fields.js";
// The stream first-byte pause for the pre-header retry wait in fetchWithRefresh.
import { pauseModelStreamFirstByte } from "@omega/core";
// The GitHub Copilot OAuth route sends chat requests with a Copilot API token exchanged for the stored GitHub token.
import { createCopilotOAuthFetch } from "./copilot-token-exchange.js";
import {
  createGoogleAdcTokenSource,
  resolveGoogleAdcCredential
} from "./vertex-adc.js";
import { createGitLabOAuthFetch } from "./gitlab-token-exchange.js";
