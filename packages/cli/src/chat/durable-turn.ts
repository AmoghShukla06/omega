/**
 * W3-08 — Durable turns: resume-not-rerequest + provider failover (task-loop L3, Wave-3 moat).
 *
 * Two recovery moves layered on the W1-02 auto-retry loop, both PURE + tested here; the live
 * controller wires them at the submit seam and `turn-retry.ts` calls the decision between attempts.
 *
 *  1. PROVIDER FAILOVER (live, real). A *vendor brownout* — this vendor is rate-limiting us,
 *     overloaded, or its backend is 5xx/unavailable — is not fixed by re-requesting the SAME
 *     vendor. Inside the W1-02 clean window (no streamed text, no started tool) the turn instead
 *     fails over to an alternate CONFIGURED provider and re-runs there, with a receipt naming the
 *     switch. Safe because a clean-window re-run starts the turn from scratch: there is nothing to
 *     duplicate. Activates only when a second provider is actually configured.
 *
 *  2. RESUME FROM CHECKPOINT (scaffold; see CORE DELTA). The durable kernel's runtime journal
 *     (`omega-runtime-journal/v0`) records each succeeded tool step keyed by a run id, so a re-run
 *     with the SAME run id REPLAYS the succeeded tools instead of re-firing them — recovering PAST
 *     the W1-02 "no tools started" line. `decideTurnRecovery` returns a `resume` action when a real
 *     checkpoint exists (≥1 succeeded step). This module ships the decision, the honest receipt, the
 *     stable run-id, and the checkpoint reader as tested primitives; whether the LIVE turn path may
 *     safely ACT on `resume` is gated by the caller's `resumeReplaySafe` capability flag. Absent the
 *     capability the live path falls through to W1-02 exactly as the packet specifies.
 *
 * UPDATE (every-line L11): core's runtime journal is now content-addressed (`RuntimeToolJournalSequencer`:
 *   tool name + canonical arguments + occurrence, provider call ids ignored), so the hazard below is gone.
 *   Line-mode chat (`chat-command.ts`) passes `journal: { store, runId: durableTurnRunId(...) }` on every
 *   turn and replays succeeded tools on a transient re-run (tested end to end). The TUI live controller
 *   still passes `resumeReplaySafe: false`; flipping that flag is the TUI owner's change (the TUI is frozen).
 *
 * CORE DELTA (historical) — why resume shipped as a capability-gated scaffold:
 *   The runtime journal keys every tool step on the model-provided tool-call id. The house
 *   Vertex-Gemini stream assigns POSITIONAL ids (`call_0`, `call_1`, …) that RESET per model call
 *   (see `@omega/core` vertex-gemini-stream.ts). Two consequences make journal-backed replay unsafe
 *   to feed back into `runtime.run` today:
 *     (a) across multiple tool rounds in ONE turn the key `call_0` collides, so a later round's tool
 *         would replay an earlier round's result (a silent wrong-result / skipped-mutation hazard,
 *         even on a first attempt);
 *     (b) across a re-run the id only realigns if the model reproduces the identical tool sequence.
 *   Safe journal-backed resume needs CONTENT-ADDRESSED, per-round-unique step ids (name+args, not
 *   positional) in the core runtime journal. Until that lands the caller passes
 *   `resumeReplaySafe: false`, the journal is NOT threaded into `runtime.run`, and resume stays a
 *   tested-but-dormant path — no live receipt ever claims a resume that did not happen.
 */
import type {
  OmegaDurableTaskJournalStore,
  OmegaDurableTaskJournalStatus
} from "@omega/core";
import { isTransientChatError } from "./retry-policy.js";
import { contextWindowForModel } from "./tui/context-ledger.js";
import type { TuiModelOption } from "./tui/types.js";
import { ownField } from "../own-fields.js";

/** Epoch id the core runtime journal defaults to for tool steps. */
export const DURABLE_TURN_EPOCH_ID = "runtime" as const;

/**
 * A *vendor brownout* — a provider-side outage that failing over to a DIFFERENT vendor can fix:
 * this vendor throttling us (429/rate-limit), its account quota/usage limit exhausted (another
 * vendor's quota is independent), overloaded, or its backend is 5xx/unavailable/gateway errors.
 * Deliberately NARROWER than `isTransientChatError`: a purely local fault
 * (ECONNRESET/ENOTFOUND/EPIPE, a bare timeout) is not vendor-specific, so switching vendors would
 * not help — those stay same-provider W1-02 re-requests.
 */
const BROWNOUT_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\brate.?limit/i,
  /\btoo many requests\b/i,
  /\boverloaded\b/i,
  /\bquota\b/i,
  /\b(?:usage|weekly|daily|monthly)[ -]?limit/i,
  /\b5\d\d\b/,
  /\b(?:temporarily|service) unavailable\b/i,
  /\bgateway (?:timeout|time-out|error)\b/i,
  /web server is returning/i
];

const MODEL_FAMILY_PATTERN = /\b(?:model|engine|deployment)\b.{0,80}\b(?:not found|not supported|unsupported|unknown|retired|deprecated)\b|\b(?:not found|not supported|unsupported|unknown|retired|deprecated)\b.{0,80}\b(?:model|engine|deployment)\b/i;
const TOOL_SCHEMA_PATTERN = /\b(?:tool|function)s?\b.{0,100}\bschema\b|\bschema\b.{0,100}\b(?:tool|function)s?\b/i;
const REQUEST_FIELD_PATTERN = /\b(?:request|body|payload)\s+(?:field|parameter)\b.{0,100}\b(?:tool|function|schema|tools?|functions?|tool_choice|response_format|json_schema)\b|\b(?:tool|function|schema|tools?|functions?|tool_choice|response_format|json_schema)\b.{0,100}\b(?:request|body|payload)\s+(?:field|parameter)\b|\b(?:invalid|unknown|unrecognized|unexpected|unsupported)\s+(?:request\s+)?(?:field|parameter)\b.{0,80}\b(?:tool|function|schema|tools?|functions?|tool_choice|response_format|json_schema)\b/i;

function errorText(error: unknown): string {
  const statusText = (["status", "statusCode", "httpStatus"] as const)
    .map((key) => error instanceof Error ? ownField(error, key) : undefined)
    .map((value) => typeof value === "number" || typeof value === "string" ? String(value) : "")
    .join(" ");
  return `${error instanceof Error ? error.message : String(error)} ${statusText}`;
}

/**
 * True when a provider rejected the selected model family rather than the user's request: a model
 * is unavailable/unsupported, or a 400 names the provider's tool schema/request field. These are
 * deterministic for this route, so retrying the same provider cannot repair them.
 */
export function isModelFamilyFailure(error: unknown): boolean {
  const text = errorText(error);
  return MODEL_FAMILY_PATTERN.test(text)
    || (/\b400\b/.test(text) && (TOOL_SCHEMA_PATTERN.test(text) || REQUEST_FIELD_PATTERN.test(text)));
}

/** True when the failure looks like THIS vendor is down/throttling — i.e. failover to another may help. */
export function isVendorBrownout(error: unknown): boolean {
  return BROWNOUT_PATTERNS.some((re) => re.test(errorText(error)));
}

/** Plain-words cause for the failover receipt (presentational — never forks the decision). */
export function brownoutReason(error: unknown): string {
  const text = errorText(error);
  if (isModelFamilyFailure(error)) {
    if (TOOL_SCHEMA_PATTERN.test(text)) return "tool schema rejected";
    if (REQUEST_FIELD_PATTERN.test(text)) return "request field rejected";
    return "model unavailable";
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) {
    return "rate limiting us";
  }
  if (/\bquota\b|\b(?:usage|weekly|daily|monthly)[ -]?limit/i.test(text)) {
    return "out of quota";
  }
  if (/\boverloaded\b/i.test(text)) {
    return "overloaded";
  }
  if (/\b(?:temporarily|service) unavailable\b/i.test(text)) {
    return "unavailable";
  }
  if (/\b5\d\d\b|\bgateway\b|web server is returning/i.test(text)) {
    return "returning server errors";
  }
  return "browning out";
}

export interface PickFailoverProviderInput {
  /** The merged provider registry (built-in vendors + user-declared), each flagged `configured`. */
  readonly options: readonly TuiModelOption[];
  /** The active canonical vendor. Failover must change vendor, not merely endpoint or model. */
  readonly currentVendor: string;
  /** Vendors already tried this turn — excluded so a multi-brownout turn cannot ping-pong. */
  readonly tried: ReadonlySet<string>;
  /** Current context tokens; candidates whose window cannot hold this are skipped. */
  readonly currentContextTokens?: number;
}

/**
 * Env name for the operator-configured provider failover chain: an ordered, comma-separated list
 * of `provider:model` pairs (e.g. `openrouter:openai/gpt-5.5,openrouter:qwen/qwen3-coder`). When
 * set, an automatic failover walks this chain IN ORDER before falling back to the registry pick
 * (`pickFailoverProvider`). Unset/empty keeps the registry-only behavior.
 */
export const OMEGA_BENCH_FAILOVER_ENV = "OMEGA_BENCH_FAILOVER" as const;

/** Explicitly permits a headless run to cross from subscription billing to a metered API-key route. */
export const ALLOW_METERED_FAILOVER_FLAG = "--allow-metered-failover" as const;

/** One ordered failover target: a vendor id plus the exact model to bind there. */
export interface ProviderFailoverChainEntry {
  readonly vendor: string;
  readonly model: string;
}

export type ProviderFailoverChainParse =
  | { readonly ok: true; readonly entries: readonly ProviderFailoverChainEntry[] }
  | { readonly ok: false; readonly reason: string };

const FAILOVER_CHAIN_VENDOR_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

/**
 * Parse the failover chain env value STRICTLY: every segment must be a non-empty
 * `provider:model` pair (the model half may itself contain `/` or `:` — only the first colon
 * separates). Any malformed segment rejects the WHOLE chain so a mistyped bench config fails
 * fast at startup instead of silently degrading to a partial chain.
 */
export function parseProviderFailoverChain(raw: string | undefined): ProviderFailoverChainParse {
  const text = (raw ?? "").trim();
  if (text.length === 0) return { ok: true, entries: [] };
  const entries: ProviderFailoverChainEntry[] = [];
  for (const segment of text.split(",")) {
    const trimmed = segment.trim();
    const separator = trimmed.indexOf(":");
    const vendor = separator === -1 ? "" : trimmed.slice(0, separator).trim().toLowerCase();
    const model = separator === -1 ? "" : trimmed.slice(separator + 1).trim();
    if (!FAILOVER_CHAIN_VENDOR_PATTERN.test(vendor) || model.length === 0) {
      return {
        ok: false,
        reason: `malformed provider:model segment ${JSON.stringify(segment)} in ${OMEGA_BENCH_FAILOVER_ENV}`,
      };
    }
    entries.push({ vendor, model });
  }
  return { ok: true, entries };
}

/**
 * Per-entry identity for the turn's tried set. Chain entries are keyed by vendor AND model (the
 * same vendor may appear twice with different models — a per-vendor key would strand the second),
 * while vendor-level exclusions (quarantines, registry picks) keep their plain-vendor keys.
 */
export function failoverChainEntryKey(entry: ProviderFailoverChainEntry): string {
  return `${entry.vendor.trim().toLowerCase()}${entry.model.trim()}`;
}

/** Resolve the context window for an automatic failover target. */
export function failoverContextWindow(option: Pick<TuiModelOption, "defaultModel" | "vendor">): number {
  return contextWindowForModel(option.defaultModel, undefined, option.vendor);
}

/** A target is only usable when its model window can carry the already-built prompt. */
function canHoldCurrentContext(model: string, vendor: string, currentContextTokens: number | undefined): boolean {
  return currentContextTokens === undefined
    || !Number.isFinite(currentContextTokens)
    || currentContextTokens <= 0
    || failoverContextWindow({ defaultModel: model, vendor }) >= currentContextTokens;
}

export interface PickFailoverChainCandidateInput {
  /** The parsed `OMEGA_BENCH_FAILOVER` chain, consulted in declared order. */
  readonly chain: readonly ProviderFailoverChainEntry[];
  /** The merged provider registry — a chain entry is eligible only when its vendor is configured. */
  readonly options: readonly TuiModelOption[];
  readonly currentVendor: string;
  /** The live model — an entry naming the exact active route is not a failover. */
  readonly currentModel: string;
  /** Current context tokens; candidates whose window cannot hold this are skipped. */
  readonly currentContextTokens?: number;
  /**
   * Vendor keys AND `failoverChainEntryKey` keys already tried this turn. A vendor key blocks the
   * entry only when it is NOT the current vendor: the current vendor is seeded into this set at
   * turn start, and a brownout of one model does not prove every model on that vendor is down.
   */
  readonly tried: ReadonlySet<string>;
  /** Session-level vendor keys whose credential was deterministically rejected — always excluded. */
  readonly quarantined?: ReadonlySet<string>;
  /** Privacy and managed-policy gates for automatic chain targets. */
  readonly env?: NodeJS.ProcessEnv;
  readonly currentOption?: TuiModelOption;
  readonly allowRemoteFailover?: boolean;
  readonly isProviderAllowed?: (vendor: string) => boolean;
}

/**
 * The first chain entry that is a genuine route change and still eligible: its vendor is a
 * configured, non-interactive (env/apiKey) registry provider — the same bar `pickFailoverProvider`
 * applies, so the chain can pin models but never smuggle in an unvalidated OAuth target — and the
 * entry was neither vendor-quarantined nor already tried this turn. Returns undefined once the
 * chain is exhausted; the caller then falls back to the registry pick.
 */
export function pickFailoverChainCandidate(
  input: PickFailoverChainCandidateInput,
): ProviderFailoverChainEntry | undefined {
  const currentVendor = input.currentVendor.trim().toLowerCase();
  const currentModel = input.currentModel.trim();
  return input.chain.find((entry) => {
    const vendor = entry.vendor.trim().toLowerCase();
    if (vendor === currentVendor && entry.model.trim() === currentModel) return false;
    if (input.quarantined?.has(vendor) === true) return false;
    if (input.tried.has(failoverChainEntryKey(entry))) return false;
    if (vendor !== currentVendor && input.tried.has(vendor)) return false;
    const option = input.options.find((candidate) => candidate.vendor.trim().toLowerCase() === vendor);
    return option !== undefined
      && failoverCandidateAllowed(input, option, true)
      && canHoldCurrentContext(entry.model, vendor, input.currentContextTokens);
  });
}

/** Environment controls for the chat route's privacy boundary. */
export const OMEGA_LOCAL_ONLY_ENV = "OMEGA_LOCAL_ONLY" as const;
export const OMEGA_ALLOW_REMOTE_FAILOVER_ENV = "OMEGA_ALLOW_REMOTE_FAILOVER" as const;

function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/** `via: local` means no remote credential is involved, except for the local Claude CLI adapter. */
export function isLocalChatProvider(option: TuiModelOption | undefined): boolean {
  return option?.via === "local" && option.credential !== "local-cli";
}

/** Automatic failover stays local under OMEGA_OFFLINE (no new network route) and under OMEGA_LOCAL_ONLY. */
export function localOnlyChatEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, "OMEGA_OFFLINE") || envFlag(env, OMEGA_LOCAL_ONLY_ENV);
}

export function remoteFailoverAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, OMEGA_ALLOW_REMOTE_FAILOVER_ENV);
}

export interface FailoverPolicyInput {
  readonly options: readonly TuiModelOption[];
  readonly currentVendor: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Managed policy callback; a false result excludes the target from automatic failover. */
  readonly isProviderAllowed?: (vendor: string) => boolean;
}

/** Explain why this route may not send a turn to a remote provider. */
export function remoteChatRouteBlockReason(input: {
  readonly option?: TuiModelOption;
  readonly env?: NodeJS.ProcessEnv;
}): string | undefined {
  // OMEGA_OFFLINE only stops Omega's own background requests; a route the user chose still runs.
  if (!envFlag(input.env ?? process.env, OMEGA_LOCAL_ONLY_ENV)) return undefined;
  if (isLocalChatProvider(input.option)) return undefined;
  return "Remote chat is disabled by local-only mode (OMEGA_LOCAL_ONLY=1). Choose Ollama/LM Studio or unset OMEGA_LOCAL_ONLY.";
}

function failoverCandidateAllowed(
  input: FailoverPolicyInput & { readonly currentOption?: TuiModelOption; readonly allowRemoteFailover?: boolean },
  option: TuiModelOption,
  allowSameVendor = false,
): boolean {
  const vendor = option.vendor.trim().toLowerCase();
  const currentVendor = input.currentVendor.trim().toLowerCase();
  if (
    !option.configured
    || (option.via !== "env" && option.authMode !== "apiKey")
    || (vendor === currentVendor && !allowSameVendor)
    || input.isProviderAllowed?.(vendor) === false
  ) return false;
  const env = input.env ?? {};
  if (localOnlyChatEnabled(env)) return isLocalChatProvider(option);
  return !isLocalChatProvider(input.currentOption)
    || input.allowRemoteFailover === true
    || remoteFailoverAllowed(env)
    || isLocalChatProvider(option);
}

/** The next configured alternate that cannot violate local-only or managed-provider policy. */
export function pickFailoverProvider(
  input: PickFailoverProviderInput & FailoverPolicyInput & {
    readonly currentOption?: TuiModelOption;
    readonly allowRemoteFailover?: boolean;
  },
): TuiModelOption | undefined {
  const tried = new Set([...input.tried].map((vendor) => vendor.trim().toLowerCase()));
  return input.options.find(
    (option) => failoverCandidateAllowed(input, option)
      && !tried.has(option.vendor.trim().toLowerCase())
      && canHoldCurrentContext(option.defaultModel, option.vendor, input.currentContextTokens)
  );
}

/**
 * Whether an automatic target crosses the user's billing boundary. Subscription routes are not
 * priced per token, while env/API-key targets are the metered routes that may spend money.
 */
export function crossesPlanToMeteredFailover(input: {
  readonly sourceBilling: "plan" | undefined;
  readonly target: TuiModelOption;
}): boolean {
  return input.sourceBilling === "plan"
    && (input.target.via === "env" || input.target.authMode === "apiKey");
}

export type MeteredFailoverPermission = "allow" | "ask" | "deny";

/** Decide whether an automatic plan-to-metered switch may proceed, without touching the UI. */
export function meteredFailoverPermission(input: {
  readonly crossesBillingBoundary: boolean;
  readonly explicitOptIn: boolean;
  readonly headless: boolean;
  readonly canAsk: boolean;
}): MeteredFailoverPermission {
  if (!input.crossesBillingBoundary || input.explicitOptIn) return "allow";
  return input.headless || !input.canAsk ? "deny" : "ask";
}

/** The recovery action for a failed attempt, decided PURELY from the turn's trace + checkpoint state. */
export type TurnRecovery =
  | { readonly kind: "fail" }
  | { readonly kind: "rerequest" }
  | { readonly kind: "failover"; readonly provider: TuiModelOption; readonly reason: string }
  | { readonly kind: "resume"; readonly keptResults: number };

export interface TurnRecoveryInput {
  readonly error: unknown;
  /** True once Esc/Ctrl-C aborted the turn — never recover an aborted turn. */
  readonly aborted: boolean;
  /** True once the retry budget is spent — fall through to the classified error copy. */
  readonly budgetExhausted: boolean;
  /** True once ANY assistant narration streamed to the UI this turn (re-running would duplicate it). */
  readonly visibleTrace: boolean;
  /** Tools STARTED this attempt (the W1-02 no-trace tally). */
  readonly toolsStarted: number;
  /** Journaled SUCCEEDED tool steps for this turn's run id — the replayable checkpoint. */
  readonly checkpointCount: number;
  /** The configured alternate to fail over to on a brownout, if any (from `pickFailoverProvider`). */
  readonly failoverProvider?: TuiModelOption;
  /**
   * Whether the caller can SAFELY replay the journaled checkpoint back into the model loop. False
   * until the core runtime journal uses content-addressed step ids (see the CORE DELTA above); while
   * false a `resume` is never returned and the tools-started case keeps the W1-02 floor.
   */
  readonly resumeReplaySafe: boolean;
  /** Injectable transient classifier (defaults to the shared `isTransientChatError`). */
  readonly isTransient?: (error: unknown) => boolean;
}

/**
 * Decide how a failed attempt recovers. Ordering encodes the safety invariants:
 *   fail    — aborted, budget spent, or a fatal (non-transient) class → the classified error copy.
 *   fail    — visible narration already streamed → no core narration-replay yet, so a re-run would
 *             duplicate it; W1-02 falls through here too.
 *   resume  — a real checkpoint exists AND the caller vouches replay is safe → re-run the SAME run id
 *             so the succeeded tools replay instead of re-firing (recovers PAST the W1-02 line).
 *   fail    — a started-but-unsucceeded tool with no safe checkpoint → re-running would re-fire it;
 *             this is exactly the W1-02 `attemptLeftNoTrace()===false` floor.
 *   failover— clean W1-02 window + a vendor brownout + a configured alternate → switch provider.
 *   rerequest — clean W1-02 window, anything else transient → plain same-provider re-run (W1-02).
 */
export function decideTurnRecovery(input: TurnRecoveryInput): TurnRecovery {
  const transient = isModelFamilyFailure(input.error)
    || (input.isTransient ?? isTransientChatError)(input.error);
  if (input.aborted || input.budgetExhausted || !transient) {
    return { kind: "fail" };
  }
  if (input.visibleTrace) {
    return { kind: "fail" };
  }
  if (input.resumeReplaySafe && input.checkpointCount > 0) {
    return { kind: "resume", keptResults: input.checkpointCount };
  }
  if (input.toolsStarted > 0) {
    return { kind: "fail" };
  }
  if (input.failoverProvider !== undefined && (isVendorBrownout(input.error) || isModelFamilyFailure(input.error))) {
    return { kind: "failover", provider: input.failoverProvider, reason: brownoutReason(input.error) };
  }
  // A model the account cannot use fails the same way on a resend; only another vendor (above) can help.
  if (isModelUnavailableError(errorText(input.error))) return { kind: "fail" };
  return { kind: "rerequest" };
}

/**
 * Stable run id for a turn — identical across every retry attempt AND across a process re-submit of
 * the same session + turn, so the durable journal's succeeded steps are found on resume. This is the
 * value a caller would pass as `journal.runId` once safe replay is wired.
 */
export function durableTurnRunId(input: { readonly sessionId: string; readonly turn: number }): string {
  const session = input.sessionId.trim().length > 0 ? input.sessionId.trim() : "chat";
  return `chat-turn-${session}-${Math.max(0, Math.floor(input.turn))}`;
}

/** How many tool steps for `runId` reached `succeeded` in the durable journal — the resumable count. */
export async function countSucceededCheckpoints(
  store: OmegaDurableTaskJournalStore,
  runId: string,
  epochId: string = DURABLE_TURN_EPOCH_ID
): Promise<number> {
  const succeeded: OmegaDurableTaskJournalStatus = "succeeded";
  const records = await store.list({ taskId: runId, epochId, status: succeeded });
  return records.length;
}

/** Failover receipt — names the outgoing model, the honest cause, and the provider we switched to. */
export function formatFailoverReceipt(input: {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  /** Target window, shown when it is smaller than the active model's window. */
  readonly targetContextWindow?: number;
  readonly currentContextWindow?: number; readonly switchBack?: string;
}): string {
  const targetWindow = input.targetContextWindow;
  const currentWindow = input.currentContextWindow;
  const windowNote = targetWindow !== undefined
    && Number.isFinite(targetWindow)
    && targetWindow > 0
    && (currentWindow === undefined || targetWindow < currentWindow)
    ? ` (${Math.round(targetWindow / 1000)}k context window)`
    : "";
  return `⇄ failover — ${input.from} was ${input.reason}; switched to ${input.to}${windowNote}, re-running this turn${input.switchBack === undefined ? "" : ` · ${paidRouteStays(input.to, input.switchBack)}`}`;
}

/**
 * A failed alternate never becomes the session's new default route. `reason` is one label from
 * {@link describeFailoverFailure} (never the provider's own text, which can carry a key); without one the
 * receipt reads as it always has.
 */
export function formatFailoverRollbackReceipt(input: {
  readonly target: string;
  readonly restored: string;
  readonly reason?: string;
}): string {
  const why = input.reason !== undefined && input.reason.length > 0 ? ` (${input.reason})` : "";
  return `⇄ automatic failover to ${input.target} did not complete${why}; restored ${input.restored}`;
}

/** Resume receipt — emitted only when a real checkpoint (≥1 succeeded tool step) exists. */
export function formatResumeReceipt(keptResults: number): string {
  const n = Math.max(1, Math.floor(keptResults));
  return `↺ resumed from checkpoint — kept ${n} tool result${n === 1 ? "" : "s"}; continuing this turn`;
}

/**
 * Why an automatic failover target failed, as ONE label from a closed set — never the provider's own text,
 * which can echo a key, an account id or a request body. The rollback receipt names it:
 * "⇄ automatic failover to OpenRouter did not complete (key rejected); restored gpt-5.6-sol".
 */
export const FAILOVER_FAILURE_REASONS = Object.freeze({
  revoked: "sign-in revoked",
  keyRejected: "key rejected",
  accessDenied: "access denied",
  usageLimit: "usage limit reached",
  outOfCredit: "out of credit",
  noRoute: "no route to that model",
  timedOut: "timed out",
  overloaded: "overloaded",
  rateLimited: "rate limited",
  unavailable: "unavailable",
  serverError: "server error",
  unreachable: "provider unreachable",
  streamStalled: "stream stalled",
  safety: "blocked by the provider's safety policy",
  interrupted: "interrupted",
  superseded: "a newer turn took over",
  routeChanged: "the model was changed",
  noCredential: "no credential for it",
  managedPolicy: "blocked by managed model policy",
  unknown: "unrecognized error",
} as const);

export type FailoverFailureReason = (typeof FAILOVER_FAILURE_REASONS)[keyof typeof FAILOVER_FAILURE_REASONS];

const NO_ROUTE_PATTERNS: readonly RegExp[] = [
  /\b404\b/,
  /\bnot[ _-]?found\b/i,
  /\bno endpoints?\b/i,
  /\bno (?:allowed )?providers?\b/i,
  /\bno route\b/i,
  /\bdoes not exist\b/i,
  /\bunknown model\b/i,
  /\bmodel_not_found\b/i,
  /\bunsupported model\b/i,
];

const TIMEOUT_PATTERNS: readonly RegExp[] = [
  /\btimed?[ _-]?out\b/i,
  /\btimeout\b/i,
  /\betimedout\b/i,
  /\b408\b/,
  /\b504\b/,
  /\bdeadline exceeded\b/i,
];

/** Classify the alternate's failure into one {@link FAILOVER_FAILURE_REASONS} label. Reads the error; prints none of it. */
export function describeFailoverFailure(error: unknown): FailoverFailureReason {
  if (error instanceof Error && error.name === "AbortError") return FAILOVER_FAILURE_REASONS.interrupted;
  const text = errorText(error);
  if (isRevokedOAuthError(text)) return FAILOVER_FAILURE_REASONS.revoked;
  if (isAuthError(text)) return FAILOVER_FAILURE_REASONS.keyRejected;
  if (/\b403\b|\bforbidden\b|\bpermission denied\b/i.test(text)) return FAILOVER_FAILURE_REASONS.accessDenied;
  if (isUsageLimitError(text)) return FAILOVER_FAILURE_REASONS.usageLimit;
  if (isQuotaError(text)) return FAILOVER_FAILURE_REASONS.outOfCredit;
  if (NO_ROUTE_PATTERNS.some((re) => re.test(text))) return FAILOVER_FAILURE_REASONS.noRoute;
  if (TIMEOUT_PATTERNS.some((re) => re.test(text))) return FAILOVER_FAILURE_REASONS.timedOut;
  if (/\boverloaded\b|\b529\b/i.test(text)) return FAILOVER_FAILURE_REASONS.overloaded;
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return FAILOVER_FAILURE_REASONS.rateLimited;
  if (/\b503\b|\b(?:temporarily|service) unavailable\b/i.test(text)) return FAILOVER_FAILURE_REASONS.unavailable;
  if (isStreamStallError(text)) return FAILOVER_FAILURE_REASONS.streamStalled;
  if (isNetworkError(text)) return FAILOVER_FAILURE_REASONS.unreachable;
  if (isSafetyRefusalError(text)) return FAILOVER_FAILURE_REASONS.safety;
  if (/\b5\d\d\b|web server is returning|\bbad gateway\b/i.test(text)) return FAILOVER_FAILURE_REASONS.serverError;
  return FAILOVER_FAILURE_REASONS.unknown;
}

/**
 * Why the live switch to a failover target was refused before any request was sent, as one label, or
 * undefined when nothing should be said (a newer turn or a manual switch superseded it and says its own).
 */
export function describeFailoverSwitchFailure(reason: string | undefined): FailoverFailureReason | undefined {
  const text = reason ?? "";
  if (/\bsuperseded\b/i.test(text)) return undefined;
  if (/\bnot configured\b|\blog in\b|\bno (?:api )?key\b|\bmissing (?:api )?key\b/i.test(text)) {
    return FAILOVER_FAILURE_REASONS.noCredential;
  }
  if (/\bunknown model provider\b/i.test(text)) return FAILOVER_FAILURE_REASONS.noRoute;
  if (/\bmanaged (?:model )?policy\b|\bmanaged settings failed closed\b|\bblocked by managed settings\b/i.test(text)) {
    return FAILOVER_FAILURE_REASONS.managedPolicy;
  }
  return describeFailoverFailure(new Error(text));
}

/** The failover never bound its target (see {@link describeFailoverSwitchFailure}); the turn stays where it was. */
export function formatFailoverSkippedReceipt(input: {
  readonly target: string;
  readonly kept: string;
  readonly reason: string;
}): string {
  return `⇄ automatic failover to ${input.target} did not start (${input.reason}); staying on ${input.kept}`;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import {
  isAuthError,
  isModelUnavailableError,
  isNetworkError,
  isQuotaError,
  isRevokedOAuthError,
  isSafetyRefusalError,
  isStreamStallError,
  isUsageLimitError,
} from "./auth-error-hint.js";

/** What to type to put the chat back on `vendor`'s `model`: `/model` reads a vendor id, then a model id. */
export function modelSwitchCommand(vendor: string, model: string): string {
  return `/model ${vendor} ${model}`;
}

/** The body of the card that asks before a chat leaves a subscription at its limit for a route billed per token. */
export function paidRouteCardDetail(target: string, switchBack: string): string {
  return (
    "The subscription route reached its usage limit. "
    + `If you switch, this message and every later one in this chat go to ${target}, an API-key route its provider may charge for. `
    + `The chat stays there until you type ${switchBack} to go back to the subscription.`
  );
}

function paidRouteStays(target: string, switchBack: string): string {
  return `every later message also goes to ${target}, which may charge for it; type ${switchBack} to go back to the subscription`;
}
