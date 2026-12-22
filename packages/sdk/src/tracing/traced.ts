// In-process tracing without a server: `traced(fn)` records one span per call to the sink the program sets, nests spans
// through async calls, and `wrapOpenAI(client)` records a generation span for each chat completion of an OpenAI-style
// client. Spans are `span.custom` trace events, so a sink that already takes an Omega run's events (InMemoryTraceSink,
// FileTraceSink, an exporter) takes these too. With no sink set, a traced function is called as it is.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isSensitiveSecretFieldName, REDACTED_PLACEHOLDER, redactSecretsInText, traceEvent } from "@omega/core/leaf-utilities";
import type { JsonObject, JsonValue, TraceEvent, TraceSink } from "@omega/core";

/** The kind a span is shown as. */
export type TracedKind = "chain" | "tool" | "llm" | "retriever" | "custom";

/** Options of {@link traced}. */
export interface TracedOptions {
  /** The span's name; the function's own name when absent. */
  readonly name?: string;
  /** Shown as the span's kind (`omega.span.kind`); `chain` when absent. */
  readonly kind?: TracedKind;
  /** JSON recorded with each span. Credential-named fields are masked. */
  readonly metadata?: JsonObject;
  /** Record the call's arguments (default true). */
  readonly captureInput?: boolean;
  /** Record the call's result (default true). */
  readonly captureOutput?: boolean;
}

/** Options of {@link wrapOpenAI}. */
export interface WrapOpenAIOptions {
  /** The span name (default `openai.chat.completions.create`). */
  readonly name?: string;
  /** JSON recorded with each generation span. */
  readonly metadata?: JsonObject;
  /** Record the request messages and the answer text (default true). */
  readonly captureContent?: boolean;
}

interface Scope { readonly traceId: string; readonly spanId: string; readonly sink: TraceSink }

const scope = new AsyncLocalStorage<Scope | { readonly sink: TraceSink; readonly traceId?: undefined; readonly spanId?: undefined }>();
let programSink: TraceSink | undefined;

/** Sets the sink every traced call records to, or clears it with undefined. A scope from {@link withTraceSink} takes precedence. */
export function setTraceSink(sink: TraceSink | undefined): void { programSink = sink; }

/** Runs `fn` with `sink` as the sink of every traced call made under it, however deep and however async. */
export function withTraceSink<T>(sink: TraceSink, fn: () => T): T { return scope.run({ sink }, fn); }

const MAX_TEXT = 1024, MAX_ITEMS = 32, MAX_DEPTH = 4;
/** True for a usage count key such as `prompt_tokens`, `completion_tokens` or `total_tokens`. */
const tokenCountKey = (key: string): boolean => { const lower = key.toLowerCase(); return lower === "tokens" || lower.endsWith("_tokens"); };

function mask(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join(REDACTED_PLACEHOLDER);
  out = redactSecretsInText(out);
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}…` : out;
}

/** A bounded, secret-masked JSON copy of any value: depth 4, 32 items, 1024 characters per text; credential-named fields are masked. */
function snapshot(value: unknown, secrets: readonly string[], depth = 0): JsonValue {
  try { return snapshotOf(value, secrets, depth); } catch { return UNREADABLE; }
}

const UNREADABLE = "[unreadable]";

function snapshotOf(value: unknown, secrets: readonly string[], depth: number): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return mask(value, secrets);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value !== "object") return `[${typeof value}]`;
  if (depth >= MAX_DEPTH) return "[too deep]";
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => snapshot(item, secrets, depth + 1));
  const out: JsonObject = {};
  for (const key of Object.keys(value).slice(0, MAX_ITEMS)) {
    let item: unknown;
    try { item = (value as Record<string, unknown>)[key]; } catch { out[key] = UNREADABLE; continue; }
    const secretNamed = isSensitiveSecretFieldName(key) || /^(authorization|proxy-authorization|cookie|set-cookie)$/i.test(key);
    // A token count (`prompt_tokens`, `total_tokens`) is a number, not a credential, and is recorded; any other value under a credential-named key is masked.
    out[key] = !secretNamed ? snapshot(item, secrets, depth + 1) : tokenCountKey(key) && typeof item === "number" && Number.isFinite(item) ? item : REDACTED_PLACEHOLDER;
  }
  return out;
}

/** True for an object whose `then` is a function. A `then` that cannot be read (a throwing getter or proxy trap) means the value is not a thenable: the caller keeps the value as it is. */
const thenable = (value: unknown): value is PromiseLike<unknown> => {
  if (typeof value !== "object" || value === null) return false;
  try { return typeof (value as { then?: unknown }).then === "function"; } catch { return false; }
};

/**
 * Records the outcome of `promise` on a side branch and leaves `promise` itself to the caller, so a provider's own
 * promise type (and its extra methods) reaches the caller unchanged. The side branch cannot raise an unhandled rejection.
 */
function observe(promise: PromiseLike<unknown>, onValue: (value: unknown) => unknown, onError: (error: unknown) => unknown): void {
  try {
    const side = promise.then(onValue, onError);
    if (thenable(side)) void Promise.resolve(side).catch(() => undefined);
  } catch { /* a thenable whose then throws is the caller's to handle */ }
}

/**
 * The provider's own promise for a streaming call, with the stream it settles with replaced by `wrap`'s. The provider's
 * promise object stays the caller's (its type and its methods such as `withResponse` are kept), so only reads of the
 * settled value (`then`, `catch`, `finally`, `withResponse`) see the wrapped stream. The stream is wrapped once, so every
 * route to it reads the same wrapped stream and records one span; a rejection reaches the caller unchanged and is recorded
 * once on a side branch that cannot raise an unhandled rejection.
 */
function streaming(promise: PromiseLike<unknown>, wrap: (value: unknown) => unknown, onError: (error: unknown) => unknown): unknown {
  const once = new Map<unknown, unknown>();
  const wrapOnce = (value: unknown): unknown => {
    if (!once.has(value)) once.set(value, wrap(value));
    return once.get(value);
  };
  observe(promise, wrapOnce, onError);
  const settled = (): Promise<unknown> => Promise.resolve(promise).then(wrapOnce);
  const readThrough = (value: unknown): unknown => {
    const data = typeof value === "object" && value !== null ? own(value, "data") : undefined;
    return data === undefined ? value : { ...value as object, data: wrapOnce(data) };
  };
  try {
    return new Proxy(promise as object, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (key === "then") return (onValue?: (v: unknown) => unknown, onFail?: (e: unknown) => unknown) => settled().then(onValue, onFail);
        if (key === "catch") return (onFail?: (e: unknown) => unknown) => settled().catch(onFail);
        if (key === "finally") return (onDone?: () => void) => settled().finally(onDone);
        if (key === "withResponse" && typeof value === "function") return (...args: unknown[]) => Promise.resolve((value as (...a: unknown[]) => unknown).apply(target, args)).then(readThrough);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
  } catch { return promise; }
}

function activeSink(): TraceSink | undefined { return scope.getStore()?.sink ?? programSink; }

interface Open { readonly scope: Scope; readonly parent: string | undefined; readonly started: number; readonly clock: number; readonly event: TraceEvent }

/**
 * The id the OpenTelemetry export gives a `span.custom` event: `span_` and an 8-digit FNV-1a hash of the event id. A
 * span recorded under this id keeps its children's `parentSpanId` through the export, as Omega's own custom spans do.
 */
function exportedSpanId(eventId: string): string {
  let hash = 0x811c9dc5;
  for (const char of eventId) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return `span_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function open(sink: TraceSink): Open {
  const parent = scope.getStore();
  const traceId = parent?.traceId ?? `trace_${randomUUID()}`;
  const event = traceEvent(traceId, traceId, "span.custom", {});
  return { scope: { traceId, spanId: exportedSpanId(event.id), sink }, parent: parent?.spanId, started: Date.now(), clock: performance.now(), event };
}

/** The span's attributes, or `fallback` when reading the call's values throws: recording cannot change the call's result or error. */
function attributesOr(build: () => JsonObject, fallback: JsonObject): JsonObject {
  try { return build(); } catch { return { ...fallback, "omega.attributes": UNREADABLE }; }
}

function close(span: Open, name: string, status: "OK" | "ERROR", attributes: JsonObject): void {
  try { record(span, name, status, attributes); } catch { /* a span that cannot be built cannot change the traced function's result */ }
}

function record(span: Open, name: string, status: "OK" | "ERROR", attributes: JsonObject): void {
  const endTime = new Date(Math.max(span.started, Date.now())).toISOString();
  const event: TraceEvent = { ...span.event, data: {
    name: mask(name, []), spanId: span.scope.spanId, ...(span.parent === undefined ? {} : { parentSpanId: span.parent }),
    startTime: new Date(span.started).toISOString(), endTime, durationMs: Math.max(0, performance.now() - span.clock), status, attributes
  } };
  try {
    const recorded = span.scope.sink.record({ ...event, timestamp: endTime });
    if (thenable(recorded)) void Promise.resolve(recorded).catch(() => undefined);
  } catch { /* a sink that fails cannot change the traced function's result */ }
}

const own = (value: object, key: string): unknown => Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** The value at `keys` read through own fields only (an array index is an own field), or undefined. */
function ownPath(value: unknown, ...keys: string[]): unknown {
  let at = value;
  for (const key of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = own(at, key);
  }
  return at;
}

function failure(error: unknown, secrets: readonly string[]): JsonObject {
  try { return failureOf(error, secrets); } catch { return { "error.type": UNREADABLE, "error.message": "" }; }
}

function failureOf(error: unknown, secrets: readonly string[]): JsonObject {
  const record = typeof error === "object" && error !== null ? error : undefined;
  const message = record === undefined ? undefined : own(record, "message");
  const status = record === undefined ? undefined : own(record, "status");
  return {
    "error.type": error instanceof Error ? error.constructor.name : typeof error,
    "error.message": mask(typeof message === "string" ? message : typeof error === "string" ? error : "", secrets),
    ...(typeof status === "number" ? { "http.response.status_code": status } : {})
  };
}

/**
 * Wraps `fn` so each call records one span (name, kind, input, output, duration, status, error) to the active sink,
 * nested under the traced call that made it. The result, a rejection or a throw is `fn`'s own; with no sink set,
 * `fn` runs as it is.
 */
export function traced<F extends (...args: any[]) => any>(fn: F, options: TracedOptions = {}): F {
  const name = options.name ?? (fn.name !== "" ? fn.name : "traced");
  const kind = options.kind ?? "chain";
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const sink = activeSink();
    if (sink === undefined) return fn.apply(this, args);
    const span = open(sink);
    const base = (): JsonObject => ({
      "omega.span.kind": kind,
      ...(options.metadata === undefined ? {} : { metadata: snapshot(options.metadata, []) }),
      ...(options.captureInput === false ? {} : { input: snapshot(args, []) })
    });
    const fallback: JsonObject = { "omega.span.kind": kind };
    const done = (value: unknown): unknown => {
      close(span, name, "OK", attributesOr(() => ({ ...base(), ...(options.captureOutput === false ? {} : { output: snapshot(value, []) }) }), fallback));
      return value;
    };
    const fail = (error: unknown): never => { close(span, name, "ERROR", attributesOr(() => ({ ...base(), ...failure(error, []) }), fallback)); throw error; };
    let result: unknown;
    try { result = scope.run(span.scope, () => fn.apply(this, args)); } catch (error) { return fail(error); }
    if (!thenable(result)) return done(result);
    observe(result, done, fail);
    return result;
  };
  Object.defineProperty(wrapped, "name", { value: fn.name, configurable: true });
  return wrapped as F;
}

// ── wrapOpenAI ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface Usage { input?: number; output?: number }
const asNumber = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const usageOf = (value: unknown): Usage | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const input = asNumber(own(value, "prompt_tokens")) ?? asNumber(own(value, "input_tokens")), output = asNumber(own(value, "completion_tokens")) ?? asNumber(own(value, "output_tokens"));
  return input === undefined && output === undefined ? undefined : { ...(input === undefined ? {} : { input }), ...(output === undefined ? {} : { output }) };
};

/** The client's own credentials, so the exact values are masked wherever they would be recorded. */
function clientSecrets(client: object): string[] {
  const found: string[] = [];
  const take = (value: unknown): void => { if (typeof value === "string" && value !== "") { found.push(value); if (value.slice(0, 7).toLowerCase() === "bearer ") found.push(value.slice(7).trim()); } };
  for (const key of ["apiKey", "api_key", "authToken", "token"]) take(own(client, key));
  for (const headers of [own(client, "defaultHeaders"), ownPath(client, "_options", "defaultHeaders")]) {
    if (typeof headers === "object" && headers !== null) for (const value of Object.values(headers)) take(value);
  }
  return found;
}

/**
 * Wraps an OpenAI-compatible client (any object with `chat.completions.create`; no `openai` package is needed) so each
 * chat completion records one `llm` span with the model, token usage, the request messages and the answer text, and
 * an ERROR span with the error's type and status when the call fails. The wrapped client returns the client's own
 * answer; a streamed answer passes through chunk for chunk and its span closes when the stream ends. A stream the caller
 * stops reading is recorded as an ERROR span marked `omega.stream.abandoned`, and a stream that is not iterated records
 * no span. The client's key and headers are not read into a span.
 */
export function wrapOpenAI<C extends object>(client: C, options: WrapOpenAIOptions = {}): C {
  const name = options.name ?? "openai.chat.completions.create";
  const secrets = clientSecrets(client);
  const completions = (client as { chat?: { completions?: { create?: unknown } } }).chat?.completions;
  if (typeof completions?.create !== "function") throw new TypeError("wrapOpenAI needs a client with chat.completions.create.");
  const created = completions.create as (...args: unknown[]) => unknown;
  // `create` is read when the call is made, so a create patched after wrapping is the one called.
  const createOf = (target: object): ((...args: unknown[]) => unknown) => {
    const current: unknown = Reflect.get(target, "create", target);
    return typeof current === "function" ? current as (...args: unknown[]) => unknown : created;
  };

  const traceCreate = (target: object) => function (this: unknown, ...args: unknown[]): unknown {
    const create = createOf(target);
    const sink = activeSink();
    if (sink === undefined) return create.apply(target, args);
    const span = open(sink);
    const body: object = typeof args[0] === "object" && args[0] !== null ? args[0] : {};
    const base = (): JsonObject => {
      const model = own(body, "model");
      return {
        "omega.span.kind": "llm", "gen_ai.operation.name": "chat",
        ...(typeof model === "string" ? { "gen_ai.request.model": mask(model, secrets) } : {}),
        ...(options.metadata === undefined ? {} : { metadata: snapshot(options.metadata, secrets) }),
        ...(options.captureContent === false ? {} : { input: snapshot(own(body, "messages"), secrets) })
      };
    };
    const fallback: JsonObject = { "omega.span.kind": "llm", "gen_ai.operation.name": "chat" };
    const ok = (extra: () => JsonObject): void => close(span, name, "OK", attributesOr(() => ({ ...base(), ...extra() }), fallback));
    const bad = (error: unknown): never => { close(span, name, "ERROR", attributesOr(() => ({ ...base(), ...failure(error, secrets) }), fallback)); throw error; };
    const isStream = (answer: unknown): boolean => {
      try { return answer !== null && typeof answer === "object" && typeof (answer as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"; } catch { return false; }
    };
    const answered = (answer: unknown): unknown => {
      if (isStream(answer)) return streamed(answer as AsyncIterable<unknown>);
      ok(() => {
      const model = ownPath(answer, "model"), finish = ownPath(answer, "choices", "0", "finish_reason");
      const usage = usageOf(ownPath(answer, "usage")), text = ownPath(answer, "choices", "0", "message", "content");
      return {
        ...(typeof model === "string" ? { "gen_ai.response.model": model } : {}),
        ...(usage?.input === undefined ? {} : { "gen_ai.usage.input_tokens": usage.input }), ...(usage?.output === undefined ? {} : { "gen_ai.usage.output_tokens": usage.output }),
        ...(typeof finish === "string" ? { "gen_ai.response.finish_reasons": [finish] } : {}),
        ...(options.captureContent === false || typeof text !== "string" ? {} : { output: mask(text, secrets) })
      };
      });
      return answer;
    };
    const streamed = (stream: AsyncIterable<unknown>): unknown => {
      let text = "", usage: Usage | undefined, finished = false;
      const finish = (error?: unknown, abandoned = false): void => {
        if (finished) return;
        finished = true;
        if (error !== undefined) { close(span, name, "ERROR", attributesOr(() => ({ ...base(), ...failure(error, secrets) }), fallback)); return; }
        if (abandoned) {
          // The caller stopped reading (a break, a return or an abort): the answer is partial, so the span is not OK.
          close(span, name, "ERROR", attributesOr(() => ({
            ...base(), "omega.stream.abandoned": true, "error.type": "stream_abandoned",
            ...(options.captureContent === false ? {} : { output: mask(text, secrets) })
          }), fallback));
          return;
        }
        ok(() => ({
          ...(usage?.input === undefined ? {} : { "gen_ai.usage.input_tokens": usage.input }), ...(usage?.output === undefined ? {} : { "gen_ai.usage.output_tokens": usage.output }),
          ...(options.captureContent === false ? {} : { output: mask(text, secrets) })
        }));
      };
      async function* iterate(): AsyncGenerator<unknown> {
        try {
          for await (const chunk of stream) {
            try {
              const delta = ownPath(chunk, "choices", "0", "delta", "content");
              // The text is kept to one character past the cap, so mask() marks the cut.
              if (typeof delta === "string" && text.length <= MAX_TEXT) text += delta.slice(0, MAX_TEXT + 1 - text.length);
              usage = usageOf(ownPath(chunk, "usage")) ?? usage;
            } catch { /* a chunk whose fields cannot be read is passed on as it is */ }
            yield chunk;
          }
          finish();
        } catch (error) { finish(error ?? new Error("stream failed")); throw error; }
        finally { finish(undefined, true); }
      }
      return new Proxy(stream as object, {
        get(target, key) {
          if (key === Symbol.asyncIterator) return () => iterate();
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        }
      });
    };
    let result: unknown;
    try { result = scope.run(span.scope, () => create.apply(target, args)); } catch (error) { return bad(error); }
    if (!thenable(result)) return answered(result);
    // A streamed answer is wrapped so its chunks can be read as they pass; any other answer keeps the client's own promise.
    let streamRequest = false;
    try { streamRequest = own(body, "stream") === true; } catch { /* an unreadable body is not a stream request */ }
    if (streamRequest) return streaming(result, answered, bad);
    observe(result, answered, bad);
    return result;
  };

  // The proxy's target is a fresh object whose prototype is the client's object, so a frozen or non-configurable client
  // property can be answered with its traced replacement without breaking the Proxy invariants.
  // One proxy per wrapped object, so `client.chat === client.chat`.
  const proxies = new WeakMap<object, object>();
  const wrapObject = <T extends object>(target: T, step: (key: string | symbol, value: unknown, receiver: T) => unknown): T => {
    const known = proxies.get(target);
    if (known !== undefined) return known as T;
    const proxy = shadowProxy(target, step);
    proxies.set(target, proxy);
    return proxy;
  };
  const shadowProxy = <T extends object>(target: T, step: (key: string | symbol, value: unknown, receiver: T) => unknown): T => new Proxy(Object.create(target) as T, {
    get(_shadow, key) { const value = Reflect.get(target, key, target) as unknown; const replaced = step(key, value, target); return replaced === undefined ? (typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value) : replaced; },
    set(_shadow, key, value) { return Reflect.set(target, key, value); },
    has(_shadow, key) { return Reflect.has(target, key); },
    deleteProperty(_shadow, key) { return Reflect.deleteProperty(target, key); },
    ownKeys() { return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor(_shadow, key) { const found = Reflect.getOwnPropertyDescriptor(target, key); return found === undefined ? undefined : { ...found, configurable: true }; }
  });
  return wrapObject(client, (key, value) => key === "chat" && typeof value === "object" && value !== null
    ? wrapObject(value as object, (chatKey, chatValue) => chatKey === "completions" && typeof chatValue === "object" && chatValue !== null
      ? wrapObject(chatValue as object, (completionKey, _v, completionsObject) => completionKey === "create" ? traceCreate(completionsObject) : undefined)
      : undefined)
    : undefined);
}
