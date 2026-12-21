/**
 * Importers for the user-editable model registry (model-registry-overlay.ts): turn a model list published
 * elsewhere into overlay model entries, so adding a new model is one command instead of a release.
 *
 * Formats (auto-detected, or named with `--format`):
 *   openai       an OpenAI-compatible `GET /v1/models` body: `{ "data": [{ "id": … }] }`. vLLM's `max_model_len`
 *                and LM Studio's `max_context_length` / `context_length` map to the context window.
 *   openrouter   OpenRouter's `GET /api/v1/models`: per-TOKEN USD prices as strings (scaled to per 1M here),
 *                `context_length`, `top_provider.max_completion_tokens`, `supported_parameters`, `reasoning`.
 *   models-dev   https://models.dev/api.json (every provider) or one provider's object: per-1M USD prices,
 *                `limit.context` / `limit.output`, `tool_call`, `reasoning_options`, `experimental.modes.fast`.
 *   litellm      LiteLLM's model_prices_and_context_window.json: per-TOKEN USD prices (scaled to per 1M),
 *                `max_input_tokens`, `max_output_tokens`, `supports_*`; chat models only.
 *
 * Mapping is data only: the source is parsed with JSON.parse and read field by field (own properties); nothing in
 * it is run. A field the source does not carry stays unset (a missing price reads "price unknown", never 0).
 *
 * Fetching ({@link readImportSource}): `https://` only, no credentials ever sent, redirects followed by hand (at
 * most 3, each one re-checked as https), a 30 s timeout and a 32 MB cap. Local files are read with the same cap.
 * A redirect from a remote host never goes to this machine or a private network address (see
 * {@link isLocalOrPrivateHost}); only a URL that is itself on this machine (a local server's `/v1/models`) may
 * redirect within it.
 */
import { readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { regExpTest } from "../own-fields.js";
import {
  REASONING_EFFORTS,
  isLoopbackHost,
  type OverlayCapabilities,
  type OverlayModel,
  type ReasoningEffort,
} from "./model-registry-overlay.js";
import { MODELS_DEV_VENDOR_MAP } from "./models-dev.js";

export const IMPORT_FORMATS = ["openai", "openrouter", "models-dev", "litellm"] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

/** The largest body an import reads (LiteLLM's file is ~6 MB and models.dev's ~7 MB today). */
export const IMPORT_MAX_BYTES = 32 * 1024 * 1024;
export const IMPORT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

export interface ImportOptions {
  /** The overlay provider id every imported model is filed under. Required for `openai`; defaults per format. */
  readonly provider?: string;
  /** For multi-provider sources (models.dev, LiteLLM): which source provider to take. */
  readonly sourceProvider?: string;
  /** Keep only ids matching one of these globs (`*` matches anything). */
  readonly only?: readonly string[];
}

export interface ImportSkip {
  readonly id: string;
  readonly reason: string;
}

export type ImportResult =
  | {
      readonly ok: true;
      readonly format: ImportFormat;
      readonly provider: string;
      readonly models: readonly OverlayModel[];
      readonly skipped: readonly ImportSkip[];
    }
  | { readonly ok: false; readonly error: string };

type Plain = { readonly [key: string]: unknown };

function isPlainObject(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: unknown, key: string): unknown {
  return isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === "string" && regExpTest(/^\d+$/, value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= 100_000_000
    ? n
    : undefined;
}

/** A non-negative USD price, scaled by `factor` (1e6 for per-token sources), rounded to 6 decimals. */
function price(value: unknown, factor: number): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return undefined;
  const scaled = Math.round(n * factor * 1_000_000) / 1_000_000;
  return scaled <= 100_000 ? scaled : undefined;
}

function efforts(values: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const known = values.filter(
    (v): v is ReasoningEffort =>
      typeof v === "string" && (REASONING_EFFORTS as readonly string[]).includes(v),
  );
  return known.length > 0
    ? [...new Set(known)].sort(
        (a, b) => REASONING_EFFORTS.indexOf(a) - REASONING_EFFORTS.indexOf(b),
      )
    : undefined;
}

function globMatch(pattern: string, id: string): boolean {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&"))
    .join(".*");
  return regExpTest(new RegExp(`^${escaped}$`, "i"), id);
}

const MODEL_ID_OK = /^[^\s\u0000-\u001f\u007f]{1,200}$/;

function finish(
  format: ImportFormat,
  provider: string,
  candidates: readonly OverlayModel[],
  skipped: ImportSkip[],
  options: ImportOptions,
): ImportResult {
  const only = options.only?.filter((p) => p.trim() !== "") ?? [];
  const seen = new Set<string>();
  const models: OverlayModel[] = [];
  for (const model of candidates) {
    if (!regExpTest(MODEL_ID_OK, model.id)) {
      skipped.push({ id: model.id.slice(0, 60), reason: "not a usable model id" });
      continue;
    }
    if (only.length > 0 && !only.some((pattern) => globMatch(pattern, model.id))) continue;
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    // A source that states more output than window (some do, for routed models) keeps the window only.
    const outputFits =
      model.contextWindow === undefined ||
      model.maxOutputTokens === undefined ||
      model.maxOutputTokens <= model.contextWindow;
    models.push(outputFits ? model : { ...model, maxOutputTokens: model.contextWindow as number });
  }
  return { ok: true, format, provider, models, skipped };
}

function withCaps(
  caps: { -readonly [K in keyof OverlayCapabilities]: OverlayCapabilities[K] },
): OverlayCapabilities | undefined {
  return Object.keys(caps).length > 0 ? caps : undefined;
}

/** Guess the format of a parsed body. */
export function detectImportFormat(body: unknown): ImportFormat | undefined {
  const data = own(body, "data");
  if (Array.isArray(data)) {
    const first = data.find(isPlainObject);
    if (
      first !== undefined &&
      (own(first, "pricing") !== undefined ||
        (own(first, "context_length") !== undefined && own(first, "architecture") !== undefined))
    )
      return "openrouter";
    return "openai";
  }
  if (!isPlainObject(body)) return undefined;
  if (isPlainObject(own(body, "models"))) return "models-dev";
  const values = Object.keys(body)
    .slice(0, 50)
    .map((key) => body[key]);
  if (values.some((value) => isPlainObject(own(value, "models")))) return "models-dev";
  if (
    values.some(
      (value) =>
        own(value, "litellm_provider") !== undefined ||
        own(value, "input_cost_per_token") !== undefined,
    )
  )
    return "litellm";
  return undefined;
}

/** OpenAI-compatible `/v1/models` (also vLLM, LM Studio, Ollama's OpenAI layer, llama.cpp server). */
export function mapOpenAIModels(body: unknown, options: ImportOptions): ImportResult {
  const provider = options.provider;
  if (provider === undefined)
    return {
      ok: false,
      error: "an OpenAI-style model list names no provider: pass --provider <id>",
    };
  const data = own(body, "data");
  if (!Array.isArray(data))
    return { ok: false, error: 'expected {"data": [...]} from a /v1/models endpoint' };
  const skipped: ImportSkip[] = [];
  const models: OverlayModel[] = [];
  for (const entry of data) {
    const id = str(own(entry, "id"));
    if (id === undefined) {
      skipped.push({ id: "(no id)", reason: "entry has no id" });
      continue;
    }
    const contextWindow =
      positiveInt(own(entry, "max_model_len")) ??
      positiveInt(own(entry, "context_length")) ??
      positiveInt(own(entry, "max_context_length"));
    models.push({ id, provider, ...(contextWindow !== undefined ? { contextWindow } : {}) });
  }
  return finish("openai", provider, models, skipped, options);
}

/** OpenRouter `/api/v1/models`: prices are USD per token, as strings. */
export function mapOpenRouterModels(body: unknown, options: ImportOptions): ImportResult {
  const provider = options.provider ?? "openrouter";
  const data = own(body, "data");
  if (!Array.isArray(data))
    return { ok: false, error: 'expected {"data": [...]} from OpenRouter\'s /api/v1/models' };
  const skipped: ImportSkip[] = [];
  const models: OverlayModel[] = [];
  for (const entry of data) {
    const id = str(own(entry, "id"));
    if (id === undefined) {
      skipped.push({ id: "(no id)", reason: "entry has no id" });
      continue;
    }
    const name = str(own(entry, "name"));
    const contextWindow =
      positiveInt(own(entry, "context_length")) ??
      positiveInt(own(own(entry, "top_provider"), "context_length"));
    const maxOutputTokens = positiveInt(own(own(entry, "top_provider"), "max_completion_tokens"));
    const pricing = own(entry, "pricing");
    const input = price(own(pricing, "prompt"), 1_000_000);
    const output = price(own(pricing, "completion"), 1_000_000);
    const params = own(entry, "supported_parameters");
    const inputs = own(own(entry, "architecture"), "input_modalities");
    const reasoning = own(entry, "reasoning");
    const caps: { -readonly [K in keyof OverlayCapabilities]: OverlayCapabilities[K] } = {};
    if (Array.isArray(params)) caps.tools = params.includes("tools");
    if (Array.isArray(inputs)) caps.vision = inputs.includes("image");
    const levels = efforts(own(reasoning, "supported_efforts"));
    if (levels !== undefined) caps.reasoning = levels;
    else if (Array.isArray(params) && params.includes("reasoning")) caps.reasoning = true;
    const defaultEffort = str(own(reasoning, "default_effort"));
    const capabilities = withCaps(caps);
    models.push({
      id,
      provider,
      ...(name !== undefined ? { name: name.slice(0, 120) } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      // OpenRouter marks a routed price (openrouter/auto) with "-1": unknown, not free.
      ...(input !== undefined && output !== undefined ? { pricing: { input, output } } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(defaultEffort !== undefined &&
      (REASONING_EFFORTS as readonly string[]).includes(defaultEffort)
        ? { defaultEffort: defaultEffort as ReasoningEffort }
        : {}),
    });
  }
  return finish("openrouter", provider, models, skipped, options);
}

/** models.dev provider id -> Omega vendor id (the reverse of MODELS_DEV_VENDOR_MAP), or the id itself. */
function omegaVendorForModelsDev(sourceProvider: string): string {
  for (const [vendor, source] of Object.entries(MODELS_DEV_VENDOR_MAP))
    if (source === sourceProvider) return vendor;
  return sourceProvider;
}

/** models.dev: the whole api.json (pass `sourceProvider`) or one provider object. Prices are USD per 1M. */
export function mapModelsDev(body: unknown, options: ImportOptions): ImportResult {
  let providerObject: unknown;
  let sourceId: string | undefined;
  if (isPlainObject(own(body, "models"))) {
    providerObject = body;
    sourceId = str(own(body, "id"));
  } else {
    if (!isPlainObject(body)) return { ok: false, error: "expected models.dev api.json" };
    const wanted =
      options.sourceProvider ??
      (options.provider !== undefined
        ? Object.hasOwn(MODELS_DEV_VENDOR_MAP, options.provider)
          ? MODELS_DEV_VENDOR_MAP[options.provider as keyof typeof MODELS_DEV_VENDOR_MAP]
          : options.provider
        : undefined);
    if (wanted === undefined || !Object.hasOwn(body, wanted)) {
      const ids = Object.keys(body)
        .filter((key) => isPlainObject(own(body[key], "models")))
        .sort();
      return {
        ok: false,
        error:
          wanted === undefined
            ? `models.dev lists ${ids.length} providers; pick one with --source-provider <id> (for example ${ids.slice(0, 6).join(", ")})`
            : `models.dev has no provider "${wanted.slice(0, 60)}"; pick one with --source-provider (for example ${ids.slice(0, 6).join(", ")})`,
      };
    }
    providerObject = body[wanted];
    sourceId = wanted;
  }
  const provider =
    options.provider ?? (sourceId !== undefined ? omegaVendorForModelsDev(sourceId) : undefined);
  if (provider === undefined)
    return { ok: false, error: "the models.dev object names no provider: pass --provider <id>" };
  const modelMap = own(providerObject, "models");
  if (!isPlainObject(modelMap))
    return { ok: false, error: "the models.dev provider has no models" };
  const skipped: ImportSkip[] = [];
  const models: OverlayModel[] = [];
  for (const key of Object.keys(modelMap)) {
    const entry = modelMap[key];
    const id = str(own(entry, "id")) ?? key;
    const type = str(own(entry, "type"));
    if (type !== undefined && type !== "chat" && type !== "text") {
      skipped.push({ id, reason: `${type} model` });
      continue;
    }
    const limit = own(entry, "limit");
    const contextWindow = positiveInt(own(limit, "context"));
    const maxOutputTokens = positiveInt(own(limit, "output"));
    const cost = own(entry, "cost");
    const input = price(own(cost, "input"), 1);
    const output = price(own(cost, "output"), 1);
    const caps: { -readonly [K in keyof OverlayCapabilities]: OverlayCapabilities[K] } = {};
    const toolCall = own(entry, "tool_call");
    if (typeof toolCall === "boolean") caps.tools = toolCall;
    const inputs = own(own(entry, "modalities"), "input");
    if (Array.isArray(inputs)) caps.vision = inputs.includes("image");
    const reasoningOptions = own(entry, "reasoning_options");
    const levels = Array.isArray(reasoningOptions)
      ? efforts(
          own(
            reasoningOptions.find((o) => own(o, "type") === "effort"),
            "values",
          ),
        )
      : undefined;
    const reasoning = own(entry, "reasoning");
    if (levels !== undefined) caps.reasoning = levels;
    else if (typeof reasoning === "boolean") caps.reasoning = reasoning;
    const fast = own(own(own(entry, "experimental"), "modes"), "fast");
    if (isPlainObject(fast)) {
      const tier = str(own(own(own(fast, "provider"), "body"), "service_tier"));
      caps.fast =
        tier !== undefined && regExpTest(/^[A-Za-z0-9._-]{1,40}$/, tier) ? { tier } : true;
    }
    const name = str(own(entry, "name"));
    const capabilities = withCaps(caps);
    models.push({
      id,
      provider,
      ...(name !== undefined ? { name: name.slice(0, 120) } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(input !== undefined && output !== undefined ? { pricing: { input, output } } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
    });
  }
  return finish("models-dev", provider, models, skipped, options);
}

/** LiteLLM model_prices_and_context_window.json: per-token USD; chat models of one `litellm_provider`. */
export function mapLiteLLM(body: unknown, options: ImportOptions): ImportResult {
  if (!isPlainObject(body))
    return { ok: false, error: "expected LiteLLM's model_prices_and_context_window.json" };
  const source = options.sourceProvider ?? options.provider;
  if (source === undefined) {
    const providers = [
      ...new Set(
        Object.keys(body)
          .filter((key) => key !== "sample_spec")
          .map((key) => str(own(body[key], "litellm_provider")))
          .filter((p): p is string => p !== undefined),
      ),
    ].sort();
    return {
      ok: false,
      error: `LiteLLM lists ${providers.length} providers; pick one with --source-provider <litellm_provider> (for example ${providers.slice(0, 6).join(", ")})`,
    };
  }
  const provider = options.provider ?? source;
  const skipped: ImportSkip[] = [];
  const models: OverlayModel[] = [];
  for (const key of Object.keys(body)) {
    if (key === "sample_spec") continue;
    const entry = body[key];
    if (str(own(entry, "litellm_provider")) !== source) continue;
    const mode = str(own(entry, "mode"));
    if (mode !== undefined && mode !== "chat" && mode !== "responses") {
      skipped.push({ id: key, reason: `${mode} model` });
      continue;
    }
    const id = key.startsWith(`${source}/`) ? key.slice(source.length + 1) : key;
    const contextWindow =
      positiveInt(own(entry, "max_input_tokens")) ?? positiveInt(own(entry, "max_tokens"));
    const maxOutputTokens = positiveInt(own(entry, "max_output_tokens"));
    const input = price(own(entry, "input_cost_per_token"), 1_000_000);
    const output = price(own(entry, "output_cost_per_token"), 1_000_000);
    const caps: { -readonly [K in keyof OverlayCapabilities]: OverlayCapabilities[K] } = {};
    const tools = own(entry, "supports_function_calling");
    if (typeof tools === "boolean") caps.tools = tools;
    const vision = own(entry, "supports_vision");
    if (typeof vision === "boolean") caps.vision = vision;
    const reasoning = own(entry, "supports_reasoning");
    if (typeof reasoning === "boolean") caps.reasoning = reasoning;
    const capabilities = withCaps(caps);
    models.push({
      id,
      provider,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(input !== undefined && output !== undefined ? { pricing: { input, output } } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
    });
  }
  if (models.length === 0 && skipped.length === 0)
    return { ok: false, error: `LiteLLM has no models for provider "${source.slice(0, 60)}"` };
  return finish("litellm", provider, models, skipped, options);
}

/** Map a parsed body with the named (or detected) format. */
export function mapImport(
  body: unknown,
  format: ImportFormat | undefined,
  options: ImportOptions,
): ImportResult {
  const chosen = format ?? detectImportFormat(body);
  switch (chosen) {
    case "openai":
      return mapOpenAIModels(body, options);
    case "openrouter":
      return mapOpenRouterModels(body, options);
    case "models-dev":
      return mapModelsDev(body, options);
    case "litellm":
      return mapLiteLLM(body, options);
    default:
      return {
        ok: false,
        error: `could not tell the format; pass --format ${IMPORT_FORMATS.join("|")}`,
      };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading a source
// ---------------------------------------------------------------------------------------------------------------

export interface ReadImportSourceOptions {
  readonly fetch?: typeof fetch;
  /** Request headers for a provider's own models endpoint (`--discover`); never used for a third-party URL. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Allow `http://` to a loopback host (a local server's `/v1/models`, `--discover` only). */
  readonly allowLoopbackHttp?: boolean;
  readonly timeoutMs?: number;
}

export type ImportSourceRead =
  | { readonly ok: true; readonly body: unknown; readonly from: string }
  | { readonly ok: false; readonly error: string };

function urlProblem(raw: string, allowLoopbackHttp: boolean): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "is not a valid URL";
  }
  if (parsed.username !== "" || parsed.password !== "")
    return "must not carry a user name or password";
  if (parsed.protocol === "https:") return undefined;
  if (parsed.protocol === "http:" && allowLoopbackHttp && isLoopbackHost(parsed.hostname))
    return undefined;
  return "must use https:// (imports never fetch over plain http)";
}

/** Host names that reach this machine or a cloud metadata service, whatever they resolve to. */
const LOCAL_HOST_NAMES: ReadonlySet<string> = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

/**
 * Whether a URL host is this machine or a private network: `localhost`, `*.localhost` and cloud metadata names, an
 * IPv4 address in 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16 or 224/3 and above, any IPv6
 * address outside 2000::/3 (so ::1, fc00::/7, fe80::/10 and IPv4-mapped forms), and the 6to4 (2002::/16) and Teredo
 * (2001:0::/32) ranges, which carry an IPv4 address inside. The URL parser has already written an IPv4 host in dotted
 * form (`2130706433` and `0x7f.1` become `127.0.0.1`). A DNS name is judged by its spelling; it is not resolved here.
 */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (host === "" || LOCAL_HOST_NAMES.has(host) || host.endsWith(".localhost")) return true;
  const family = isIP(host);
  if (family === 6)
    return !regExpTest(/^[23][0-9a-f]{3}:/, host) || regExpTest(/^(?:2002:|2001:0?:)/, host);
  if (family !== 4) return false;
  const [a = 0, b = 0] = host.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Why a redirect to `target` is not followed, given the URL first asked for (`first`); undefined to follow it. A URL
 * on this machine (a local server) may redirect anywhere {@link urlProblem} allows. Any other may not send the
 * request to this machine or a private network address, except to its own host.
 */
function redirectProblem(target: string, prev: string, first: string): string | undefined {
  const origin = new URL(first);
  const prior = new URL(prev);
  const to = new URL(target);
  if (isLoopbackHost(origin.hostname) && isLoopbackHost(prior.hostname)) {
    if (isLoopbackHost(to.hostname) || !isLocalOrPrivateHost(to.hostname)) return undefined;
    return "goes from a loopback URL to a non-loopback local or private network address, so it was not followed";
  }
  if (!isLocalOrPrivateHost(to.hostname)) return undefined;
  return "goes from a remote host to this machine or a private network address, so it was not followed";
}

async function readCapped(response: Response): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > IMPORT_MAX_BYTES) return undefined;
  if (response.body === null || typeof response.body.getReader !== "function") {
    const text = await response.text();
    return text.length > IMPORT_MAX_BYTES ? undefined : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > IMPORT_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Read an import source: an `https://` URL or a local file. JSON only. A URL never receives credentials unless the
 * caller passes `headers` for a provider's own endpoint (discover).
 */
export async function readImportSource(
  source: string,
  options: ReadImportSourceOptions = {},
): Promise<ImportSourceRead> {
  const trimmed = source.trim();
  const looksLikeUrl = regExpTest(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, trimmed);
  let text: string | undefined;
  let from = trimmed;
  if (looksLikeUrl) {
    const fetchImpl = options.fetch ?? fetch;
    let url = trimmed;
    let prev = trimmed;
    for (let hop = 0; ; hop += 1) {
      const allowLoopbackHop =
        options.allowLoopbackHttp === true &&
        (hop === 0 ||
          (isLoopbackHost(new URL(trimmed).hostname) && isLoopbackHost(new URL(prev).hostname)));
      const problem =
        urlProblem(url, allowLoopbackHop) ??
        (hop > 0 ? redirectProblem(url, prev, trimmed) : undefined);
      if (problem !== undefined)
        return { ok: false, error: `${hop === 0 ? "the URL" : "a redirect"} ${problem}` };
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          redirect: "manual",
          headers: { accept: "application/json", ...(hop === 0 ? (options.headers ?? {}) : {}) },
          signal: AbortSignal.timeout(options.timeoutMs ?? IMPORT_TIMEOUT_MS),
        });
      } catch (error) {
        return {
          ok: false,
          error: `could not fetch it (${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error"})`,
        };
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (location === null || hop >= MAX_REDIRECTS)
          return {
            ok: false,
            error: `too many redirects, or a redirect without a target (HTTP ${response.status})`,
          };
        prev = url;
        url = new URL(location, url).toString();
        continue;
      }
      if (!response.ok) return { ok: false, error: `the server answered HTTP ${response.status}` };
      text = await readCapped(response);
      if (text === undefined)
        return {
          ok: false,
          error: `the response is larger than ${IMPORT_MAX_BYTES / (1024 * 1024)} MB`,
        };
      from = url;
      break;
    }
  } else {
    try {
      const info = await stat(trimmed);
      if (!info.isFile()) return { ok: false, error: `${trimmed} is not a file` };
      if (info.size > IMPORT_MAX_BYTES)
        return {
          ok: false,
          error: `${trimmed} is larger than ${IMPORT_MAX_BYTES / (1024 * 1024)} MB`,
        };
      text = await readFile(trimmed, "utf8");
    } catch (error) {
      return {
        ok: false,
        error: `could not read ${trimmed} (${(error as NodeJS.ErrnoException).code ?? "read error"})`,
      };
    }
  }
  try {
    return { ok: true, body: JSON.parse(text) as unknown, from };
  } catch {
    return { ok: false, error: "the source is not JSON" };
  }
}
