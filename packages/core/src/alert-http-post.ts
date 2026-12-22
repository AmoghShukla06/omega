import { ownField } from "./own-fields.js";
import { assertPublicHttpUrl } from "./public-url-guard.js";
import type { JsonObject, JsonValue } from "./types.js";
import { NATIVE_FETCH } from "./native-fetch.js";

const MAX_ALERT_RESPONSE_BYTES = 65_536;

/** One alert sent as a JSON `POST`: what the release-alert and route-drift dispatchers hand to `fetch`. */
export interface AlertHttpPostRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: JsonObject;
  readonly body: JsonValue;
}

export interface AlertHttpPostResponse {
  readonly ok: boolean;
  readonly status: number;
  /** The response body, cut to its first 4,096 characters. */
  readonly body?: string | undefined;
}

async function readBoundedAlertBody(response: Response): Promise<string> {
  const reader = response.body?.getReader?.();
  if (reader === undefined) {
    return (await response.text()).slice(0, 4096);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ALERT_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ALERT_RESPONSE_BYTES - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength >= remaining) break;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks)).slice(0, 4096);
}

/**
 * POST `request.body` as JSON with the global `fetch`, aborting after `timeoutMs` (10 s by default). Header
 * values are sent as strings. Refuses non-public/metadata destinations, disables redirect following so alert
 * credentials cannot cross origins, and caps response body reads to prevent OOM. Throws what `fetch` or the
 * destination guard throws.
 */
export async function postAlertHttpJson(request: AlertHttpPostRequest, timeoutMs = 10_000): Promise<AlertHttpPostResponse> {
  await assertPublicHttpUrl(request.url, { resolveDns: globalThis.fetch === NATIVE_FETCH });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, String(value)])),
      body: JSON.stringify(request.body),
      redirect: "manual",
      signal: controller.signal
    });
    const body = await readBoundedAlertBody(response);
    return {
      ok: response.ok,
      status: response.status,
      body
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** What a stored alert dispatch record keeps of a failed send: no message text and no URL. */
export interface AlertSendFailure {
  /** The HTTP status of a response that was not ok. */
  readonly status?: number | undefined;
  /** The thrown value's error class or name, such as `TypeError` or `AbortError`. */
  readonly errorClass: string;
  /** The first system or client error code on the cause chain, such as `ECONNREFUSED` or `UND_ERR_CONNECT_TIMEOUT`. */
  readonly code?: string | undefined;
}

const ALERT_SEND_ERROR_CLASS_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ALERT_SEND_CAUSE_CODE_RE = /^(?:E[A-Z0-9_]{1,31}|UND_ERR(?:_[A-Z0-9]+){0,4}|ERR_[A-Z0-9_]{1,60}|ABORT_ERR)$/;

/**
 * Reduce a failed alert send to its HTTP status (from `response`), its error class and the first error code on
 * the cause chain. Message text, URLs and other properties of the thrown value are dropped.
 */
export function alertSendFailure(error: unknown, response?: { readonly status: number }): AlertSendFailure {
  const status = response !== undefined && Number.isInteger(response.status) ? response.status : undefined;
  const code = alertSendCauseCode(error);
  return {
    ...(status !== undefined ? { status } : {}),
    errorClass: error === undefined && status !== undefined ? "HttpResponseError" : alertSendErrorClass(error),
    ...(code !== undefined ? { code } : {})
  };
}

/** Render a send failure from its three fields only: `HTTP 503`, `TypeError ECONNREFUSED` or `TypeError`. */
export function alertSendFailureText(failure: AlertSendFailure): string {
  const status = ownField(failure, "status");
  if (status !== undefined) return `HTTP ${status}`;
  return failure.code !== undefined ? `${failure.errorClass} ${failure.code}` : failure.errorClass;
}

function alertSendErrorClass(error: unknown): string {
  if (typeof error !== "object" || error === null) return "Error";
  const name = (error as { readonly name?: unknown }).name;
  if (typeof name === "string" && ALERT_SEND_ERROR_CLASS_RE.test(name)) return name;
  const constructorName = (error as { readonly constructor?: { readonly name?: unknown } }).constructor?.name;
  return typeof constructorName === "string" && ALERT_SEND_ERROR_CLASS_RE.test(constructorName) ? constructorName : "Error";
}

function alertSendCauseCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0 && seen.size < 16) {
    const current = pending.shift();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && ALERT_SEND_CAUSE_CODE_RE.test(code)) return code;
    pending.push((current as { readonly cause?: unknown }).cause);
    const errors = (current as { readonly errors?: unknown }).errors;
    if (Array.isArray(errors)) pending.push(...errors.slice(0, 4));
  }
  return undefined;
}

/**
 * The scheme and host (with any port) of an alert destination URL, such as `https://hooks.example.test`, for a
 * stored dispatch record. Userinfo, path, query and fragment are dropped; a value that does not parse as a URL
 * becomes `unparseable`. The send itself uses the full configured URL.
 */
export function alertDestinationOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "unparseable";
  }
}

/**
 * A sink or delivery as a stored run record or outbox entry keeps it: the sink id, and `destination` set to the
 * scheme and host of its target, with no `target`. A `file` sink keeps its local path in `target`. A record an
 * older version wrote with the full URL reads back in this shape. A send resolves the full URL from the sink's
 * own configuration by sink id.
 */
export function storedAlertSinkDestination<T extends object>(item: T): T {
  const value = item as { readonly kind?: unknown; readonly sinkKind?: unknown; readonly target?: unknown; readonly destination?: unknown };
  if ((value.sinkKind ?? value.kind) === "file") return item;
  const { target, destination, ...rest } = value as Record<string, unknown>;
  const origin = typeof target === "string" ? alertDestinationOrigin(target) : typeof destination === "string" ? alertDestinationOrigin(destination) : undefined;
  return (origin === undefined ? rest : { ...rest, destination: origin }) as T;
}

/** A delivery plan as a stored run record keeps it, with each sink and delivery reduced by `storedAlertSinkDestination`. */
export function storedAlertDeliveryPlan<P extends { readonly sinks: readonly object[]; readonly deliveries: readonly object[] }>(plan: P): P {
  return { ...plan, sinks: plan.sinks.map(storedAlertSinkDestination), deliveries: plan.deliveries.map(storedAlertSinkDestination) };
}

/**
 * The delivery a send uses: with `configuredSinks`, the sink comes from that configuration by sink id and the
 * delivery takes that sink's target, so a stored plan holding only `destination` reaches the full configured URL;
 * `undefined` when the sink is not configured. Without `configuredSinks`, the plan's own sink and delivery.
 */
export function alertDeliveryForConfiguredSink<S extends { readonly id: string; readonly target?: string | undefined }, D extends { readonly sinkId: string }>(
  delivery: D,
  planSinks: readonly S[],
  configuredSinks: readonly S[] | undefined
): { readonly sink: S; readonly delivery: D } | undefined {
  if (configuredSinks === undefined) {
    const planSink = planSinks.find((item) => item.id === delivery.sinkId);
    return planSink === undefined ? undefined : { sink: planSink, delivery };
  }
  const sink = configuredSinks.find((item) => item.id === delivery.sinkId);
  if (sink === undefined) return undefined;
  const { destination: _destination, target: _target, ...rest } = delivery as D & { readonly destination?: unknown; readonly target?: unknown };
  return { sink, delivery: (sink.target === undefined ? rest : { ...rest, target: sink.target }) as unknown as D };
}

/**
 * True when `sink` is a stored, reduced sink (no `target`, with a `destination` origin) and the caller passed
 * no `configuredSinks` to resolve its full URL from, for a `webhook`, `team_chat`, `email` or `ticket` sink that
 * has no `metadata.outboxPath` and no custom sender for its kind in `senders`. A `console`, `file` or `custom`
 * sink, an outbox sink and a custom-sender kind send without the full URL, so they are not flagged.
 */
export function alertSinkUnconfigured(
  sink: { readonly kind?: string | undefined; readonly target?: string | undefined; readonly destination?: unknown; readonly metadata?: unknown } | undefined,
  configuredSinks: readonly unknown[] | undefined,
  senders?: { readonly [kind: string]: unknown } | undefined
): boolean {
  return configuredSinks === undefined && sink !== undefined && sink.target === undefined && "destination" in sink && sink.destination !== undefined
    && alertSinkKindNeedsTarget(sink.kind) && typeof alertSinkMetadataValue(sink.metadata, "outboxPath") !== "string"
    && typeof (sink.kind === undefined ? undefined : senders?.[sink.kind]) !== "function";
}

/** The sink kinds whose built-in sender needs an http(s) target, or else `metadata.outboxPath`, to send. */
function alertSinkKindNeedsTarget(kind: string | undefined): boolean {
  return kind === "webhook" || kind === "team_chat" || kind === "email" || kind === "ticket";
}

function alertSinkMetadataValue(metadata: unknown, key: string): unknown {
  return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) ? (metadata as Record<string, unknown>)[key] : undefined;
}
