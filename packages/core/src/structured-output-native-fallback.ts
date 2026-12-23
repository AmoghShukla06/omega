/**
 * The safety net under a native structured-output format the provider turned on by itself: when the
 * vendor refuses such a request with a 400 or 422 that names the format, the request is sent once more
 * without it, so the call falls back to the prompt contract instead of failing, and the provider
 * stops sending that format.
 */

import { isOneKeyResendForbidden, oneKeyGatewayEvidenceOf, withOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import type { NativeStructuredOutputWithRouteDefault } from "./structured-output-native.js";
import { ownJsonCopy, regExpTest } from "./own-fields.js";
import type { JsonObject } from "./types.js";

/**
 * The fetch a provider sends its model calls with. When `nativeStructuredOutput` is absent, a request
 * whose JSON body carries `format` inside `field` (`text` on the Responses API, `output_config` on
 * Anthropic), or the top-level `response_format` of Chat Completions, and gets a 400 or 422 whose body
 * names a structured-output field or a schema is sent once more
 * with that `format` removed and every other field unchanged; the provider then sees the second
 * response, and its error when that one fails too. When the second request is accepted, the format is
 * remembered as refused, and later requests that carry the same format are sent without it from the
 * start (per provider instance; up to 256 formats). Any other 400 or 422 is returned as it came. With the
 * option set either way, it is `fetchImpl` itself: a format you asked for is kept. A 400 or 422 that carries
 * one-key gateway evidence of a dispatched, unknown, final or refused attempt is returned as it came and not sent again.
 */
export function nativeFormatFallbackFetch(
  fetchImpl: typeof fetch,
  options: NativeStructuredOutputWithRouteDefault,
  field: "text" | "output_config" | "response_format"
): typeof fetch {
  if (options.nativeStructuredOutput !== undefined) return fetchImpl;
  // Chat Completions has no host default, so only a route `createProviderFromModel` turned on by default is wrapped.
  if (field === "response_format" && options.nativeStructuredOutputDefault !== true) return fetchImpl;
  const refused = new Set<string>();
  const fallback = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init === undefined || typeof init.body !== "string") return fetchImpl(input, init);
    const body = init.body;
    // The body is parsed only after a refusal, or when one is already remembered.
    const known = refused.size > 0 ? bodyWithoutFormat(body, field) : undefined;
    if (known !== undefined && refused.has(known.format)) return fetchImpl(input, { ...init, body: known.body });
    const response = await fetchImpl(input, init);
    if (response.status !== 400 && response.status !== 422) return response;
    const stripped = known ?? bodyWithoutFormat(body, field);
    if (stripped === undefined) return response;
    // A one-key failure that may have reached a vendor, or is final or refused, is not sent again.
    if (isOneKeyResendForbidden(response)) return response;
    const text = await response.text().catch(() => "");
    if (!NAMES_THE_FORMAT.test(text)) {
      return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    const retried = await fetchImpl(input, { ...init, body: stripped.body });
    if (retried.status !== 400 && retried.status !== 422) remember(refused, stripped.format);
    return retried;
  };
  return fallback as typeof fetch;
}

/** What a vendor's 400 says when it refuses the format or its schema (OpenAI, Anthropic and Chat Completions wordings). */
const NAMES_THE_FORMAT = /json_schema|response_format|text\.format|output_config|output_format|structured[ _-]?outputs?|schema/i;

const MAX_REMEMBERED_FORMATS = 256;

function remember(refused: Set<string>, format: string): void {
  refused.add(format);
  if (refused.size > MAX_REMEMBERED_FORMATS) refused.delete(refused.values().next().value as string);
}

/**
 * `body` with `<field>.format` removed (and `field` too when nothing else is left in it), with the
 * removed format as JSON, or `undefined` when it has none.
 */
function bodyWithoutFormat(body: string, field: string): { readonly body: string; readonly format: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const object = asObject(parsed);
  if (field === "response_format") {
    if (object === undefined || !("response_format" in object)) return undefined;
    const { response_format: removed, ...others } = object;
    return { body: JSON.stringify(others), format: JSON.stringify(removed) };
  }
  const container = asObject(object?.[field]);
  if (object === undefined || container === undefined || !("format" in container)) return undefined;
  const { format, ...rest } = container;
  const next: JsonObject = {};
  for (const [key, value] of Object.entries(object)) {
    if (key !== field) next[key] = value;
    else if (Object.keys(rest).length > 0) next[key] = rest;
  }
  return { body: JSON.stringify(next), format: JSON.stringify(format) };
}

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

/** What a vendor's 400 says when it refuses `strict` on a tool definition. */
const NAMES_STRICT = /\bstrict\b/i;

/**
 * The fetch an Anthropic provider sends its calls with when `strictTools` is absent: a request whose tools carry
 * `strict` and gets a 400 whose body names `strict` is sent once more with `strict` removed from every tool, and
 * when that one is accepted the provider sends no `strict` from then on. Any other 400 is returned as it came. With
 * `strictTools` set either way, it is `fetchImpl` itself: a flag you asked for is kept. A 400 that carries
 * one-key gateway evidence of a dispatched, unknown, final or refused attempt is returned as it came and not sent again.
 */
export function strictToolsFallbackFetch(
  fetchImpl: typeof fetch,
  options: { readonly strictTools?: boolean | null }
): typeof fetch {
  if (options.strictTools !== undefined) return fetchImpl;
  let refused = false;
  const fallback = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init === undefined || typeof init.body !== "string") return fetchImpl(input, init);
    const body = init.body;
    if (refused) return fetchImpl(input, { ...init, body: bodyWithoutStrict(body) ?? body });
    const response = await fetchImpl(input, init);
    if (response.status !== 400) return response;
    const stripped = bodyWithoutStrict(body);
    if (stripped === undefined) return response;
    if (isOneKeyResendForbidden(response)) return response;
    const text = await response.text().catch(() => "");
    if (!NAMES_STRICT.test(text)) {
      return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    const retried = await fetchImpl(input, { ...init, body: stripped });
    if (retried.status !== 400) refused = true;
    return retried;
  };
  return fallback as typeof fetch;
}

/** `body` with `strict` removed from every tool, or `undefined` when no tool carries it. */
function bodyWithoutStrict(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const object = asObject(parsed);
  if (object === undefined || !Array.isArray(object.tools)) return undefined;
  let found = false;
  const tools = object.tools.map((tool) => {
    const record = asObject(tool);
    if (record === undefined || !("strict" in record)) return tool;
    found = true;
    const { strict: _strict, ...rest } = record;
    return rest;
  });
  return found ? JSON.stringify({ ...object, tools }) : undefined;
}

/** What a vendor error says when it rejects `prompt_cache_key`. */
const NAMES_PROMPT_CACHE_KEY = /\bprompt_cache_key\b/i;

/** `body` with `prompt_cache_key` removed, or `undefined` when absent or unparseable. */
function bodyWithoutPromptCacheKey(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const object = asObject(parsed);
  if (object === undefined || !("prompt_cache_key" in object)) return undefined;
  const { prompt_cache_key: _removed, ...rest } = object;
  return JSON.stringify(ownJsonCopy(rest));
}

/**
 * Retry once without `prompt_cache_key` when a strict OpenAI-compatible endpoint refuses it with
 * HTTP 400 or 422 naming `prompt_cache_key`, and invoke `onUnsupported` once accepted so
 * subsequent requests omit `prompt_cache_key` up front. Never retries if one-key gateway evidence
 * forbids a resend.
 */
export function promptCacheKeyFallbackFetch(
  fetchImpl: typeof fetch,
  onUnsupported?: () => void
): typeof fetch {
  let refused = false;
  const fallback = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init === undefined || typeof init.body !== "string") return fetchImpl(input, init);
    const body = init.body;
    if (refused) return fetchImpl(input, { ...init, body: bodyWithoutPromptCacheKey(body) ?? body });
    const response = await fetchImpl(input, init);
    if (response.status !== 400 && response.status !== 422) return response;
    const stripped = bodyWithoutPromptCacheKey(body);
    if (stripped === undefined) return response;
    if (isOneKeyResendForbidden(response)) return response;
    const canClone = typeof response.clone === "function";
    const text = canClone
      ? await response.clone().text().catch(() => "")
      : await response.text().catch(() => "");
    if (!regExpTest(NAMES_PROMPT_CACHE_KEY, text)) {
      if (canClone) return response;
      const rebuilt = new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
      const evidence = oneKeyGatewayEvidenceOf(response);
      return evidence !== undefined ? withOneKeyGatewayEvidence(rebuilt, evidence) : rebuilt;
    }
    const retried = await fetchImpl(input, { ...init, body: stripped });
    if (retried.status !== 400 && retried.status !== 422) {
      refused = true;
      onUnsupported?.();
    }
    return retried;
  };
  return fallback as typeof fetch;
}

/** What a vendor's 400 or 422 says when the output limit is above what the model or its window allows. */
const NAMES_OUTPUT_LIMIT = /max_(?:completion_|output_)?tokens/i;

/** Sent when the refusal names no limit of its own, or a context window the messages share. */
const SMALL_OUTPUT_ALLOWANCE = 4_096;

/**
 * The fetch a Chat Completions provider sends a request with whose output limit is Omega's own default, not the
 * caller's: when the vendor refuses the request with a 400 or 422 that names the limit, it is sent once more with
 * the limit the vendor states, and `onLimit` gets that number once it is accepted, so later requests start there.
 * The limit is only ever lowered, never left out. A limit the caller set is kept, and so is any other refusal.
 */
export function outputAllowanceFallbackFetch(fetchImpl: typeof fetch, request: ModelRequest, onLimit: (limit: number) => void): typeof fetch {
  if (!isDefaultModelOutputAllowance(request)) return fetchImpl;
  const fallback = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const response = await fetchImpl(input, init);
    if ((response.status !== 400 && response.status !== 422) || typeof init?.body !== "string") return response;
    if (typeof response.clone !== "function" || isOneKeyResendForbidden(response)) return response;
    const text = await response.clone().text().catch(() => "");
    if (!regExpTest(NAMES_OUTPUT_LIMIT, text)) return response;
    let body: JsonObject | undefined;
    try {
      body = asObject(JSON.parse(init.body));
    } catch {
      return response;
    }
    const sent = body?.max_tokens;
    if (body === undefined || typeof sent !== "number" || sent <= SMALL_OUTPUT_ALLOWANCE) return response;
    const limit = /context|window/i.test(text) ? SMALL_OUTPUT_ALLOWANCE : statedOutputLimit(text, sent);
    const retried = await fetchImpl(input, { ...init, body: JSON.stringify({ ...body, max_tokens: limit }) });
    if (retried.status !== 400 && retried.status !== 422) onLimit(limit);
    return retried;
  };
  return fallback as typeof fetch;
}

/** The largest number below `sent` in the refusal ("supports at most 16384", "[1, 8192]", "4096 or less"). */
function statedOutputLimit(text: string, sent: number): number {
  const stated = [...text.matchAll(/(?<![\w.-])\d{1,3}(?:,\d{3})+(?![\w.-])|(?<![\w.-])\d{3,6}(?![\w-])/g)]
    .map(([number]) => Number(number.replaceAll(",", "")))
    .filter((number) => number >= 512 && number < sent);
  return stated.length > 0 ? Math.max(...stated) : SMALL_OUTPUT_ALLOWANCE;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isDefaultModelOutputAllowance } from "./default-output-allowance.js";
import type { ModelRequest } from "./types.js";
