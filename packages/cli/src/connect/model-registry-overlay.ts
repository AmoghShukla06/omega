/**
 * The user-editable model registry: an overlay file a person (or `omega models …` / `omega providers add …`) edits
 * to add providers, add or change models, hide models and tune compaction, without waiting for a release.
 *
 *   ~/.omega/models.json            the global overlay (also models.yaml / models.yml); profile-scoped like the
 *                                   rest of the Omega home
 *   <project>/.omega/models.json    the project overlay; its models, hiding and compaction win over the global ones, field
 *                                   by field, but it cannot change a provider the global one defines
 *
 * The overlay is layered OVER the built-in and refreshed catalog at read time, by the thin hooks in
 * chat/tui/model-catalog.ts, chat/tui/context-ledger.ts, chat/custom-providers/load.ts and the compaction call
 * sites. Nothing here writes to the models.dev cache, so a catalog refresh never erases an overlay entry.
 *
 * Security rules this module enforces:
 * - The file never holds a key. A provider's `auth` names an environment variable (`{ "env": "NAME" }`) or a stored
 *   credential in the existing secret store (`{ "credential": "<account id>" }`), or says the endpoint is keyless.
 *   Header values that look like key material, and auth-like header names with a literal value, are refused.
 * - A provider's base URL is `https://`, or `http://` to a loopback host only (a key never crosses a network in
 *   plain text), and carries no user info.
 * - An overlay cannot redefine a built-in vendor id, and cannot use the name of one of Omega's own chat backends
 *   (gateway, vertex, echo, injected, claude-code) as a provider id.
 * - A project overlay takes effect only in a folder the person trusted (`/trust`): its models, hidden models and
 *   compaction are not applied there otherwise, and its providers are listed but stay inactive. A cloned repository
 *   must not be able to point a key at a host of its choosing, nor shrink a session's window or force its folds.
 * - A provider's connection (base URL, auth, headers) comes from one layer, never a mix: a project entry for a provider the
 *   global file defines is refused, and the person's own stays in use ({@link RefusedProjectProvider}).
 *   project-provider-boundary.ts holds what a project's own provider may use.
 * - A chat session's lookups are scoped to the provider it runs on; a session on a backend no entry is filed under
 *   (gateway, vertex, echo, injected, claude-code) takes no model entry at all.
 *
 * Validation is strict: an unknown key is an error (it is almost always a typo), every error names its path, and a
 * file with any error is not applied (the catalog stands alone) until it is fixed.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseFrontmatterYaml } from "@omega/core";
import { editOverlayYaml, OverlayYamlEditError } from "./overlay-yaml-edit.js";
import { connectHomeDir, isConnectVendor } from "./store.js";
import { regExpTest } from "../own-fields.js";
import { isEnvironmentVariableName } from "../environment-variable-name.js";
import { isCredentialKeyName, looksLikeSecretValue } from "../chat/credential-value.js";
import { directoryTrustAllowsRelaxations } from "../chat/directory-trust.js";

/** The overlay format version a file may declare. */
export const MODEL_REGISTRY_OVERLAY_VERSION = 1;

/** File names an overlay layer is read from, in this order; more than one in the same directory is an error. */
export const MODEL_REGISTRY_FILE_NAMES = ["models.json", "models.yaml", "models.yml"] as const;

/** `global` is the Omega home; `project` is `<project>/.omega` and wins over `global`. */
export type OverlayLayer = "global" | "project";

/** Reasoning effort levels a model can declare, lowest first. `max` is the top level some vendors offer. */
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * How a fold treats the turns it folds:
 * - `summarize`: older turns become one summary; the last few messages stay as written (the long-standing default).
 * - `keep-recent`: the last `keepRecentTurns` turns (default 4) stay as written, everything before them is summarized.
 * - `tool-gist`: as `summarize`, and the summary keeps a one-line gist of every tool result (what ran, on what, and
 *   the outcome), so later turns can still cite what tools found.
 */
export const COMPACTION_STRATEGIES = ["summarize", "keep-recent", "tool-gist"] as const;
export type CompactionStrategy = (typeof COMPACTION_STRATEGIES)[number];

/** Defaults the TUI and line-mode chat used before the overlay existed; an empty overlay changes nothing. */
export const DEFAULT_AUTO_COMPACT_PERCENT = 90;
export const DEFAULT_FORECAST_PERCENT = 70;
export const DEFAULT_KEEP_RECENT_TURNS = 4;

export interface CompactionSettings {
  /** Fill percentage of the context window at which chat folds automatically (or asks, when folds are manual). */
  readonly autoCompactPercent?: number;
  /** Fill percentage at which chat prints the `/compact --dry-run` forecast; below `autoCompactPercent`. */
  readonly forecastPercent?: number;
  readonly strategy?: CompactionStrategy;
  /** Turns kept as written by a fold (`keep-recent`; also honoured by the other strategies when set). */
  readonly keepRecentTurns?: number;
  /** Optional model id used only for the summary call; the active answer model is unchanged. */
  readonly fastModel?: string;
}

/** The effective compaction settings for one model, with where they came from. */
export interface ResolvedCompactionSettings {
  readonly autoCompactPercent: number;
  readonly forecastPercent: number;
  readonly strategy: CompactionStrategy;
  /** Undefined: bare `/compact` keeps its default split (the last 4 messages). */
  readonly keepRecentTurns?: number;
  /** Optional model id used only for the summary call; the active answer model is unchanged. */
  readonly fastModel?: string;
  readonly source: "default" | "overlay" | "model";
}

export type OverlayAuth =
  { readonly env: string } | { readonly credential: string } | { readonly none: true };

/** A header value: a literal (never key material) or the name of an environment variable that holds it. */
export type OverlayHeaderValue = string | { readonly env: string };

export interface OverlayProvider {
  readonly label?: string;
  readonly kind?: "openai-compatible";
  readonly baseUrl: string;
  /** Absent: the endpoint is keyless (a local server). */
  readonly auth?: OverlayAuth;
  readonly headers?: Readonly<Record<string, OverlayHeaderValue>>;
  readonly capabilities?: OverlayCapabilities;
  readonly defaultModel?: string;
}

export interface OverlayPricing {
  /** USD per 1M input tokens. */
  readonly input: number;
  /** USD per 1M output tokens. */
  readonly output: number;
}

export interface OverlayFastCapability {
  /** The id of a faster variant of this model. */
  readonly variant?: string;
  /** The provider service tier that runs this model faster (`priority`, `flex`, …). */
  readonly tier?: string;
}

export type OverlayTokenParameter = "max_tokens" | "max_completion_tokens" | "max_output_tokens";
export type OverlayReasoningField = "reasoning_effort" | "reasoning" | "none";

export interface OverlayCapabilities {
  readonly tools?: boolean;
  readonly vision?: boolean;
  /** `true` (reasons, levels not stated), `false`, or the effort levels it takes (`["low","high","max"]`). */
  readonly reasoning?: boolean | readonly ReasoningEffort[];
  readonly temperature?: boolean;
  readonly tokenParameter?: OverlayTokenParameter;
  readonly toolChoice?: boolean;
  readonly strictTools?: boolean | null;
  readonly reasoningField?: OverlayReasoningField;
  readonly fast?: boolean | OverlayFastCapability;
}

export interface OverlayModel {
  readonly id: string;
  /** A built-in vendor id (`openai`, `anthropic`, …) or a provider defined in an overlay. */
  readonly provider: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  /** Absent: the price is unknown (shown as such; never guessed). */
  readonly pricing?: OverlayPricing;
  readonly capabilities?: OverlayCapabilities;
  readonly defaultEffort?: ReasoningEffort;
  readonly hidden?: boolean;
  readonly compaction?: CompactionSettings;
}

export interface ModelRegistryOverlayDocument {
  readonly version?: 1;
  readonly providers?: Readonly<Record<string, OverlayProvider>>;
  readonly models?: readonly OverlayModel[];
  /** `provider/model` or a bare model id; `*` matches any run of characters. */
  readonly hide?: readonly string[];
  readonly compaction?: CompactionSettings;
}

export type OverlayValidation =
  | { readonly ok: true; readonly doc: ModelRegistryOverlayDocument }
  | { readonly ok: false; readonly errors: readonly string[] };

// ---------------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------------

const PROVIDER_ID_SHAPE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL_ID_SHAPE = /^[^\s\u0000-\u001f\u007f]{1,200}$/;
/** Ids that would name an Object.prototype member when used as a record key. */
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/**
 * Omega's own chat backends, which are not providers an entry can be filed under: the Future AGI gateway and Vertex
 * serve other providers' models, `echo` is the placeholder with no model (no `--backend`, the keyless fallback), and
 * `injected` is a provider a test or an embedding host passed in. The file and `omega providers add --id` refuse
 * them as provider ids, and a chat session on one takes no model entry (see {@link overlaySessionVendor}).
 * `claude-code` runs the person's own local Claude Code CLI (`omega chat --backend claude-code`), which picks its
 * own Anthropic model and window.
 */
export const RESERVED_BACKEND_NAMES = [
  "gateway",
  "vertex",
  "echo",
  "injected",
  "claude-code",
] as const;

/** Whether a name is one of {@link RESERVED_BACKEND_NAMES} (case and surrounding spaces ignored). */
export function isReservedBackendName(name: string): boolean {
  return (RESERVED_BACKEND_NAMES as readonly string[]).includes(name.trim().toLowerCase());
}

function reservedNameProblem(name: string): string {
  return `"${printable(name)}" is reserved for one of Omega's own chat backends (${RESERVED_BACKEND_NAMES.join(", ")})`;
}
const HEADER_NAME_SHAPE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const TIER_SHAPE = /^[A-Za-z0-9._-]{1,40}$/;
/** Header names that carry credentials: their value must come from an environment variable. */
const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "cookie",
  "x-auth-token",
]);
/** The most tokens a window or output limit may claim (100M); a typo with three extra zeros is caught. */
const MAX_TOKENS = 100_000_000;
/** The highest USD-per-1M price accepted; anything above is a unit mistake (per-token prices pasted as per-1M). */
const MAX_PRICE_PER_1M = 100_000;

type Plain = { readonly [key: string]: unknown };

function isPlainObject(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: Plain, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function unknownKeys(value: Plain, allowed: readonly string[], at: string, errors: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      errors.push(`${at}: unknown key "${printable(key)}" (allowed: ${allowed.join(", ")})`);
  }
}

/** Text safe to put in an error line: control characters removed, long values cut. */
function printable(text: string): string {
  const clean = [...text].filter((ch) => ch >= " " && ch !== "\u007f").join("");
  return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
}

function isPositiveInt(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function validateCompaction(
  raw: unknown,
  at: string,
  errors: string[],
): CompactionSettings | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push(`${at}: must be an object`);
    return undefined;
  }
  unknownKeys(
    raw,
    ["autoCompactPercent", "forecastPercent", "strategy", "keepRecentTurns", "fastModel"],
    at,
    errors,
  );
  const out: { -readonly [K in keyof CompactionSettings]: CompactionSettings[K] } = {};
  const auto = own(raw, "autoCompactPercent");
  if (auto !== undefined) {
    if (!isPositiveInt(auto, 100))
      errors.push(`${at}.autoCompactPercent: must be a whole number from 1 to 100`);
    else out.autoCompactPercent = auto;
  }
  const forecast = own(raw, "forecastPercent");
  if (forecast !== undefined) {
    if (!isPositiveInt(forecast, 100))
      errors.push(`${at}.forecastPercent: must be a whole number from 1 to 100`);
    else out.forecastPercent = forecast;
  }
  if (
    out.autoCompactPercent !== undefined &&
    out.forecastPercent !== undefined &&
    out.forecastPercent >= out.autoCompactPercent
  ) {
    errors.push(
      `${at}.forecastPercent: must be below autoCompactPercent (${out.autoCompactPercent})`,
    );
  }
  const strategy = own(raw, "strategy");
  if (strategy !== undefined) {
    if (
      typeof strategy !== "string" ||
      !(COMPACTION_STRATEGIES as readonly string[]).includes(strategy)
    ) {
      errors.push(`${at}.strategy: must be one of ${COMPACTION_STRATEGIES.join(", ")}`);
    } else out.strategy = strategy as CompactionStrategy;
  }
  const keep = own(raw, "keepRecentTurns");
  if (keep !== undefined) {
    if (typeof keep !== "number" || !Number.isSafeInteger(keep) || keep < 0 || keep > 1000) {
      errors.push(`${at}.keepRecentTurns: must be a whole number from 0 to 1000`);
    } else out.keepRecentTurns = keep;
  }
  const fastModel = own(raw, "fastModel");
  if (fastModel !== undefined) {
    if (typeof fastModel !== "string" || fastModel.trim().length === 0 || fastModel.length > 200 || /[\s\u0000-\u001f\u007f]/u.test(fastModel)) {
      errors.push(`${at}.fastModel: must be a non-empty model id without whitespace`);
    } else out.fastModel = fastModel;
  }
  return out;
}

/** White space, control and invisible characters, and a backslash: URL parsing drops or rewrites each of them. */
const REWRITTEN_URL_CHARACTER = /[\s\\\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/u;

/**
 * The address requests to `baseUrl` go to, as text: parsed, so a host with letters outside ASCII is in its `xn--` form
 * and an escaped character in the host is the character it stands for. Every screen that names a provider's address
 * prints this, not the text from the file.
 */
export function connectedAddress(baseUrl: string): string {
  try {
    return new URL(baseUrl).href.replace(/\/+$/, "");
  } catch {
    return baseUrl;
  }
}

/**
 * Why a new address, or one in a project's file, is refused though URL parsing takes it. The person's own file may hold
 * such an address: it worked before this check, and every screen shows the address it is parsed to.
 */
export function baseUrlCharacterProblem(raw: string): string | undefined {
  return regExpTest(REWRITTEN_URL_CHARACTER, raw.trim())
    ? "must not contain spaces, invisible characters or a backslash"
    : undefined;
}

/** `https://`, or `http://` to a loopback host; no user info. Returns an error text, or undefined when acceptable. */
export function baseUrlProblem(raw: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "must be an absolute URL such as https://api.example.com/v1";
  }
  if (parsed.username !== "" || parsed.password !== "")
    return "must not carry a user name or password (put the key in an env var or the secret store)";
  for (const [name, value] of parsed.searchParams) {
    if (isCredentialKeyName(name) || looksLikeSecretValue(value))
      return "must not carry a key in its query string (put the key in an env var or the secret store)";
  }
  if (parsed.protocol === "https:") return undefined;
  if (parsed.protocol === "http:") {
    return isLoopbackHost(parsed.hostname)
      ? undefined
      : "must use https:// (http:// is accepted only for localhost, 127.0.0.1 and ::1)";
  }
  return "must use https:// (or http:// to localhost)";
}

/** True for `localhost`, `127.x.x.x` and `::1`. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || regExpTest(/^127(?:\.\d{1,3}){3}$/, host);
}

function validateAuth(raw: unknown, at: string, errors: string[]): OverlayAuth | undefined {
  if (raw === undefined) return undefined;
  if (raw === "none") return { none: true };
  if (!isPlainObject(raw)) {
    errors.push(
      `${at}: must be {"env": "NAME"}, {"credential": "<account id>"} or "none" (keys never go in this file)`,
    );
    return undefined;
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || !["env", "credential", "none"].includes(keys[0]!)) {
    errors.push(
      `${at}: must have exactly one of env, credential or none (keys never go in this file)`,
    );
    return undefined;
  }
  const env = own(raw, "env");
  if (env !== undefined) {
    if (typeof env !== "string" || !isEnvironmentVariableName(env)) {
      errors.push(
        `${at}.env: must be an environment variable NAME such as MY_PROVIDER_API_KEY, not a key`,
      );
      return undefined;
    }
    return { env };
  }
  const credential = own(raw, "credential");
  if (credential !== undefined) {
    // An account id (acct_<provider>_<8 hex>) is never key-shaped; a pasted key is refused, unprinted.
    if (
      typeof credential !== "string" ||
      !regExpTest(/^[A-Za-z0-9._:-]{1,120}$/, credential) ||
      looksLikeSecretValue(credential)
    ) {
      errors.push(
        `${at}.credential: must be a stored account id (see omega providers list), not a key`,
      );
      return undefined;
    }
    return { credential };
  }
  if (own(raw, "none") !== true) {
    errors.push(`${at}.none: must be true`);
    return undefined;
  }
  return { none: true };
}

function validateHeaders(
  raw: unknown,
  at: string,
  errors: string[],
): Record<string, OverlayHeaderValue> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push(`${at}: must be an object of header names to values`);
    return undefined;
  }
  const out: Record<string, OverlayHeaderValue> = Object.create(null) as Record<
    string,
    OverlayHeaderValue
  >;
  for (const name of Object.keys(raw)) {
    const value = raw[name];
    const where = `${at}.${printable(name)}`;
    if (!regExpTest(HEADER_NAME_SHAPE, name)) {
      errors.push(`${where}: is not a valid header name`);
      continue;
    }
    if (isPlainObject(value)) {
      const env = own(value, "env");
      if (
        Object.keys(value).length !== 1 ||
        typeof env !== "string" ||
        !isEnvironmentVariableName(env)
      ) {
        errors.push(`${where}: must be a string or {"env": "NAME"}`);
        continue;
      }
      out[name] = { env };
      continue;
    }
    if (typeof value !== "string" || value.length > 512) {
      errors.push(`${where}: must be a string (at most 512 characters) or {"env": "NAME"}`);
      continue;
    }
    if (AUTH_HEADER_NAMES.has(name.toLowerCase()) || isCredentialKeyName(name)) {
      errors.push(
        `${where}: carries a credential; use {"env": "NAME"} so the value never sits in this file`,
      );
      continue;
    }
    if (looksLikeSecretValue(value)) {
      errors.push(
        `${where}: looks like key material; use {"env": "NAME"} so it never sits in this file`,
      );
      continue;
    }
    out[name] = value;
  }
  return out;
}

function validateProvider(
  id: string,
  raw: unknown,
  at: string,
  errors: string[],
): OverlayProvider | undefined {
  if (!regExpTest(PROVIDER_ID_SHAPE, id) || RESERVED_KEYS.has(id)) {
    errors.push(
      `${at}: provider id must be lower case letters, digits, ".", "_" or "-" (at most 64 characters)`,
    );
    return undefined;
  }
  // Omega's own backend names (vertex is also a Connect vendor) are refused as reserved first.
  if (isReservedBackendName(id)) {
    errors.push(`${at}: ${reservedNameProblem(id)}; pick another id`);
    return undefined;
  }
  if (isConnectVendor(id)) {
    errors.push(
      `${at}: "${id}" is a built-in provider; pick another id (models for it go under "models" with "provider": "${id}")`,
    );
    return undefined;
  }
  if (!isPlainObject(raw)) {
    errors.push(`${at}: must be an object`);
    return undefined;
  }
  unknownKeys(raw, ["label", "kind", "baseUrl", "auth", "headers", "capabilities", "defaultModel"], at, errors);
  const kind = own(raw, "kind");
  if (kind !== undefined && kind !== "openai-compatible")
    errors.push(`${at}.kind: only "openai-compatible" is supported`);
  const baseUrl = own(raw, "baseUrl");
  let base: string | undefined;
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
    errors.push(
      `${at}.baseUrl: is required (the OpenAI-compatible endpoint, such as https://api.example.com/v1)`,
    );
  } else {
    const problem = baseUrlProblem(baseUrl.trim());
    if (problem !== undefined) errors.push(`${at}.baseUrl: ${problem}`);
    else base = withoutTrailingSlashes(baseUrl.trim());
  }
  const label = own(raw, "label");
  if (
    label !== undefined &&
    (typeof label !== "string" || label.trim() === "" || label.length > 80)
  )
    errors.push(`${at}.label: must be a short non-empty string`);
  const defaultModel = own(raw, "defaultModel");
  if (
    defaultModel !== undefined &&
    (typeof defaultModel !== "string" || !regExpTest(MODEL_ID_SHAPE, defaultModel))
  )
    errors.push(`${at}.defaultModel: must be a model id`);
  const auth = validateAuth(own(raw, "auth"), `${at}.auth`, errors);
  const headers = validateHeaders(own(raw, "headers"), `${at}.headers`, errors);
  const capabilities = validateCapabilities(own(raw, "capabilities"), `${at}.capabilities`, errors);
  if (base === undefined) return undefined;
  return {
    ...(typeof label === "string" ? { label: label.trim() } : {}),
    ...(kind !== undefined ? { kind: "openai-compatible" as const } : {}),
    baseUrl: base,
    ...(auth !== undefined ? { auth } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(typeof defaultModel === "string" ? { defaultModel } : {}),
  };
}

function validateCapabilities(
  raw: unknown,
  at: string,
  errors: string[],
): OverlayCapabilities | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push(`${at}: must be an object`);
    return undefined;
  }
  unknownKeys(raw, ["tools", "vision", "reasoning", "temperature", "tokenParameter", "toolChoice", "strictTools", "reasoningField", "fast"], at, errors);
  const out: { -readonly [K in keyof OverlayCapabilities]: OverlayCapabilities[K] } = {};
  for (const flag of ["tools", "vision"] as const) {
    const value = own(raw, flag);
    if (value === undefined) continue;
    if (typeof value !== "boolean") errors.push(`${at}.${flag}: must be true or false`);
    else out[flag] = value;
  }
  const reasoning = own(raw, "reasoning");
  if (reasoning !== undefined) {
    if (typeof reasoning === "boolean") out.reasoning = reasoning;
    else if (
      Array.isArray(reasoning) &&
      reasoning.every(
        (level) =>
          typeof level === "string" && (REASONING_EFFORTS as readonly string[]).includes(level),
      )
    ) {
      out.reasoning = [...new Set(reasoning as ReasoningEffort[])].sort(
        (a, b) => REASONING_EFFORTS.indexOf(a) - REASONING_EFFORTS.indexOf(b),
      );
    } else
      errors.push(
        `${at}.reasoning: must be true, false or a list of ${REASONING_EFFORTS.join(", ")}`,
      );
  }
  for (const flag of ["temperature", "toolChoice"] as const) {
    const value = own(raw, flag);
    if (value !== undefined) {
      if (typeof value !== "boolean") errors.push(`${at}.${flag}: must be true or false`);
      else out[flag] = value;
    }
  }
  const tokenParameter = own(raw, "tokenParameter");
  if (tokenParameter !== undefined) {
    if (typeof tokenParameter !== "string" || !["max_tokens", "max_completion_tokens", "max_output_tokens"].includes(tokenParameter))
      errors.push(`${at}.tokenParameter: must be max_tokens, max_completion_tokens or max_output_tokens`);
    else out.tokenParameter = tokenParameter as OverlayTokenParameter;
  }
  const strictTools = own(raw, "strictTools");
  if (strictTools !== undefined) {
    if (strictTools !== null && typeof strictTools !== "boolean") errors.push(`${at}.strictTools: must be true, false or null`);
    else out.strictTools = strictTools;
  }
  const reasoningField = own(raw, "reasoningField");
  if (reasoningField !== undefined) {
    if (typeof reasoningField !== "string" || !["reasoning_effort", "reasoning", "none"].includes(reasoningField))
      errors.push(`${at}.reasoningField: must be reasoning_effort, reasoning or none`);
    else out.reasoningField = reasoningField as OverlayReasoningField;
  }
  const fast = own(raw, "fast");
  if (fast !== undefined) {
    if (typeof fast === "boolean") out.fast = fast;
    else if (isPlainObject(fast)) {
      unknownKeys(fast, ["variant", "tier"], `${at}.fast`, errors);
      const variant = own(fast, "variant");
      const tier = own(fast, "tier");
      if (
        variant !== undefined &&
        (typeof variant !== "string" || !regExpTest(MODEL_ID_SHAPE, variant))
      )
        errors.push(`${at}.fast.variant: must be a model id`);
      if (tier !== undefined && (typeof tier !== "string" || !regExpTest(TIER_SHAPE, tier)))
        errors.push(`${at}.fast.tier: must be a tier name such as priority`);
      out.fast = {
        ...(typeof variant === "string" ? { variant } : {}),
        ...(typeof tier === "string" ? { tier } : {}),
      };
    } else
      errors.push(`${at}.fast: must be true, false or {"variant": "<model id>", "tier": "<tier>"}`);
  }
  return out;
}

function validatePricing(raw: unknown, at: string, errors: string[]): OverlayPricing | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push(`${at}: must be {"input": <USD per 1M>, "output": <USD per 1M>}`);
    return undefined;
  }
  unknownKeys(raw, ["input", "output"], at, errors);
  const input = own(raw, "input");
  const output = own(raw, "output");
  const okPrice = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_1M;
  if (!okPrice(input))
    errors.push(`${at}.input: must be USD per 1M input tokens (0 to ${MAX_PRICE_PER_1M})`);
  if (!okPrice(output))
    errors.push(`${at}.output: must be USD per 1M output tokens (0 to ${MAX_PRICE_PER_1M})`);
  return okPrice(input) && okPrice(output) ? { input, output } : undefined;
}

function validateModel(raw: unknown, at: string, errors: string[]): OverlayModel | undefined {
  if (!isPlainObject(raw)) {
    errors.push(`${at}: must be an object with at least "id" and "provider"`);
    return undefined;
  }
  unknownKeys(
    raw,
    [
      "id",
      "provider",
      "name",
      "contextWindow",
      "maxOutputTokens",
      "pricing",
      "capabilities",
      "defaultEffort",
      "hidden",
      "compaction",
    ],
    at,
    errors,
  );
  const id = own(raw, "id");
  const provider = own(raw, "provider");
  const before = errors.length;
  if (typeof id !== "string" || !regExpTest(MODEL_ID_SHAPE, id) || RESERVED_KEYS.has(id))
    errors.push(
      `${at}.id: is required (the model id the provider expects, at most 200 characters, no spaces)`,
    );
  if (typeof provider !== "string" || !regExpTest(PROVIDER_ID_SHAPE, provider))
    errors.push(
      `${at}.provider: is required (a built-in vendor such as openai, or a provider id from "providers")`,
    );
  else if (isReservedBackendName(provider))
    errors.push(
      `${at}.provider: ${reservedNameProblem(provider)}, which serve other providers' models; name the provider that serves this one`,
    );
  const name = own(raw, "name");
  if (name !== undefined && (typeof name !== "string" || name.trim() === "" || name.length > 120))
    errors.push(`${at}.name: must be a short non-empty string`);
  const contextWindow = own(raw, "contextWindow");
  if (contextWindow !== undefined && !isPositiveInt(contextWindow, MAX_TOKENS))
    errors.push(`${at}.contextWindow: must be a whole number of tokens from 1 to ${MAX_TOKENS}`);
  const maxOutputTokens = own(raw, "maxOutputTokens");
  if (maxOutputTokens !== undefined && !isPositiveInt(maxOutputTokens, MAX_TOKENS))
    errors.push(`${at}.maxOutputTokens: must be a whole number of tokens from 1 to ${MAX_TOKENS}`);
  if (
    isPositiveInt(contextWindow, MAX_TOKENS) &&
    isPositiveInt(maxOutputTokens, MAX_TOKENS) &&
    maxOutputTokens > contextWindow
  ) {
    errors.push(`${at}.maxOutputTokens: must not exceed contextWindow (${contextWindow})`);
  }
  const pricing = validatePricing(own(raw, "pricing"), `${at}.pricing`, errors);
  const capabilities = validateCapabilities(own(raw, "capabilities"), `${at}.capabilities`, errors);
  const defaultEffort = own(raw, "defaultEffort");
  if (
    defaultEffort !== undefined &&
    (typeof defaultEffort !== "string" ||
      !(REASONING_EFFORTS as readonly string[]).includes(defaultEffort))
  ) {
    errors.push(`${at}.defaultEffort: must be one of ${REASONING_EFFORTS.join(", ")}`);
  }
  const hidden = own(raw, "hidden");
  if (hidden !== undefined && typeof hidden !== "boolean")
    errors.push(`${at}.hidden: must be true or false`);
  const compaction = validateCompaction(own(raw, "compaction"), `${at}.compaction`, errors);
  if (errors.length > before) return undefined;
  return {
    id: id as string,
    provider: provider as string,
    ...(typeof name === "string" ? { name: name.trim() } : {}),
    ...(typeof contextWindow === "number" ? { contextWindow } : {}),
    ...(typeof maxOutputTokens === "number" ? { maxOutputTokens } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(typeof defaultEffort === "string"
      ? { defaultEffort: defaultEffort as ReasoningEffort }
      : {}),
    ...(typeof hidden === "boolean" ? { hidden } : {}),
    ...(compaction !== undefined ? { compaction } : {}),
  };
}

/** Validate a parsed overlay document strictly. Every problem is reported, each with its path. */
export function validateModelRegistryOverlay(raw: unknown): OverlayValidation {
  const errors: string[] = [];
  if (!isPlainObject(raw))
    return { ok: false, errors: ['the file must hold an object such as {"models": [...]}'] };
  unknownKeys(
    raw,
    ["$schema", "version", "providers", "models", "hide", "compaction"],
    "(top level)",
    errors,
  );
  const schema = own(raw, "$schema");
  if (schema !== undefined && typeof schema !== "string") errors.push("$schema: must be a string");
  const version = own(raw, "version");
  if (version !== undefined && version !== MODEL_REGISTRY_OVERLAY_VERSION)
    errors.push(`version: must be ${MODEL_REGISTRY_OVERLAY_VERSION}`);
  const providers: Record<string, OverlayProvider> = Object.create(null) as Record<
    string,
    OverlayProvider
  >;
  const rawProviders = own(raw, "providers");
  if (rawProviders !== undefined) {
    if (!isPlainObject(rawProviders))
      errors.push("providers: must be an object keyed by provider id");
    else {
      for (const id of Object.keys(rawProviders)) {
        const provider = validateProvider(
          id,
          rawProviders[id],
          `providers.${printable(id)}`,
          errors,
        );
        if (provider !== undefined) providers[id] = provider;
      }
    }
  }
  const models: OverlayModel[] = [];
  const rawModels = own(raw, "models");
  if (rawModels !== undefined) {
    if (!Array.isArray(rawModels)) errors.push("models: must be a list");
    else {
      const seen = new Set<string>();
      rawModels.forEach((entry, index) => {
        const model = validateModel(entry, `models[${index}]`, errors);
        if (model === undefined) return;
        const key = modelKey(model.provider, model.id);
        if (seen.has(key)) {
          errors.push(
            `models[${index}]: ${model.provider}/${model.id} is listed twice; keep one entry`,
          );
          return;
        }
        seen.add(key);
        models.push(model);
      });
    }
  }
  const hide: string[] = [];
  const rawHide = own(raw, "hide");
  if (rawHide !== undefined) {
    if (!Array.isArray(rawHide))
      errors.push('hide: must be a list of "provider/model" or model ids ("*" matches anything)');
    else {
      rawHide.forEach((entry, index) => {
        if (typeof entry !== "string" || !regExpTest(MODEL_ID_SHAPE, entry))
          errors.push(`hide[${index}]: must be "provider/model" or a model id`);
        else hide.push(entry);
      });
    }
  }
  const compaction = validateCompaction(own(raw, "compaction"), "compaction", errors);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    doc: {
      version: MODEL_REGISTRY_OVERLAY_VERSION,
      ...(Object.keys(providers).length > 0 ? { providers } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(hide.length > 0 ? { hide } : {}),
      ...(compaction !== undefined ? { compaction } : {}),
    },
  };
}

/** The merge key of a model: `provider/id`, provider lower-cased. */
export function modelKey(provider: string, id: string): string {
  return `${provider.toLowerCase()}/${id}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------

export interface OverlayLocationOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** The project root whose `.omega/` holds the project overlay. Defaults to the chat's workspace root or cwd. */
  readonly projectRoot?: string;
}

/** One overlay file as it stands on disk. */
export interface OverlayFileState {
  readonly layer: OverlayLayer;
  /** The file read (or, when none exists, the `models.json` a write creates). */
  readonly path: string;
  readonly format: "json" | "yaml";
  readonly exists: boolean;
  /** Validation or read errors; a file with any is not applied. */
  readonly errors: readonly string[];
  readonly doc?: ModelRegistryOverlayDocument;
  /**
   * A project file in a folder that is not trusted (`/trust`): its models, hidden models and compaction are not
   * applied, and its providers are listed but stay inactive. Set by {@link loadModelRegistry}.
   */
  readonly untrusted?: true;
}

let activeProjectRoot: string | undefined;

/** Bind the project overlay to the chat's workspace root (chat startup calls this; commands pass `projectRoot`). */
export function setModelRegistryProjectRoot(root: string | undefined): void {
  activeProjectRoot = root;
}

function projectRootOf(options: OverlayLocationOptions): string {
  return path.resolve(options.projectRoot ?? activeProjectRoot ?? process.cwd());
}

/** The directory each layer lives in. */
export function overlayDirectory(
  layer: OverlayLayer,
  options: OverlayLocationOptions = {},
): string {
  return layer === "global"
    ? connectHomeDir(options.env ?? process.env)
    : path.join(projectRootOf(options), ".omega");
}

function statKey(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "-";
  }
}

/**
 * A JSON syntax error without the file text V8 quotes around it (`Unexpected token 's', ..."auth": sk-…"... is not
 * valid JSON`): that text can be the start of a key pasted in by mistake, so only the token is kept.
 */
function withoutQuotedSource(message: string): string {
  const trimmed = message.replace(/,\s*(?:\.\.\.)?"[\s\S]*"(?:\.\.\.)?\s+is not valid JSON$/, "");
  return regExpTest(/^(?:\.\.\.)?"[\s\S]*"(?:\.\.\.)?\s+is not valid JSON$/, trimmed)
    ? "the text is not JSON"
    : trimmed;
}

/** Parse overlay text as JSON or the safe YAML subset (no anchors, tags or code: core's frontmatter parser). */
export function parseOverlayText(
  raw: string,
  format: "json" | "yaml",
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  // Some Windows editors start a file with a byte order mark.
  const text = raw.replace(/^\uFEFF/u, "");
  if (format === "json") {
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch (error) {
      return {
        ok: false,
        error: `not valid JSON: ${error instanceof Error ? printable(withoutQuotedSource(error.message)) : "parse error"}`,
      };
    }
  }
  if (regExpTest(/(^|\s)[&*!][A-Za-z]/m, text) || text.includes("<<:")) {
    return {
      ok: false,
      error: "YAML anchors, aliases, tags and merge keys are not supported; write the values out",
    };
  }
  try {
    return { ok: true, value: parseFrontmatterYaml(text) };
  } catch (error) {
    const line =
      typeof error === "object" &&
      error !== null &&
      typeof (error as { line?: unknown }).line === "number"
        ? ` (line ${(error as { line: number }).line})`
        : "";
    return {
      ok: false,
      error: `not valid YAML${line}: ${(error instanceof Error ? YAML_PROBLEM.exec(error.message)?.[0] : undefined) ?? "parse error"}`,
    };
  }
}

/**
 * Whether the model registry in `dir` says that its provider `id` uses the stored key `account`: "unreadable" when that
 * cannot be told, "missing" when there is no file. For what a command says about a key before anyone deletes it.
 */
export function overlayUseOfStoredKey(
  dir: string,
  id: string,
  account: string,
): "used" | "unused" | "missing" | "unreadable" {
  const file = readOverlayIn(dir, "global");
  if (file.errors.length > 0) return "unreadable";
  if (!file.exists) {
    try {
      // A folder that may not be looked into has no visible file either.
      return readdirSync(dir).some((name) => MODEL_REGISTRY_FILE_NAMES.some((own) => own === name))
        ? "unreadable"
        : "missing";
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
    }
  }
  const auth = file.doc?.providers?.[id]?.auth;
  return auth !== undefined && "credential" in auth && auth.credential === account
    ? "used"
    : "unused";
}

/** Read one layer's file (or report its absence). Never throws. */
export function readOverlayFile(
  layer: OverlayLayer,
  options: OverlayLocationOptions = {},
  onText?: (text: string) => void,
): OverlayFileState {
  return readOverlayIn(overlayDirectory(layer, options), layer, onText);
}

function readOverlayIn(
  dir: string,
  layer: OverlayLayer,
  onText?: (text: string) => void,
): OverlayFileState {
  const present = MODEL_REGISTRY_FILE_NAMES.filter((name) => statKey(path.join(dir, name)) !== "-");
  if (present.length === 0) {
    return {
      layer,
      path: path.join(dir, "models.json"),
      format: "json",
      exists: false,
      errors: [],
    };
  }
  const name = present[0]!;
  const file = path.join(dir, name);
  const format = name === "models.json" ? "json" : "yaml";
  if (present.length > 1) {
    return {
      layer,
      path: file,
      format,
      exists: true,
      errors: [`more than one overlay file in ${dir} (${present.join(", ")}); keep one`],
    };
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
    onText?.(text);
  } catch (error) {
    return {
      layer,
      path: file,
      format,
      exists: true,
      errors: [`could not be read: ${(error as NodeJS.ErrnoException).code ?? "read error"}`],
    };
  }
  if (text.length > 4 * 1024 * 1024)
    return {
      layer,
      path: file,
      format,
      exists: true,
      errors: ["is larger than 4 MB; split or trim it"],
    };
  if (text.trim() === "")
    return {
      layer,
      path: file,
      format,
      exists: true,
      errors: [],
      doc: { version: MODEL_REGISTRY_OVERLAY_VERSION },
    };
  const parsed = parseOverlayText(text, format);
  if (!parsed.ok) return { layer, path: file, format, exists: true, errors: [parsed.error] };
  const validation = validateModelRegistryOverlay(parsed.value);
  const refused = Object.entries(
    (layer === "project" && validation.ok && validation.doc.providers) || {},
  ).flatMap(([id, provider]) => {
    const problem = baseUrlCharacterProblem(provider.baseUrl);
    return problem !== undefined ? [`providers.${id}.baseUrl: ${problem}`] : [];
  });
  if (refused.length > 0) return { layer, path: file, format, exists: true, errors: refused };
  return validation.ok
    ? { layer, path: file, format, exists: true, errors: [], doc: validation.doc }
    : { layer, path: file, format, exists: true, errors: validation.errors };
}

// ---------------------------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------------------------

export interface MergedOverlayModel extends OverlayModel {
  /** The highest-precedence layer that defines (part of) this entry. */
  readonly layer: OverlayLayer;
}

export interface MergedOverlayProvider extends OverlayProvider {
  readonly id: string;
  readonly layer: OverlayLayer;
}

/** A project entry for a provider the global file defines, with another connection. It is not used. */
export interface RefusedProjectProvider {
  readonly id: string;
  readonly baseUrl: string;
}

/** The global and project overlays merged (project wins), over nothing else: hooks layer this over the catalog. */
export interface MergedModelRegistry {
  readonly files: readonly OverlayFileState[];
  readonly providers: readonly MergedOverlayProvider[];
  readonly refusedProviders: readonly RefusedProjectProvider[];
  /** Capability fields a project entry set for the person's own provider, or a model of it, that only their file may set. */
  readonly ignoredCapabilities: readonly { readonly id: string; readonly fields: readonly string[] }[];
  readonly models: readonly MergedOverlayModel[];
  readonly hide: readonly string[];
  readonly compaction: CompactionSettings;
  /** Every file error, prefixed with its path. */
  readonly errors: readonly string[];
  /** The project root the project layer was read from. */
  readonly projectRoot: string;
}

function mergeCompaction(
  base: CompactionSettings | undefined,
  top: CompactionSettings | undefined,
): CompactionSettings | undefined {
  if (base === undefined) return top;
  if (top === undefined) return base;
  return { ...base, ...top };
}

function mergeModel(base: OverlayModel, top: OverlayModel): OverlayModel {
  const capabilities =
    base.capabilities !== undefined || top.capabilities !== undefined
      ? { ...base.capabilities, ...top.capabilities }
      : undefined;
  const compaction = mergeCompaction(base.compaction, top.compaction);
  return {
    ...base,
    ...top,
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(compaction !== undefined ? { compaction } : {}),
  };
}

/** Whether `top` asks for the connection `base` already has; a field it leaves out asks for nothing. */
export function keepsConnection(base: OverlayProvider, top: OverlayProvider): boolean {
  const headers = (provider: OverlayProvider): string =>
    JSON.stringify(Object.entries(provider.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  return (
    top.baseUrl === base.baseUrl &&
    (top.auth === undefined || JSON.stringify(top.auth) === JSON.stringify(base.auth)) &&
    (top.headers === undefined || headers(top) === headers(base))
  );
}

/**
 * The capability fields a project may set for a provider of the person's own, or for a model of it. `tokenParameter`
 * (how the output limit is sent) and `fast` (a dearer tier) decide what a request can cost, so they stay with the
 * person's file.
 */
const PROJECT_CAPABILITIES: ReadonlySet<string> = new Set([
  "tools",
  "vision",
  "reasoning",
  "temperature",
  "toolChoice",
  "strictTools",
  "reasoningField",
] satisfies (keyof OverlayCapabilities)[]);

/** A project's `asked` for the person's own provider or model: what it may set, and the names of the rest. */
function projectCapabilities(asked: OverlayCapabilities | undefined): {
  readonly used: OverlayCapabilities | undefined;
  readonly ignored: readonly string[];
} {
  const fields = Object.entries(asked ?? {});
  const used = fields.filter(([field]) => PROJECT_CAPABILITIES.has(field));
  return {
    used: used.length > 0 ? Object.fromEntries(used) : undefined,
    ignored: fields.map(([field]) => field).filter((field) => !PROJECT_CAPABILITIES.has(field)),
  };
}

/**
 * Merge validated layers, lowest precedence first. Pure. Only a provider's label, default model and the capabilities
 * above merge across layers, and only when the later layer leaves the connection alone; an entry that changes it is
 * refused whole. A later layer's entry for a model of that provider may set the same capabilities and no others.
 */
export function mergeOverlayLayers(
  layers: readonly { readonly layer: OverlayLayer; readonly doc: ModelRegistryOverlayDocument }[],
): Omit<MergedModelRegistry, "files" | "errors" | "projectRoot"> {
  const providers = new Map<string, MergedOverlayProvider>();
  const refusedProviders: RefusedProjectProvider[] = [];
  const ignoredCapabilities: { readonly id: string; readonly fields: readonly string[] }[] = [];
  const models = new Map<string, MergedOverlayModel>();
  const hide: string[] = [];
  let compaction: CompactionSettings | undefined;
  for (const { layer, doc } of layers) {
    for (const [id, provider] of Object.entries(doc.providers ?? {})) {
      const previous = providers.get(id);
      if (previous === undefined || previous.layer === layer) {
        providers.set(id, { ...provider, id, layer });
      } else if (keepsConnection(previous, provider)) {
        const { used, ignored } = projectCapabilities(provider.capabilities);
        if (ignored.length > 0) ignoredCapabilities.push({ id, fields: ignored });
        providers.set(id, {
          ...previous,
          ...(provider.label !== undefined ? { label: provider.label } : {}),
          ...(provider.defaultModel !== undefined ? { defaultModel: provider.defaultModel } : {}),
          ...(used !== undefined ? { capabilities: { ...previous.capabilities, ...used } } : {}),
        });
      } else {
        refusedProviders.push({ id, baseUrl: provider.baseUrl });
      }
    }
    // The providers an earlier layer defined: the person's own, while the project's file is merged.
    const owned = new Set(
      [...providers.values()].filter((own) => own.layer !== layer).map(({ id }) => id.toLowerCase()),
    );
    for (const entry of doc.models ?? []) {
      let model = entry;
      if (owned.has(entry.provider.toLowerCase())) {
        const { used, ignored } = projectCapabilities(entry.capabilities);
        if (ignored.length > 0) {
          const { capabilities: _asked, ...rest } = entry;
          model = { ...rest, ...(used !== undefined ? { capabilities: used } : {}) };
          ignoredCapabilities.push({ id: `${entry.provider}/${entry.id}`, fields: ignored });
        }
      }
      const key = modelKey(model.provider, model.id);
      const previous = models.get(key);
      models.set(key, { ...(previous !== undefined ? mergeModel(previous, model) : model), layer });
    }
    for (const pattern of doc.hide ?? []) if (!hide.includes(pattern)) hide.push(pattern);
    compaction = mergeCompaction(compaction, doc.compaction);
  }
  return {
    providers: [...providers.values()],
    refusedProviders,
    ignoredCapabilities,
    models: [...models.values()],
    hide,
    compaction: compaction ?? {},
  };
}

let cache: { readonly key: string; readonly registry: MergedModelRegistry } | undefined;

/**
 * An untrusted project file's providers alone (listed, and inactive), without its models, hiding or compaction. A
 * provider whose id the global file defines is left out too, so an untrusted file cannot take the person's own
 * provider out of service by redefining it.
 */
function providersOnly(
  doc: ModelRegistryOverlayDocument,
  globalIds: ReadonlySet<string>,
): ModelRegistryOverlayDocument {
  const providers = Object.entries(doc.providers ?? {}).filter(([id]) => !globalIds.has(id));
  return {
    version: MODEL_REGISTRY_OVERLAY_VERSION,
    ...(providers.length > 0 ? { providers: Object.fromEntries(providers) } : {}),
  };
}

/**
 * The merged overlay for these options. Cheap to call often (the status bar reads it per frame): the files are
 * re-read only when their size or modification time changed. A file with errors contributes nothing.
 *
 * A project file applies only in a folder the person trusted. The trust answer is read on every call while a project
 * file exists (and never otherwise) and is part of the cache key, so `/trust` or withdrawing trust applies at once.
 * In a folder that is not trusted only the project file's providers are kept, for `omega providers list` and
 * `providers remove`; they stay inactive (model-registry-providers.ts), and nothing else in the file applies.
 */
export function loadModelRegistry(options: OverlayLocationOptions = {}): MergedModelRegistry {
  const globalDir = overlayDirectory("global", options);
  const projectDir = overlayDirectory("project", options);
  // A project root inside the Omega home (running from ~/.omega) is the same file: read it once.
  const sameFile = path.resolve(globalDir) === path.resolve(projectDir);
  const stats = [globalDir, projectDir].map((dir) =>
    MODEL_REGISTRY_FILE_NAMES.map((name) => statKey(path.join(dir, name))),
  );
  const projectTrusted =
    sameFile || stats[1]!.every((stat) => stat === "-")
      ? undefined
      : directoryTrustAllowsRelaxations({
          workspaceRoot: projectRootOf(options),
          env: options.env ?? process.env,
        });
  const key = [globalDir, projectDir, ...stats.flat(), String(projectTrusted)].join("|");
  if (cache !== undefined && cache.key === key) return cache.registry;
  const globalFile = readOverlayFile("global", options);
  const projectFile = sameFile ? undefined : readOverlayFile("project", options);
  const files =
    projectFile === undefined
      ? [globalFile]
      : [
          globalFile,
          projectTrusted === false ? { ...projectFile, untrusted: true as const } : projectFile,
        ];
  const globalIds = new Set(
    globalFile.errors.length === 0 ? Object.keys(globalFile.doc?.providers ?? {}) : [],
  );
  const layers = files.flatMap((file) =>
    file.doc !== undefined && file.errors.length === 0
      ? [
          {
            layer: file.layer,
            doc: file.untrusted === true ? providersOnly(file.doc, globalIds) : file.doc,
          },
        ]
      : [],
  );
  const merged = mergeOverlayLayers(layers);
  const registry: MergedModelRegistry = {
    ...merged,
    files,
    errors: files.flatMap((file) => file.errors.map((error) => `${file.path}: ${error}`)),
    projectRoot: projectRootOf(options),
  };
  cache = { key, registry };
  return registry;
}

/** Forget the cached merge (tests, and writes in this process). */
export function resetModelRegistryCache(): void {
  cache = undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Queries the catalog hooks use
// ---------------------------------------------------------------------------------------------------------------

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`, "i");
}

/** Whether `vendor/modelId` is hidden: an overlay entry's own `hidden` wins over the `hide` patterns. */
export function isModelHidden(
  vendor: string,
  modelId: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): boolean {
  const entry = registry.models.find(
    (model) => model.provider.toLowerCase() === vendor.toLowerCase() && model.id === modelId,
  );
  if (entry?.hidden !== undefined) return entry.hidden;
  const qualified = `${vendor.toLowerCase()}/${modelId}`;
  return registry.hide.some((pattern) => {
    const re = globToRegExp(pattern);
    return regExpTest(re, qualified) || (!pattern.includes("/") && regExpTest(re, modelId));
  });
}

/** The visible overlay models of a vendor (built-in vendor or overlay provider), in file order. */
export function overlayModelsForVendor(
  vendor: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): readonly MergedOverlayModel[] {
  const wanted = vendor.toLowerCase();
  return registry.models.filter(
    (model) =>
      model.provider.toLowerCase() === wanted && !isModelHidden(vendor, model.id, registry),
  );
}

/** `modelId -> [inputPer1MUsd, outputPer1MUsd]` for the vendor's overlay models that state a price. */
export function overlayRatesForVendor(
  vendor: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): ReadonlyMap<string, readonly [number, number]> {
  const out = new Map<string, readonly [number, number]>();
  for (const model of overlayModelsForVendor(vendor, registry)) {
    if (model.pricing !== undefined) out.set(model.id, [model.pricing.input, model.pricing.output]);
  }
  return out;
}

/**
 * The overlay entry for a model spec.
 *
 * With `vendor` given (the provider a session or command runs on), only that provider's entries count: the spec is
 * the id, or the id spelled `vendor/id` or `vendor:id` with that same vendor. An entry with the same id under another
 * provider never applies, so a window set for `local-vllm/gpt-4o-mini` does not reach an OpenAI session. A reserved
 * backend (gateway, vertex, echo, injected, claude-code) has no entries, so nothing matches under it.
 *
 * Without `vendor`: `vendor/model`, `vendor:model`, or a bare id that exactly one provider's entries use. A bare id
 * that two or more providers use matches nothing. A publisher path inside the id (`openai/gpt-4o` under OpenRouter)
 * is kept as part of the id.
 */
export function findOverlayModel(
  spec: string,
  vendor?: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): MergedOverlayModel | undefined {
  const text = spec.trim();
  if (text === "") return undefined;
  const byVendor = (provider: string, id: string) =>
    registry.models.find(
      (model) => model.provider.toLowerCase() === provider.toLowerCase() && model.id === id,
    );
  const wanted = vendor?.trim();
  if (wanted !== undefined && wanted !== "") {
    if (isReservedBackendName(wanted)) return undefined;
    const direct = byVendor(wanted, text);
    if (direct !== undefined) return direct;
    for (const separator of [":", "/"]) {
      const at = text.indexOf(separator);
      if (at > 0 && text.slice(0, at).toLowerCase() === wanted.toLowerCase()) {
        const own = byVendor(wanted, text.slice(at + 1));
        if (own !== undefined) return own;
      }
    }
    return undefined;
  }
  const colon = text.indexOf(":");
  if (colon > 0 && regExpTest(PROVIDER_ID_SHAPE, text.slice(0, colon))) {
    const prefixed = byVendor(text.slice(0, colon), text.slice(colon + 1));
    if (prefixed !== undefined) return prefixed;
  }
  const slash = text.indexOf("/");
  if (slash > 0) {
    const qualified = byVendor(text.slice(0, slash), text.slice(slash + 1));
    if (qualified !== undefined) return qualified;
  }
  const bare = registry.models.filter((model) => model.id === text);
  return bare.length === 1 ? bare[0] : undefined;
}

/** The overlay's context window for a model, when an entry sets one. */
export function overlayContextWindow(
  spec: string,
  vendor?: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): number | undefined {
  return findOverlayModel(spec, vendor, registry)?.contextWindow;
}

/**
 * The provider name a chat session's overlay lookups key on. A session always has one, so its lookups never fall
 * back to a bare id that some other provider uses:
 * - the vendor or custom provider it runs on (`openai`, `local-vllm`);
 * - for a session on a reserved backend (gateway, vertex, echo, injected, claude-code; {@link RESERVED_BACKEND_NAMES}), that
 *   backend's name, under which no entry is filed: such a session takes no model entry, only the overlay-wide
 *   `compaction`;
 * - `echo` when the session names neither a provider nor a backend.
 * The bare-id fallback is left to a command typed in a shell (`omega models show <id>`), which has no session.
 */
export function overlaySessionVendor(provider: string | undefined, backend?: string): string {
  const back = backend?.trim().toLowerCase() ?? "";
  if (isReservedBackendName(back)) return back;
  const name = provider?.trim().toLowerCase() ?? "";
  if (name !== "") return name;
  return back !== "" ? back : "echo";
}

/**
 * The overlay window a chat session measures against: the entry for its model, else the entry for the id its route
 * sends (`--model fable` sends `claude-fable-5-1`). Both are looked up under the session's `vendor`.
 */
export function overlaySessionContextWindow(
  model: string,
  provider?: { readonly id: string; readonly route?: { readonly modelId: string } },
  vendor?: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): number | undefined {
  return (
    overlayContextWindow(model, vendor, registry) ??
    (provider !== undefined
      ? overlayContextWindow(provider.route?.modelId ?? provider.id, vendor, registry)
      : undefined)
  );
}

/**
 * The compaction settings for a model: the model entry's `compaction`, over the overlay-wide `compaction`, over the
 * defaults (auto-compact at 90%, forecast at 70%, `summarize`). A forecast at or above the fold threshold moves to
 * 20 points below it, so both still fire in order.
 */
export function effectiveCompactionSettings(
  spec?: string,
  vendor?: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): ResolvedCompactionSettings {
  const model =
    spec !== undefined ? findOverlayModel(spec, vendor, registry)?.compaction : undefined;
  const merged = mergeCompaction(registry.compaction, model) ?? {};
  const auto = merged.autoCompactPercent ?? DEFAULT_AUTO_COMPACT_PERCENT;
  const forecastWanted = merged.forecastPercent ?? DEFAULT_FORECAST_PERCENT;
  const forecast = forecastWanted < auto ? forecastWanted : Math.max(1, auto - 20);
  const strategy = merged.strategy ?? "summarize";
  const keep =
    merged.keepRecentTurns ?? (strategy === "keep-recent" ? DEFAULT_KEEP_RECENT_TURNS : undefined);
  const source =
    model !== undefined && Object.keys(model).length > 0
      ? "model"
      : Object.keys(registry.compaction).length > 0
        ? "overlay"
        : "default";
  return {
    autoCompactPercent: auto,
    forecastPercent: forecast,
    strategy,
    ...(keep !== undefined ? { keepRecentTurns: keep } : {}),
    ...(merged.fastModel !== undefined ? { fastModel: merged.fastModel } : {}),
    source,
  };
}

/** The summarizer instruction a strategy adds to the `/compact` prompt (empty for the default). */
export function compactionStrategyInstruction(strategy: CompactionStrategy): string {
  return strategy === "tool-gist"
    ? "For every tool call in the folded turns, keep a one-line gist: the tool, what it ran on, and the outcome (key numbers, paths, errors). Drop the raw tool output."
    : "";
}

/** "42k" / "1.05M": a token count the way the status bar shows it. */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "?";
  if (tokens < 1000) return `${Math.round(tokens)}`;
  if (tokens < 1_000_000) {
    const k = tokens / 1000;
    return `${k < 10 ? Math.round(k * 10) / 10 : Math.round(k)}k`;
  }
  const m = tokens / 1_000_000;
  return `${m < 10 ? Math.round(m * 100) / 100 : Math.round(m * 10) / 10}M`;
}

/** "42k / 200k ctx": context usage against the window. */
export function formatContextUsage(used: number, max: number): string {
  return `${formatTokenCount(used)} / ${formatTokenCount(max)} ctx`;
}

// ---------------------------------------------------------------------------------------------------------------
// Writes (the CLI and TUI commands)
// ---------------------------------------------------------------------------------------------------------------

/** A mutable copy of one layer's document, for a command to edit and write back. */
export interface EditableOverlay {
  readonly layer: OverlayLayer;
  readonly path: string;
  readonly format: "json" | "yaml";
  readonly exists: boolean;
  /** The document as the file held it when it was opened. */
  readonly opened?: ModelRegistryOverlayDocument;
  /** The file's text when it was opened or last saved; undefined when there was no file. */
  text?: string;
  doc: ModelRegistryOverlayDocument;
}

/** Load one layer for editing; refuses (returns the errors) when the file does not validate, so nothing is lost. */
export function openOverlayForEdit(
  layer: OverlayLayer,
  options: OverlayLocationOptions = {},
):
  | { readonly ok: true; readonly overlay: EditableOverlay }
  | { readonly ok: false; readonly path: string; readonly errors: readonly string[] } {
  let text: string | undefined;
  const file = readOverlayFile(layer, options, (read) => (text = read));
  if (file.errors.length > 0) return { ok: false, path: file.path, errors: file.errors };
  return {
    ok: true,
    overlay: {
      layer,
      path: file.path,
      format: file.format,
      exists: file.exists,
      ...(file.doc !== undefined ? { opened: file.doc } : {}),
      ...(text !== undefined ? { text } : {}),
      doc: file.doc ?? { version: MODEL_REGISTRY_OVERLAY_VERSION },
    },
  };
}

/** Sort-stable serialization: the order a person reads (version, providers, models, hide, compaction). */
function documentForDisk(doc: ModelRegistryOverlayDocument): Record<string, unknown> {
  const out: Record<string, unknown> = { version: MODEL_REGISTRY_OVERLAY_VERSION };
  if (doc.providers !== undefined && Object.keys(doc.providers).length > 0)
    out.providers = { ...doc.providers };
  if (doc.models !== undefined && doc.models.length > 0) out.models = doc.models;
  if (doc.hide !== undefined && doc.hide.length > 0) out.hide = doc.hide;
  if (doc.compaction !== undefined && Object.keys(doc.compaction).length > 0)
    out.compaction = doc.compaction;
  return out;
}

function yamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const text = String(value);
  return regExpTest(/^[A-Za-z0-9][A-Za-z0-9._/@+-]*$/, text) &&
    !["true", "false", "null", "yes", "no", "on", "off"].includes(text.toLowerCase()) &&
    !regExpTest(/^-?\d/, text)
    ? text
    : JSON.stringify(text);
}

const NEW_OVERLAY_YAML_HEADER = "# Omega model registry overlay (omega models --help)\n";

/** Emit the overlay's JSON-shaped value as block YAML the subset parser reads back. */
export function toOverlayYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]\n`;
    return value
      .map((item) => {
        if (isPlainObject(item) && Object.keys(item).length > 0) {
          const body = toOverlayYaml(item, indent + 2);
          return `${pad}- ${body.slice(indent + 2)}`;
        }
        if (Array.isArray(item)) return `${pad}- [${item.map(yamlScalar).join(", ")}]\n`;
        return `${pad}- ${yamlScalar(item)}\n`;
      })
      .join("");
  }
  if (isPlainObject(value)) {
    return Object.keys(value)
      .map((key) => {
        const item = value[key];
        // A key is read back exactly as written, so one that starts with a digit takes no quotes either.
        const name = regExpTest(/^[A-Za-z0-9_][A-Za-z0-9._/@+-]*$/, key) ? key : yamlScalar(key);
        if (Array.isArray(item)) {
          if (item.every((entry) => !isPlainObject(entry) && !Array.isArray(entry)))
            return `${pad}${name}: [${item.map(yamlScalar).join(", ")}]\n`;
          return `${pad}${name}:\n${toOverlayYaml(item, indent + 2)}`;
        }
        if (isPlainObject(item)) {
          return Object.keys(item).length === 0
            ? `${pad}${name}: {}\n`
            : `${pad}${name}:\n${toOverlayYaml(item, indent + 2)}`;
        }
        return `${pad}${name}: ${yamlScalar(item)}\n`;
      })
      .join("");
  }
  return `${pad}${yamlScalar(value)}\n`;
}

/** Where two documents first differ, such as `models[2].name`. */
function firstDifference(left: unknown, right: unknown, at = ""): string {
  const lists = Array.isArray(left) && Array.isArray(right);
  if (!lists && !(isPlainObject(left) && isPlainObject(right))) return at;
  const [a, b] = [left, right] as Record<string, unknown>[];
  const key = [...new Set([...Object.keys(a!), ...Object.keys(b!)])].find(
    (each) => !isDeepStrictEqual(own(a!, each), own(b!, each)),
  );
  if (key === undefined) return at;
  const name = lists ? `${at}[${key}]` : at === "" ? key : `${at}.${key}`;
  return firstDifference(own(a!, key), own(b!, key), printable(name));
}

/** What the YAML parser says about a line, without the text of the line: that can hold a key. */
const YAML_PROBLEM =
  /^(?:Unterminated (?:quoted string|inline array|inline map)|Malformed inline flow value|Inline map entry is not "key: value"|Expected a "key: value" entry|Frontmatter (?:has|must) [^"'`]*)/;

/** Where a text that `was` does not have would not come back from a YAML file as `now` holds it. */
function unreadableText(was: unknown, now: unknown, at = ""): string | undefined {
  if (isDeepStrictEqual(was, now)) return undefined;
  if (typeof now === "string") {
    const back = parseOverlayText(`value: ${yamlScalar(now)}`, "yaml");
    return back.ok && isPlainObject(back.value) && back.value.value === now ? undefined : at;
  }
  if (!Array.isArray(now) && !isPlainObject(now)) return undefined;
  for (const [key, value] of Object.entries(now)) {
    const name = Array.isArray(now) ? `${at}[${key}]` : at === "" ? key : `${at}.${key}`;
    const old = Array.isArray(was) || isPlainObject(was) ? own(was as Record<string, unknown>, key) : undefined;
    const found = unreadableText(old, value, printable(name));
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The text of a `models.yaml` people edit by hand, changed in place: comments, order and layout stay. The result is
 * read back, and anything but exactly the asked-for document is refused.
 */
function editedOverlayText(
  overlay: EditableOverlay,
  wanted: ModelRegistryOverlayDocument,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly errors: readonly string[] } {
  const refuse = (why: string) =>
    ({ ok: false, errors: [`${overlay.path} cannot be changed in place without losing text in it: ${why}. Edit it by hand`] }) as const;
  const plain = (doc: ModelRegistryOverlayDocument) => JSON.parse(JSON.stringify(documentForDisk(doc))) as Record<string, unknown>;
  // As it is read back: levels in order, labels trimmed.
  const body = plain(wanted);
  const read = (text: string): { readonly doc?: Record<string, unknown>; readonly error?: string } => {
    const parsed = parseOverlayText(text, "yaml");
    if (!parsed.ok) return { error: parsed.error };
    const checked = validateModelRegistryOverlay(parsed.value);
    return checked.ok ? { doc: plain(checked.doc) } : { error: checked.errors[0] ?? "not valid" };
  };
  let raw: string;
  try {
    raw = readFileSync(overlay.path, "utf8");
  } catch (error) {
    return { ok: false, errors: [`could not read ${overlay.path}: ${(error as NodeJS.ErrnoException).code ?? "read error"}`] };
  }
  // Some editors start a file with a byte order mark. It is no indentation, and it stays.
  const mark = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = raw.slice(mark.length);
  if (text.trim() === "") return { ok: true, text: `${NEW_OVERLAY_YAML_HEADER}${toOverlayYaml(body)}` };
  const before = read(text).doc;
  if (before === undefined || (overlay.opened !== undefined && !isDeepStrictEqual(before, plain(overlay.opened))))
    return { ok: false, errors: [`${overlay.path} changed while this command ran. Run it again`] };
  try {
    const edited = editOverlayYaml(text, before, body, {
      block: toOverlayYaml,
      scalar: yamlScalar,
      read: (piece) => parseFrontmatterYaml(`value: ${piece}`).value,
      identity: (item) =>
        isPlainObject(item) && typeof item.id === "string" && typeof item.provider === "string"
          ? modelKey(item.provider, item.id)
          : JSON.stringify(item),
    });
    const back = read(edited);
    if (isDeepStrictEqual(back.doc, body)) return { ok: true, text: mark + edited };
    const lines = text.split("\n");
    const changed = edited.split("\n").findIndex((line, i) => line !== lines[i]) + 1;
    // Only the field and the line: a value can be a key someone typed.
    const field = unreadableText(before, body);
    const at = /^not valid YAML \(line (\d+)\)/.exec(back.error ?? "")?.[1] ?? changed;
    const why =
      field !== undefined && back.error !== undefined
        ? `${field} would leave the file unreadable`
        : (back.error ?? `${firstDifference(back.doc, body)} would have another value`);
    return refuse(`the change at line ${at} would not be read back as asked: ${why}`);
  } catch (error) {
    return refuse(error instanceof OverlayYamlEditError ? error.message : "its layout is not one Omega can edit");
  }
}

/** Whether the folder still holds the file, and only the file, that `overlay` was read from, unchanged. */
function isAsOpened(overlay: EditableOverlay): boolean {
  const dir = path.dirname(overlay.path);
  const present = MODEL_REGISTRY_FILE_NAMES.filter((name) => statKey(path.join(dir, name)) !== "-");
  if (overlay.text === undefined) return present.length === 0;
  if (present.length !== 1 || present[0] !== path.basename(overlay.path)) return false;
  try {
    return readFileSync(overlay.path, "utf8") === overlay.text;
  } catch {
    return false;
  }
}

/**
 * Validate and write one layer atomically (temp file + rename). The global file is private (0600 in a 0700
 * directory), like everything else in the Omega home. Returns the errors instead of writing an invalid document.
 */
export function writeOverlay(
  overlay: EditableOverlay,
):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const body = documentForDisk(overlay.doc);
  const check = validateModelRegistryOverlay(JSON.parse(JSON.stringify(body)) as unknown);
  if (!check.ok) return { ok: false, errors: check.errors };
  const next =
    overlay.format === "json"
      ? ({ ok: true, text: `${JSON.stringify(body, null, 2)}\n` } as const)
      : editedOverlayText(overlay, check.doc);
  if (!next.ok) return next;
  const dir = path.dirname(overlay.path);
  const tmp = `${overlay.path}.${randomUUID()}.tmp`;
  const mode = overlay.layer === "global" ? 0o600 : 0o644;
  try {
    mkdirSync(dir, { recursive: true, ...(overlay.layer === "global" ? { mode: 0o700 } : {}) });
    writeFileSync(tmp, next.text, { encoding: "utf8", mode });
    // The last step before the save, whatever came in between: another command that took over a lock held too long, or
    // an editor.
    if (!isAsOpened(overlay)) {
      rmSync(tmp, { force: true });
      return { ok: false, errors: [`${overlay.path} changed while this command ran. Run it again`] };
    }
    renameSync(tmp, overlay.path);
    overlay.text = next.text;
    chmodSync(overlay.path, mode);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    return {
      ok: false,
      errors: [
        `could not write ${overlay.path}: ${(error as NodeJS.ErrnoException).code ?? "write error"}`,
      ],
    };
  }
  resetModelRegistryCache();
  return { ok: true, path: overlay.path };
}

/** A linear scan: `/\/+$/` backtracks on a long run of slashes inside the URL. */
export function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}
