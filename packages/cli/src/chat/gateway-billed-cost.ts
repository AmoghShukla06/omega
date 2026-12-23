/**
 * `omega chat --backend gateway` prices a turn at what the gateway billed for it, never by a model name (MA-N6-b,
 * lead ruling 213 (e); a streamed call's cost, lead ruling 261 (1)). Read from the gateway's own source
 * (Future AGI Gateway).
 *
 * A REPLY THAT IS NOT STREAMED carries the call's cost in the `x-agentcc-cost` response header: US dollars, as a
 * decimal string with six places (`fmt.Sprintf("%.6f", cost)`, `internal/plugins/cost/cost.go:66,114`), set by
 * `setAgentccHeaders` only when the cost plugin priced the call (`internal/server/handlers.go:1833-1835`), and listed
 * in the gateway's README (`README.md:432`). So the header itself shows the tokens were priced, and `0.000000` there is
 * a real $0.00.
 *
 * A STREAMED REPLY (`text/event-stream`) carries its cost in its final chunk. The gateway writes a stream's headers
 * before the body (`handlers.go:1568-1570`), before its cost plugin runs, so a streamed reply's headers never hold the
 * cost; after the last upstream chunk it runs the plugin (`:1601`), writes one more chunk (`:1682-1690`) and then
 * `data: [DONE]` (`:1691`; `internal/streaming/sse.go:36-57` writes each as `data: <json>` and a blank line). That
 * chunk is `{"id", "object": "chat.completion.chunk", "created", "model", "choices": [], "usage" (when the provider
 * reported it), "agentcc_metadata": {"cost": <US dollars, a JSON number>, "latency_ms": <int>}}`
 * (`handlers.go:1753-1787`, `internal/models/response.go:67-81`), and it has `agentcc_metadata` only when the request
 * sent {@link GATEWAY_INCLUDE_METADATA_HEADER}: `1` or `true` (`handlers.go:1780`). Every request this provider makes
 * sends `1`. The cost is the plugin's six-place amount read back as a number (`handlers.go:1765-1770`), such as
 * `0.0045`.
 *
 * A ZERO IN THE FINAL CHUNK IS UNPRICED. The chunk's cost is 0 whenever the plugin set none (`handlers.go:1765-1770`):
 * a model its database does not price or prices at 0 per input token (`internal/modeldb/modeldb.go:163-169`), an
 * organization price that comes to 0 (`cost.go:64-69`), a stream with no usage (`cost.go:94-96`). Nothing in the chunk
 * tells those apart from a call that cost $0.00: its `usage` is the provider's token counts (`handlers.go:1641,1704`),
 * sent whether or not a price was found, and the plugin's own mark (`cost_source`) stays inside the gateway. So a
 * reported 0 is a call the gateway reported no cost for; so is a priced call below $0.0000005, which rounds to 0.
 *
 * WHEN THERE IS NO COST. A call with no cost (no header on a reply that is not streamed; on a stream, no positive
 * `agentcc_metadata.cost` in its final chunk, as from an older gateway or one that ignored the request header) is
 * unpriced, labelled {@link GATEWAY_NO_COST_REASON}. A streamed request the gateway answers from its cache comes back
 * as a plain JSON reply with no header (`handlers.go:1555-1561`; the plugin skips cache hits, `cost.go:34`), so it is
 * unpriced too. No call takes a list price by name, because the gateway bills from its own table, which may differ.
 *
 * HOW A TURN IS SUMMED. Every successful response the gateway provider receives during one run is one call in that
 * run's tally (the run's async scope, bound around the chat runtime's `runtime.run` by {@link withGatewayRunBilling}).
 * Each call is counted once: a streamed reply at its final chunk's cost only, so if it also carried the header, the
 * final chunk wins. The turn costs the sum of its calls' amounts when every call had one; one call without leaves the
 * whole turn unpriced, so a part of a turn is never shown as the whole. Another run's calls (a background lane's run, a
 * member's run) count in their own run's tally.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  AnthropicMessagesProvider,
  OpenAIResponsesAdaptiveProvider,
  createRetryingModelProvider,
  gatewayModel,
  globalModelFetch,
  modelRetryEnabled,
  resolveOpenAIApiMode,
  withRefusedRetry,
  type ModelProvider
} from "@omega/core";
import { declareRouteBilling } from "../providers/resolve-selection.js";
import { FUTURE_AGI_TOPUP_URL } from "../auth/plans.js";

/** The response header the gateway puts its billed cost of a reply that is not streamed in, in US dollars. */
export const GATEWAY_COST_HEADER = "x-agentcc-cost";

/** Future AGI AI Gateway per-turn exact cost header (US dollars, e.g. `0.001250`). */
export const GATEWAY_FI_COST_HEADER = "x-fi-cost-usd";

/** Future AGI AI Gateway live post-deduction remaining credit balance header (US dollars). */
export const GATEWAY_FI_CREDITS_REMAINING_HEADER = "x-fi-credits-remaining";

/** Structured billing snapshot updated live on every Gateway completion turn. */
export interface GatewayBillingSnapshot {
  readonly lastCostUsd?: number;
  readonly sessionSpendUsd: number;
  readonly creditsRemainingUsd?: number;
  readonly updatedAt: string;
}

type GatewayBillingListener = (snapshot: GatewayBillingSnapshot) => void;

let latestGatewayBilling: GatewayBillingSnapshot = {
  sessionSpendUsd: 0,
  updatedAt: new Date(0).toISOString()
};
const billingListeners = new Set<GatewayBillingListener>();

export function getLatestGatewayBillingSnapshot(): GatewayBillingSnapshot {
  return latestGatewayBilling;
}

export function resetGatewayBillingSnapshot(initialBalanceUsd?: number): void {
  latestGatewayBilling = {
    sessionSpendUsd: 0,
    ...(initialBalanceUsd !== undefined && Number.isFinite(initialBalanceUsd)
      ? { creditsRemainingUsd: initialBalanceUsd }
      : {}),
    updatedAt: new Date().toISOString()
  };
}

export function subscribeGatewayBillingUpdates(listener: GatewayBillingListener): () => void {
  billingListeners.add(listener);
  return () => {
    billingListeners.delete(listener);
  };
}

export function recordGatewayBillingObservation(update: {
  readonly costUsd?: number;
  readonly creditsRemainingUsd?: number;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const addedCost = update.costUsd !== undefined && Number.isFinite(update.costUsd) && update.costUsd >= 0
    ? update.costUsd
    : undefined;
  const remaining = update.creditsRemainingUsd !== undefined && Number.isFinite(update.creditsRemainingUsd) && update.creditsRemainingUsd >= 0
    ? update.creditsRemainingUsd
    : latestGatewayBilling.creditsRemainingUsd;
  latestGatewayBilling = {
    ...(addedCost !== undefined ? { lastCostUsd: addedCost } : latestGatewayBilling.lastCostUsd !== undefined ? { lastCostUsd: latestGatewayBilling.lastCostUsd } : {}),
    sessionSpendUsd: latestGatewayBilling.sessionSpendUsd + (addedCost ?? 0),
    ...(remaining !== undefined ? { creditsRemainingUsd: remaining } : {}),
    updatedAt: new Date().toISOString()
  };
  for (const listener of billingListeners) {
    try {
      listener(latestGatewayBilling);
    } catch {
      // Listener errors must never disrupt model transport.
    }
  }
}

/**
 * Typed error thrown when Future AGI AI Gateway rejects a completion with HTTP 402
 * (`code: "insufficient_credits"`). Consumed by CLI and TUI to render an inline top-up card
 * without printing a stack trace.
 */
export class GatewayInsufficientCreditsError extends Error {
  readonly status = 402 as const;
  readonly code = "insufficient_credits" as const;
  readonly balanceUsd: number;
  readonly requiredUsd: number;
  readonly topUpUrl: string;

  constructor(options: {
    readonly message: string;
    readonly balanceUsd: number;
    readonly requiredUsd: number;
    readonly topUpUrl: string;
  }) {
    super(options.message);
    this.name = "GatewayInsufficientCreditsError";
    this.balanceUsd = options.balanceUsd;
    this.requiredUsd = options.requiredUsd;
    this.topUpUrl = options.topUpUrl;
  }
}

export function isGatewayInsufficientCreditsError(error: unknown): error is GatewayInsufficientCreditsError {
  if (error instanceof GatewayInsufficientCreditsError) return true;
  if (error !== null && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    return rec["code"] === "insufficient_credits" && rec["status"] === 402;
  }
  return false;
}

/** Extract `creditsRemainingUsd` from a streamed chunk (`fi_billing` or `agentcc_metadata`). */
export function parseGatewayStreamCreditsRemaining(data: string): number | undefined {
  if (!data.includes("credits_remaining") && !data.includes("creditsRemainingUsd")) return undefined;
  let chunk: unknown;
  try {
    chunk = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(chunk)) return undefined;
  const fiBilling = isRecord(chunk["fi_billing"]) ? chunk["fi_billing"] : undefined;
  if (fiBilling && typeof fiBilling["creditsRemainingUsd"] === "number" && Number.isFinite(fiBilling["creditsRemainingUsd"]) && fiBilling["creditsRemainingUsd"] >= 0) {
    return fiBilling["creditsRemainingUsd"];
  }
  const meta = isRecord(chunk[GATEWAY_STREAM_METADATA_FIELD]) ? chunk[GATEWAY_STREAM_METADATA_FIELD] : undefined;
  if (meta && typeof meta["credits_remaining"] === "number" && Number.isFinite(meta["credits_remaining"]) && meta["credits_remaining"] >= 0) {
    return meta["credits_remaining"];
  }
  return undefined;
}

/** The request header that asks the gateway to put a stream's cost in its final chunk (`handlers.go:1780`). */
export const GATEWAY_INCLUDE_METADATA_HEADER = "x-agentcc-include-metadata";

/** The field of a stream's final chunk that holds the call's `cost` (`internal/models/response.go:74`). */
export const GATEWAY_STREAM_METADATA_FIELD = "agentcc_metadata";

/** Why a gateway turn has no USD figure, as `/cost` and `--cost-budget-usd` say it. */
export const GATEWAY_NO_COST_REASON = "the gateway reported no cost for this call";

/**
 * The cost a gateway response header states, in US dollars, or `undefined` when the header is absent or is not a plain
 * non-negative decimal (the gateway writes `%.6f`, such as `0.000075`).
 */
export function parseGatewayCost(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return undefined;
  const usd = Number(text);
  return Number.isFinite(usd) ? usd : undefined;
}

/**
 * The cost one stream chunk (an event's `data`) states in its `agentcc_metadata.cost`, in US dollars, or `undefined`:
 * no such field, a payload that is not JSON, or a cost that is not a finite number above 0. A 0 is no cost (see the
 * module comment: the gateway sends 0 for a call it did not price).
 */
export function parseGatewayStreamCost(data: string): number | undefined {
  if (!data.includes(GATEWAY_STREAM_METADATA_FIELD)) return undefined;
  let chunk: unknown;
  try {
    chunk = JSON.parse(data);
  } catch {
    return undefined;
  }
  const metadata = isRecord(chunk) ? chunk[GATEWAY_STREAM_METADATA_FIELD] : undefined;
  const cost = isRecord(metadata) ? metadata.cost : undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : undefined;
}

/** One answered gateway call: its cost in US dollars, or `undefined` while the gateway has reported none. */
interface GatewayCallCost {
  usd: number | undefined;
}

/** One run's answered gateway calls, in the order they were answered. */
interface GatewayRunTally {
  readonly calls: GatewayCallCost[];
  /** The run a single model call was sent in: its cost counts there too. */
  readonly run?: GatewayRunTally | undefined;
}

const runTallies = new AsyncLocalStorage<GatewayRunTally>();
/** Each settled run's tally, keyed by the run's own `usage` object, the one both chat surfaces price a turn from. */
const tallyByRunUsage = new WeakMap<object, GatewayRunTally>();

/**
 * Runs `run` (one `runtime.run`) in a fresh gateway tally, and keys the tally by the run's `usage` object when it
 * settles, so {@link gatewayTurnCost} can price exactly that run's gateway calls.
 */
export async function withGatewayRunBilling<T>(run: () => Promise<T>): Promise<T> {
  const tally: GatewayRunTally = { calls: [] };
  let output: T;
  try {
    output = await runTallies.run(tally, run);
  } catch (error) {
    // A failed run's answered calls were still billed: key them by the error, for mergeGatewayRunTallies.
    if (error !== null && typeof error === "object") tallyByRunUsage.set(error, tally);
    throw error;
  }
  const usage = (output as { readonly usage?: unknown } | undefined)?.usage;
  if (usage !== null && typeof usage === "object") tallyByRunUsage.set(usage, tally);
  return output;
}

/**
 * One model call's own tally: the gateway costs answered inside {@link run} are kept for that call (and still counted in
 * its run). `attach` keys them by the call's usage object, so {@link gatewayTurnCost} can price the call by itself.
 */
export function openGatewayCallBilling(): {
  readonly run: <T>(work: () => T) => T;
  readonly billed: () => boolean;
  readonly attach: (usage: object) => void;
} {
  const tally: GatewayRunTally = { calls: [], run: runTallies.getStore() };
  return {
    run: (work) => runTallies.run(tally, work),
    billed: () => tally.calls.length > 0,
    attach: (usage) => { if (tally.calls.length > 0) tallyByRunUsage.set(usage, tally); },
  };
}

function countGatewayCall(tally: GatewayRunTally | undefined, call: GatewayCallCost): void {
  for (let scope = tally; scope !== undefined; scope = scope.run) scope.calls.push(call);
}

/**
 * Key `target`, a usage built by merging several runs' usages (a recovered turn's passes) or kept from a failed run,
 * by the gateway calls of every source: a run's `usage`, or the error a failed run threw (or its cause).
 */
export function mergeGatewayRunTallies(target: object, ...sources: readonly unknown[]): void {
  const calls = sources.flatMap((source) => gatewayRunTallyOf(source)?.calls ?? []);
  if (calls.length > 0) tallyByRunUsage.set(target, { calls });
}

function gatewayRunTallyOf(source: unknown): GatewayRunTally | undefined {
  let entry = source;
  for (let depth = 0; depth < 4 && entry !== null && typeof entry === "object"; depth += 1) {
    const tally = tallyByRunUsage.get(entry);
    if (tally !== undefined) return tally;
    entry = (entry as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * `inner` with every request asking for a stream's cost ({@link GATEWAY_INCLUDE_METADATA_HEADER}: `1`), and each
 * successful response counted as one call in the current run's tally: a reply that is not streamed at its
 * `x-agentcc-cost` header, a streamed one at its final chunk's `agentcc_metadata.cost` (its body is read as it passes
 * and reaches the caller byte for byte). Outside a run the response comes back untouched.
 */
export function gatewayCostRecordingFetch(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await inner(input, withIncludeMetadataHeader(input, init));
    if (response.status === 402) {
      let parsed: Record<string, unknown> | undefined;
      try {
        const text = await response.clone().text();
        const json: unknown = JSON.parse(text);
        if (isRecord(json)) parsed = json;
      } catch {
        parsed = undefined;
      }
      const errObj = parsed && isRecord(parsed["error"]) ? parsed["error"] : parsed;
      const code = typeof errObj?.["code"] === "string" ? errObj["code"] : typeof parsed?.["code"] === "string" ? parsed["code"] : undefined;
      if (code === "insufficient_credits") {
        const balanceUsd = Number(errObj?.["balanceUsd"] ?? parsed?.["balanceUsd"] ?? parseGatewayCost(response.headers.get(GATEWAY_FI_CREDITS_REMAINING_HEADER)) ?? 0);
        const requiredUsd = Number(errObj?.["requiredUsd"] ?? parsed?.["requiredUsd"] ?? 0);
        const topUpUrl = String(errObj?.["topUpUrl"] ?? parsed?.["topUpUrl"] ?? FUTURE_AGI_TOPUP_URL);
        const message = String(
          errObj?.["message"] ??
            parsed?.["message"] ??
            `Insufficient Future AGI Gateway credits (balance: $${balanceUsd.toFixed(4)}). Top up at ${topUpUrl}`
        );
        recordGatewayBillingObservation({ creditsRemainingUsd: Number.isFinite(balanceUsd) ? balanceUsd : 0 });
        throw new GatewayInsufficientCreditsError({
          message,
          balanceUsd: Number.isFinite(balanceUsd) ? balanceUsd : 0,
          requiredUsd: Number.isFinite(requiredUsd) ? requiredUsd : 0,
          topUpUrl
        });
      }
    }

    const tally = runTallies.getStore();
    if (!response.ok) return response;

    const headerCost =
      parseGatewayCost(response.headers.get(GATEWAY_FI_COST_HEADER)) ??
      parseGatewayCost(response.headers.get(GATEWAY_COST_HEADER));
    const headerCreditsRemaining = parseGatewayCost(response.headers.get(GATEWAY_FI_CREDITS_REMAINING_HEADER));

    if (!isEventStream(response)) {
      countGatewayCall(tally, { usd: headerCost });
      if (headerCost !== undefined || headerCreditsRemaining !== undefined) {
        recordGatewayBillingObservation({
          ...(headerCost !== undefined ? { costUsd: headerCost } : {}),
          ...(headerCreditsRemaining !== undefined ? { creditsRemainingUsd: headerCreditsRemaining } : {})
        });
      }
      return response;
    }

    if (headerCreditsRemaining !== undefined) {
      recordGatewayBillingObservation({ creditsRemainingUsd: headerCreditsRemaining });
    }
    if (tally === undefined) return response;
    const call: GatewayCallCost = { usd: undefined };
    countGatewayCall(tally, call);
    if (response.body === null) return response;
    return new Response(readingFinalChunkCost(response.body, call), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  };
}

/** `init` with the request's own headers and {@link GATEWAY_INCLUDE_METADATA_HEADER} set to `1`. */
function withIncludeMetadataHeader(input: RequestInfo | URL, init: RequestInit | undefined): RequestInit {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  headers.set(GATEWAY_INCLUDE_METADATA_HEADER, "1");
  return { ...init, headers };
}

function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").trim().toLowerCase().startsWith("text/event-stream");
}

/**
 * `body`, passed on as it is read, with each server-sent event parsed as core's reader parses it (events end at a blank
 * line, `data:` lines joined). `call.usd` follows the latest event with data before `[DONE]`: that event's
 * {@link parseGatewayStreamCost}, so only the final chunk's cost stands. It is set as the chunk passes, before the
 * reader sees `[DONE]` (core cancels the body there), and a stream cut before its final chunk stays unpriced.
 */
function readingFinalChunkCost(body: ReadableStream<Uint8Array>, call: GatewayCallCost): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let done = false;
  const scan = (text: string): void => {
    pending = (pending + text).replace(/\r\n/g, "\n");
    let boundary = pending.indexOf("\n\n");
    while (boundary >= 0) {
      const data = pending
        .slice(0, boundary)
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trimStart())
        .join("\n");
      pending = pending.slice(boundary + 2);
      if (data === "[DONE]") done = true;
      else if (data !== "" && !done) {
        const chunkCost = parseGatewayStreamCost(data);
        const chunkCredits = parseGatewayStreamCreditsRemaining(data);
        call.usd = chunkCost;
        if (chunkCost !== undefined || chunkCredits !== undefined) {
          recordGatewayBillingObservation({
            ...(chunkCost !== undefined ? { costUsd: chunkCost } : {}),
            ...(chunkCredits !== undefined ? { creditsRemainingUsd: chunkCredits } : {})
          });
        }
      }
      boundary = pending.indexOf("\n\n");
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      if (next.done) {
        scan(`${decoder.decode()}\n\n`);
        controller.close();
        return;
      }
      scan(decoder.decode(next.value, { stream: true }));
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A gateway turn's cost, from the run whose `usage` it is: the sum of its calls' costs when every gateway call in it
 * had one, else no USD figure, with {@link GATEWAY_NO_COST_REASON}. A `usage` that is not one run's (a society turn's
 * combined usage) has no tally and is unpriced the same way.
 */
export function gatewayTurnCost(usage: object): { readonly usd: number } | { readonly unpricedReason: string } {
  const tally = tallyByRunUsage.get(usage);
  if (tally === undefined || tally.calls.length === 0) return { unpricedReason: GATEWAY_NO_COST_REASON };
  let usd = 0;
  for (const call of tally.calls) {
    if (call.usd === undefined) return { unpricedReason: GATEWAY_NO_COST_REASON };
    usd += call.usd;
  }
  return { usd };
}

/** The model id the gateway backend sends when nothing names one. */
export const GATEWAY_DEFAULT_MODEL = "omega-default";

/**
 * The one resolver for the `model` a `--backend gateway` request names: the `--model` value when given, else
 * OMEGA_MODEL, else {@link GATEWAY_DEFAULT_MODEL}, each trimmed and used as typed (no prefix, alias or catalog id is
 * added or removed). `--model X` and OMEGA_MODEL=X send the same bytes, and the chat header shows this id.
 */
export function resolveGatewayModelId(env: NodeJS.ProcessEnv, requestedModel?: string): string {
  const typed = requestedModel?.trim();
  if (typed) return typed;
  const fromEnv = env.OMEGA_MODEL?.trim();
  return fromEnv ? fromEnv : GATEWAY_DEFAULT_MODEL;
}

/**
 * The `--backend gateway` provider: core's `gatewayModel` configured from `env` (`OMEGA_MODEL_PROVIDER_ID`,
 * `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL_API_KEY`) and the model {@link resolveGatewayModelId} gives for `requestedModel`
 * (`--model`) and OMEGA_MODEL, calling through the fetch it would use by default
 * (`globalModelFetch()`) wrapped by {@link gatewayCostRecordingFetch}, and declaring its route,
 * `gateway/chat-completions/<model>`, billed as `gateway`. The route is how the chat's turn pricing, and the trace's
 * `model.responded` event, know the call went to the gateway; the provider's id, requests (but the one header) and
 * responses are those of `gatewayModel`.
 */
/**
 * Default number of recent assistant tool-call turns whose captured `reasoning_content` is replayed
 * on gateway Chat Completions requests. `undefined` preserves 100% KV-cache prefix immutability
 * across every turn within a trajectory (avoiding mid-history mutations that bust provider prefix
 * caches and cause reasoning amnesia on thinking models); override with
 * `OMEGA_REPLAY_REASONING_RECENT_TURNS=<non-negative int | all>`.
 */
export const GATEWAY_DEFAULT_REPLAY_REASONING_RECENT_TURNS: number | undefined = undefined;

/**
 * Default per-call `max_tokens` ceiling on gateway Chat Completions requests when the caller omits
 * `maxOutputTokens`. Balances deep reasoning headroom with bounded single-call latency (paired with
 * tool-preserving `finish_reason="length"` continuation recovery); override with
 * `OMEGA_MAX_OUTPUT_TOKENS=<positive int | off>`.
 */
export const GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS = 32_768;

export function resolveGatewayReplayReasoningRecentTurns(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.OMEGA_REPLAY_REASONING_RECENT_TURNS?.trim();
  if (raw === undefined || raw === "") return GATEWAY_DEFAULT_REPLAY_REASONING_RECENT_TURNS;
  if (raw.toLowerCase() === "all" || raw.toLowerCase() === "unbounded") return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : GATEWAY_DEFAULT_REPLAY_REASONING_RECENT_TURNS;
}

export function resolveGatewayDefaultMaxOutputTokens(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.OMEGA_MAX_OUTPUT_TOKENS?.trim();
  if (raw === undefined || raw === "") return GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS;
  if (raw.toLowerCase() === "off" || raw.toLowerCase() === "none" || raw === "0") return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS;
}

export function resolveGatewayAnthropicNative(env: NodeJS.ProcessEnv): boolean {
  const raw = env.OMEGA_ANTHROPIC_NATIVE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function resolveGatewayAnthropicBaseUrl(env: NodeJS.ProcessEnv): string {
  const raw = env.OMEGA_MODEL_BASE_URL?.trim() || "https://api.anthropic.com";
  return raw.replace(/\/+$/, "").replace(/\/v1(?:\/messages)?$/, "");
}

function parseOptionalPositiveTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

export function createGatewayChatProvider(
  env: NodeJS.ProcessEnv,
  requestedModel?: string,
  options?: {
    readonly maxRetries?: number | undefined;
    readonly fetch?: typeof fetch | undefined;
    readonly firstByteTimeoutMs?: number | undefined;
    readonly streamIdleTimeoutMs?: number | undefined;
    readonly contextWindow?: number | undefined;
  }
): ModelProvider {
  const modelId = resolveGatewayModelId(env, requestedModel);
  const replayReasoningRecentTurns = resolveGatewayReplayReasoningRecentTurns(env);
  const defaultMaxOutputTokens = resolveGatewayDefaultMaxOutputTokens(env);
  const anthropicNative = resolveGatewayAnthropicNative(env);
  const recordingFetch = gatewayCostRecordingFetch(options?.fetch ?? globalModelFetch());
  let inner: ModelProvider;
  let endpointId: string;
  if (anthropicNative) {
    const providerId = env.OMEGA_MODEL_PROVIDER_ID?.trim() || "gateway";
    // Keep the legacy generic idle deadline for environment-only configuration, but do not turn a
    // first-byte-only override into a body-idle deadline. The two explicit limits are independent.
    const timeoutMs =
      options?.streamIdleTimeoutMs ??
      parseOptionalPositiveTimeoutMs(env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS) ??
      (options?.firstByteTimeoutMs === undefined ? parseOptionalPositiveTimeoutMs(env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS) : undefined);
    const totalTimeoutMs = parseOptionalPositiveTimeoutMs(env.OMEGA_MODEL_TOTAL_TIMEOUT_MS);
    inner = new AnthropicMessagesProvider({
      id: providerId,
      model: modelId,
      baseUrl: resolveGatewayAnthropicBaseUrl(env),
      authMode: "apiKey",
      token: () => env.OMEGA_MODEL_API_KEY ?? "",
      maxTokens: defaultMaxOutputTokens ?? GATEWAY_DEFAULT_MAX_OUTPUT_TOKENS,
      promptCaching: true,
      fetch: recordingFetch,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
      ...(options?.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options?.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {})
    });
    endpointId = "messages";
  } else {
    const apiMode = resolveOpenAIApiMode(env);
    const explicitContextWindow = options?.contextWindow !== undefined
      && Number.isSafeInteger(options.contextWindow)
      && options.contextWindow > 0
      ? options.contextWindow
      : undefined;
    const envAliasContextWindow = !env.OMEGA_MODEL_CONTEXT_WINDOW?.trim() && env.OMEGA_CONTEXT_WINDOW?.trim()
      ? Number(env.OMEGA_CONTEXT_WINDOW.trim())
      : undefined;
    const configuredContextWindow = !env.OMEGA_MODEL_CONTEXT_WINDOW?.trim()
      ? (explicitContextWindow
          ?? (envAliasContextWindow !== undefined && Number.isSafeInteger(envAliasContextWindow) && envAliasContextWindow > 0
              ? envAliasContextWindow
              : undefined))
      : undefined;
    const gatewayEnv = configuredContextWindow !== undefined
      ? { ...env, OMEGA_MODEL_CONTEXT_WINDOW: String(configuredContextWindow) }
      : env;
    inner = gatewayModel({
      env: gatewayEnv,
      model: modelId,
      apiMode,
      keepsTurnHints: true, ...modelRetryOption(options?.maxRetries, env), // this layer's count holds: the one added below never resends a failure this one ruled final
      fetch: recordingFetch,
      ...(options?.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
      ...(options?.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
      ...(replayReasoningRecentTurns !== undefined ? { replayReasoningRecentTurns } : {}),
      ...(defaultMaxOutputTokens !== undefined ? { defaultMaxOutputTokens } : {})
    });
    endpointId =
      inner instanceof OpenAIResponsesAdaptiveProvider && inner.activeTransport === "responses"
        ? "responses"
        : "chat-completions";
  }
  const route = { providerId: "gateway", endpointId, modelId };
  declareRouteBilling(route, "gateway");
  const provider: ModelProvider = {
    id: inner.id,
    get supports() { return inner.supports; },
    get toolResultMedia() { return inner.toolResultMedia; },
    ...(inner.limits !== undefined ? { limits: inner.limits } : {}),
    ...(inner.keepsTurnHints !== undefined ? { keepsTurnHints: inner.keepsTurnHints } : {}),
    ...(inner.capabilities !== undefined ? { capabilities: inner.capabilities } : {}),
    ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}),
    ...(inner.hardBudget !== undefined ? { hardBudget: inner.hardBudget } : {}),
    ...(inner.billing !== undefined ? { billing: inner.billing } : {}),
    ...(inner.cacheWriteTtl !== undefined ? { cacheWriteTtl: inner.cacheWriteTtl } : {}),
    route,
    generate: (request) => inner.generate(request)
  };
  if (inner.stream !== undefined) {
    const stream = inner.stream.bind(inner);
    (provider as { stream?: ModelProvider["stream"] }).stream = (request) => stream(request);
  }
  const explicitMaxRetries = options?.maxRetries;
  if (explicitMaxRetries === 0 || !modelRetryEnabled(env.OMEGA_MODEL_RETRY, true)) {
    return provider;
  }
  const retryBudget = explicitMaxRetries !== undefined ? Math.max(0, Math.floor(explicitMaxRetries)) : 6;
  return createRetryingModelProvider(
    provider,
    withRefusedRetry({
      maxRetries: retryBudget,
      jitter: "full",
      resendStreamCutBeforeOutput: true,
      resendGatewayErrorStatus: true,
      resendInternalServerErrorStatus: true,
      connectionBackoff: { maxResends: retryBudget }
    })
  );
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { modelRetryOption } from "./retry-policy.js";
