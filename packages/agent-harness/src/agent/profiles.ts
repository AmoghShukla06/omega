// Harness profiles — one concern: WHICH organs are on, with what knobs, per named configuration.
//
// Design rules (from the audited runtime semantics, runtime.ts:191-413):
//   - Every organ that costs a model call carries its cost caps IN the profile (never a bare boolean):
//     metacognition is default-OPEN without engageMinTokens; adversarial verify re-runs terminal
//     turns; forge codegen iterates. A profile is the single place bench economics are pinned.
//   - `governance.approval` is REQUIRED, never absent: with no approve handler the runtime
//     auto-DENIES every high-risk tool (runtime.ts:2229-2234) — an unattended "full-access" bench
//     without an explicit handler would silently measure the approval gate, not the agent.
//   - memory/learning are store CHOICES, not toggles: the runtime always constructs in-memory
//     defaults. Fresh per-task stores are the anti-leak default; a persistDir opts into durable
//     cross-task memory (itself an ablation axis).
//   - Ablation ids compose as "<base>~no-<organ>" (e.g. "full~no-contextManager") so a bench run
//     can attribute failure mass to a single organ by diffing two runs.

import { PYTHON_SESSION_PROTOCOL } from "./python-session-driver.js";

/** The five thresholds RuntimeContextManager requires (core exports no default — these mirror the CLI's). */
export const HARNESS_MONITOR_THRESHOLDS = {
  compactAtTokenFraction: 0.7,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 4,
  stallTurns: 6,
  maxFreshStarts: 3
} as const;

export interface ContextManagerConfig {
  /**
   * Wire the metacognition monitor. Once the transcript ≥ engageMinTokens it adds a bounded model
   * call (≤6K chars, 6 s timeout) only on a turn that shows a trouble signal; healthy turns use the
   * proxy feeling-of-knowing with no model call.
   */
  readonly metacognition: boolean;
  /** Transcript tokens before the monitor engages. Required: without it the monitor engages from the first turn. The CLI uses 8,000. */
  readonly engageMinTokens: number;
  /**
   * Explicit attention-budget override, in tokens. Absent: core resolves the window from the selected
   * provider's declared limits, then the model's catalog or family entry, else 180,000 tokens.
   */
  readonly windowMax?: number;
  /**
   * Cap large tool-result bodies fed to the model through a ContextAdmissionGate: a head and tail
   * slice, plus an `expand` pointer the model can call for the rest. It keeps a few huge tool outputs
   * (a 30 KB cloud CLI dump, say) from growing a long tool-heavy turn into a request too large to
   * send, which fails as `fetch failed`. Default off, so benchmark runs see tool output verbatim.
   */
  readonly admitToolResults?: boolean;
}

export interface ForagingConfig {
  /** Cap on autonomous web searches per run. The CLI uses 2. */
  readonly maxForagesPerRun: number;
  /** Rank results with a model relevance judge (one more model call per forage). Default off. */
  readonly relevanceJudge: boolean;
}

export interface ToolForgeEngineConfig {
  /** Cap on executable tool forges per run (each costs up to 4 codegen iterations). */
  readonly maxForgesPerRun: number;
}

interface AdversarialVerifyConfigBase {
  /** How many times a refuted final answer goes back to the agent (each re-enters the loop). Benchmarks use 1. */
  readonly maxRetries: number;
  /** `executed_spec` only: `block` refuses, `accept` passes an answer whose checks cannot run. The model skeptic always blocks. */
  readonly onError?: "accept" | "block";
}

/** The legacy injected model skeptic. It needs no isolated sandbox, so no isolation policy applies. */
export interface ModelSkepticAdversarialVerifyConfig extends AdversarialVerifyConfigBase {
  readonly mode?: "model_skeptic";
  /**
   * What happens when the repair retries run out and the skeptic still refutes the answer.
   *
   * - `deliver_refuted` (default): return the answer with a `refuted` receipt (surfaced as
   *   `AgentTaskResult.verification`). The skeptic runs nothing; its verdict is one model's opinion.
   *   Measured on 2026-10-15/16, 55–91% of its post-repair rejections were code that passed every
   *   benchmark test, and on GSM8K it erased 54 of grok-4.20's 100 answers. A skeptic whose last
   *   model call failed (a provider error, a timeout, a refused spend budget) judged nothing, so that
   *   answer arrives with an `abstained` receipt instead, or with the `refuted` receipt an earlier
   *   check gave it when the repair resubmitted it unchanged.
   * - `fail_closed`: discard the answer and fail the run. Use it only where an unconfirmed answer
   *   must never count; executed-spec verification is the posture for that.
   */
  readonly exhaustion?: "fail_closed" | "deliver_refuted";
  /**
   * On by default (unset, core's `{ maxContinuations: 2 }` applies; `{ maxContinuations: 0 }` turns it
   * off): when the repair retries run out and the skeptic still
   * refutes the answer under `deliver_refuted`, keep the task working instead of delivering, up to
   * `maxContinuations` times per task (2 is the suggested value). Each continuation is one more turn
   * of the same run: it spends the task's own turns, model calls, signal and spend budget and never
   * raises them; it is sent only while another turn and model call are left, and once the
   * continuations are spent the answer is delivered with its `refuted` receipt as without it. It is
   * a field of this organ, not of `verifyBeforeFinish`, because it changes what the skeptic's
   * exhaustion does (beside `exhaustion`), turns off with the organ under `~no-adversarialVerify`,
   * and needs no mutation-check reminder; `verifyBeforeFinish` arms that reminder whenever present.
   * `false` or `{ maxContinuations: 0 }` turns it off. See core's `InjectedAdversarialVerifyRuntimeOptions.continueOnRefutation`.
   */
  readonly continueOnRefutation?: { readonly maxContinuations: number } | false;
}

/** Core's executed specification verifier: it runs real checks inside a disposable isolated sandbox. */
export interface ExecutedSpecAdversarialVerifyConfig extends AdversarialVerifyConfigBase {
  readonly mode: "executed_spec";
  /**
   * REQUIRED, DECLARED fail-open/fail-closed policy for the case where the host can offer no
   * disposable isolated verifier attempt.
   *
   *   - `block`   — an unavailable verifier refutes the turn (release/benchmark posture).
   *   - `abstain` — the run proceeds UNVERIFIED and its record must say so.
   *
   * This is a required field, not a default, precisely because it used to be INFERRED from
   * `profile.id`: a profile rename (e.g. alpha-parity → managed-v1) silently flipped a safety gate
   * from fail-closed to fail-open. Every executed-spec profile must now state its own posture in
   * code you can grep, and {@link HarnessExecutedVerificationIdentity} must agree with it.
   */
  readonly isolationUnavailable: "abstain" | "block";
}

export type AdversarialVerifyConfig =
  | ModelSkepticAdversarialVerifyConfig
  | ExecutedSpecAdversarialVerifyConfig;

/**
 * Switches that turn each component on or off. `false` means the component is absent and none of it
 * runs; an object turns it on with those settings.
 */
/**
 * Settings for `OrganToggles.sideCallCaching`, the measured candidate for the cost of the organs' side calls (the
 * metacognition monitor and the model skeptic). `true` takes every default.
 */
export interface SideCallCachingConfig {
  /** Mark each side call's prefix for the prompt cache. Default true; `false` leaves the output allowance and the budget. */
  readonly cacheMarks?: boolean;
  /** Most side calls per organ wiring (one run): the monitor's and the skeptic's together. Default 40. */
  readonly budget?: number;
  /** Output allowance of the monitor's call, in tokens. Default 1,024. Not applied to a reasoning route. */
  readonly metacognitionMaxOutputTokens?: number;
  /** Output allowance of the skeptic's call, in tokens. Default 4,096. Not applied to a reasoning route. */
  readonly skepticMaxOutputTokens?: number;
  /** Called for each side call, sent or refused by the budget, with the running counts. */
  readonly onSideCall?: (event: SideCallEvent) => void;
}

/** One side call as `SideCallCachingConfig.onSideCall` reports it. `used` counts the calls sent so far, this one included when sent. */
export interface SideCallEvent {
  readonly kind: "metacognition" | "skeptic";
  readonly status: "sent" | "refused";
  readonly used: number;
  readonly budget: number;
}

/** Switches that turn each component on or off: `false` leaves the component out, and an object turns it on with those settings. */
export interface OrganToggles {
  /**
   * Default on (`false` opts out): mark the side calls' stable prefix for the prompt cache, size their
   * output allowance to what each needs, and stop them at a per-run budget. A side call
   * is its own request and shares no prefix with the agent's, and a refused call fails the way a failed one
   * does (the monitor reads as low confidence, the skeptic as unavailable).
   */
  readonly sideCallCaching?: boolean | SideCallCachingConfig;
  readonly contextManager: false | ContextManagerConfig;
  readonly curiosity: false | { readonly baseSeed: number };
  readonly toolSkill: boolean;
  /** Advisory forge-hint loop (proposes tools after repeated failures; zero model cost). */
  readonly toolForgeHints: boolean;
  /** EXECUTABLE forge_tool engine (model can create + attach real tools mid-run). */
  readonly toolForgeEngine: false | ToolForgeEngineConfig;
  readonly foraging: false | ForagingConfig;
  readonly pressure: boolean;
  readonly embodiment: boolean;
  /**
   * Embodied-curiosity stall detection layered on the `embodiment` component (requires `embodiment:
   * true` — a no-op otherwise). Zero extra model calls: a pure, deterministic ranking over
   * progress signals the runtime already collects. When a turn sequence shows no new information
   * for `stallWindowTurns` consecutive turns, proposes the highest-information-gain alternative
   * subgoal as a transient hint. Absent or false: no stall detection.
   */
  readonly embodiedCuriosity: boolean;
  readonly rotDetector: boolean;
  readonly adversarialVerify: false | AdversarialVerifyConfig;
}

/**
 * Approval posture for unattended runs. "auto-approve" records an approval for every risky call
 * (full tool power); "deny-high" refuses risk≥high tools (the safety-ablation arm).
 */
export type ApprovalMode = "auto-approve" | "deny-high";

export interface GovernanceConfig {
  readonly approval: ApprovalMode;
  /** Fail-closed spend ceiling per task run; absent ⇒ unbounded (rely on maxTurns + timeout). */
  readonly spendBudget?: { readonly maxRunTokens?: number; readonly maxRunUsd?: number };
  /** Default-deny pre-action gate: only a tool whose `readOnly: true` counts from its source passes, as `countsAsReadOnlyTool` decides (ablation arm; off measures the agent). */
  readonly preActionDeny: boolean;
  /** Hash-chained syscall authorize+audit (wires table AND principal together — one without the other is a silent no-op). */
  readonly syscallAudit: boolean;
}

export interface MemoryConfig {
  /** Directory for memory and learning stores on disk, shared across tasks. Absent: a fresh in-memory store per task, so nothing carries between tasks. */
  readonly persistDir?: string;
}

export interface SocietyConfig {
  /** Peer review rounds inside each member's subtask, as `runSociety`'s `maxPeerRounds`; passed only with `runSocietyTask`'s `peerReviewExecutorRevision` (society.ts), else no peer is asked. */
  readonly maxPeerRounds?: number;
  /** "flat" mode: `runSociety`'s `askMember`. Default on (core's default): members get `ask_member` in their toolkit, at most 2 asks per subtask, each reply waited for up to 60 s. `false` turns it off. */
  readonly askMember?: boolean | SocietyAskMemberOptions;
  /**
   * Survival pressure across waves: once per wave, core's `runSociety` removes at-risk members and
   * adds offspring of the members that did well, up to `carryingCapacity`. Absent: no society
   * evolution state is created at all. It is separate from the other society-evolution behaviours
   * (role optimization, tool needs, specialization), which stay off even when this is set, so a run
   * can measure survival pressure on its own.
   */
  readonly survivalPressure?: {
    /** Maximum live members after cull+reproduce. */
    readonly carryingCapacity: number;
  };
  /**
   * "flat" (default): core's `runSociety` fixed-roster engine (society.ts). "verified": proof-gated
   * recursive decomposition (verified-task-tree.ts, see verified-society.ts) — a node only advances
   * on a REAL executed certificate; fail-closed to decompose/abandon otherwise. Only meaningful for
   * tasks that carry `metadata.verifyCommand` (a real shell check); an open-ended goal with none will
   * correctly abandon rather than fabricate success.
   */
  readonly mode?: "flat" | "verified";
  /** Depth bound for "verified" mode. Default 2. Ignored in "flat" mode. */
  readonly verifiedMaxDepth?: number;
  /** "flat" mode: whole-society wall clock in ms. Default `HARNESS_SOCIETY_MAX_WALL_CLOCK_MS` (society.ts). */
  readonly maxWallClockMs?: number;
  /**
   * "flat" mode: one member's deadline in ms. Default: the run clock (`maxWallClockMs`). A shorter deadline marks a
   * timed-out member abandoned while it may still be running, and core can then start the next member in the
   * shared workdir (society.ts).
   */
  readonly perSubtaskMs?: number;
}

export interface HarnessProfile {
  readonly id: string;
  /** Task-scoped persistent Python execution, alongside or instead of file/shell tools. */
  readonly pythonSession?: { readonly mode: "alongside" | "replace"; readonly protocol: string };
  readonly maxTurns: number;
  /** Opt-in bounded reminder to execute a check after workspace mutations; absent means off. */
  readonly verifyBeforeFinish?: import("@omega/core").VerifyBeforeFinishPolicy;
  /**
   * The strict verify gate for single-agent runs: ON by default for single-agent harness runs; `"off"` turns it off.
   * A task's `verifyGate` overrides it. ON by default; effect being measured.
   */
  readonly verifyGate?: "strict" | "off";
  /** Opt-in zero-LLM completion audit and one-mutating-call-per-turn hygiene (core `completionAudit`); absent means off. */
  readonly completionAudit?: boolean;
  readonly toolConcurrency: number;
  /**
   * Optional profile-owned completion contract shared by agent surfaces. Alpha parity hashes this
   * contract into the shared policy identity; surface-specific prompt text remains declarative.
   */
  readonly completionInstructions?: string;
  /** Completion gate selected by the shared profile; included in resolved parity identity. */
  readonly verificationMode?: "model-skeptic" | "executed-spec-audit";
  /** Register core's web_search tool (keyless DuckDuckGo fallback ⇒ works zero-config). */
  readonly webSearch: boolean;
  /** Shorten tool/schema descriptions and omit schema examples. Opt-in; false or absent keeps full definitions. */
  readonly compactToolDefinitions?: boolean;
  /**
   * Zero-LLM write guard, off by default (opt-in; `true` turns it on): a tool that declares `mutating: true` runs only when each
   * `idParams` value came from an earlier tool result and the agent named the action before a user message; the same
   * read repeated 3 times in a row is not run again. A refused call ends as a failed tool call whose error is a set
   * refusal text, and adds a value-free event; `writeGuard` on the task result (a single run, a society or a verified
   * society) holds the counters. Its effect on task success is not yet reported.
   */
  readonly writeGuard?: boolean;
  /**
   * How the harness's rarely-used built-in tools reach the model. `"deferred"` or absent (the default) marks four rarely-used built-in tools (`extract_pdf`, `extract_spreadsheet`,
   * `file_delete`, `file_move`) with `deferLoading: true`; web tools stay loaded. `"eager"` sends every tool in every request. On a route that takes server tool search (Anthropic's API, or
   * OpenAI Responses with `toolSearch: "hosted"`) the provider leaves their definitions out of the prompt and loads one
   * when the model finds it. On any other route (the H2H relay, Chat Completions) the harness searches on its own side:
   * the deferred tools are left out of `tools` until the model finds them with `tool_search`, which names them, and the
   * requests after that carry the tools found, appended after the base tools and kept for the rest of the run. No request
   * carries a server tool type, `defer_loading` or `deferred_tools` on such a route. The core loop tools (shell, terminal_exec, file_read, file_write, file_list,
   * edit_file, grep, find_files, tool_search) and every tool a caller injects stay loaded. The default is `"deferred"`;
   * `"eager"` opts out and sends every tool definition on every request.
   */
  readonly toolLoading?: "eager" | "deferred";
  /**
   * Characters of one command's output the model sees inline: shell, terminal_exec, grep and fetch_url. Unset keeps
   * core's defaults (shell and terminal_exec 10,000, terminal_exec stderr 4,000, grep and fetch_url 20,000). A longer
   * shell or terminal_exec output comes back as its head (60%) and tail after a notice, and the full text is saved for
   * the model to read, so raising this buys a bigger first view (a long document whole), not completeness; every cut
   * output costs up to this much context.
   */
  readonly toolOutputChars?: number;
  /**
   * The share of the model's input budget a context-overflow cut takes the request down to (core's
   * `contextOverflowRefillFraction`; above 0, at most 0.95). Unset takes 0.5; core's own default is 0.75. A lower value cuts less often, each
   * cut dropping more older context; every cut rewrites the provider's cached prefix, so fewer cuts mean fewer large cache
   * writes. Any number in (0, 0.95] opts out of the 0.5 default; 0.75 restores core's cut size.
   */
  readonly contextOverflowRefillFraction?: number;
  /**
   * Keep a run's turn hints compact (core's `OmegaRuntimeOptions.compactTurnHints`): on a route that keeps hints in the
   * transcript, a hint line an earlier hint of the run already carried is not written again, and the Anthropic route
   * sends a kept hint inside the user turn it follows. On unless `false`; the effect on cost and accuracy is unmeasured.
   */
  readonly compactTurnHints?: boolean;
  /**
   * `true`: a context-overflow cut receipts the newest eligible tool results first (core's `cacheSafeOverflowTrim`) and marks
   * the last message before the first one it cut as a stable cache breakpoint, so the provider's cached prefix up to it is
   * still read and only the edited tail is written. On unless `false`, which keeps the oldest-first cut.
   */
  readonly cacheSafeOverflowTrim?: boolean;
  readonly organs: OrganToggles;
  readonly governance: GovernanceConfig;
  readonly memory: MemoryConfig;
  /** Multi-agent mode: decompose + run members through the SAME composed runner. */
  readonly society: false | SocietyConfig;
}

/** The default for `OrganToggles.sideCallCaching` when a profile leaves it unset; `false` opts out. */
export const DEFAULT_SIDE_CALL_CACHING = true as const;
/** The default for `HarnessProfile.contextOverflowRefillFraction` when a profile leaves it unset; any number in (0, 0.95] opts out. */
export const DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION = 0.5;

/** The cost options of a profile as a built agent resolves them: an unset option takes its default, an explicit value wins. */
export function resolveCostOptions(profile: HarnessProfile): {
  readonly toolLoading: "eager" | "deferred";
  readonly compactTurnHints: boolean;
  readonly contextOverflowRefillFraction: number;
  readonly cacheSafeOverflowTrim: boolean;
  readonly sideCallCaching: boolean | SideCallCachingConfig;
} {
  return {
    toolLoading: profile.toolLoading ?? "deferred",
    compactTurnHints: profile.compactTurnHints ?? true,
    contextOverflowRefillFraction: profile.contextOverflowRefillFraction ?? DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION,
    cacheSafeOverflowTrim: profile.cacheSafeOverflowTrim ?? true,
    sideCallCaching: profile.organs.sideCallCaching ?? DEFAULT_SIDE_CALL_CACHING
  };
}

export const ALPHA_PARITY_PROFILE_ID = "alpha-parity-v1" as const;

/**
 * Generic completion discipline shared by alpha-parity surfaces. Keep this task and domain agnostic:
 * it directs verification quality without assuming a particular evaluator or implementation.
 */
export const ALPHA_PARITY_COMPLETION_INSTRUCTIONS = [
  "Before completing, derive verification cases from the task contract instead of treating any single happy-path check as sufficient.",
  "When a task names or imports a provided interface, base class, schema, protocol, fixture, or API contract, inspect that exact contract source before implementing; preserve every public name, signature, optional parameter and default, return shape, side effect, and error behavior; and derive verification from that contract instead of from implementation-specific convenience methods.",
  "Create a requirement-to-evidence matrix for every explicit constraint and every unbounded word such as all, any, never, safe, exact, or unchanged; do not finish while any row lacks an executed check.",
  "Execute contract-relevant positive cases and expected negative or error cases, and verify preservation and no-op behavior for inputs, state, and artifacts outside the requested change.",
  "When a task explicitly permits normalization through parsing or a named runtime, use and verify that parser or runtime's canonical semantics instead of assuming raw-byte preservation.",
  "For security-sensitive filtering, sanitization, authorization, or isolation, use a fail-closed structural allowlist or a proven complete invariant rather than a finite denylist, and execute a broad battery covering malformed, nested, case-varied, encoded, and alternate active-content elements, attributes, protocols, and clean round trips in the real execution engine.",
  "A self-written verifier must be independent from the implementation: it must not reuse the same allowlists, denylists, parser assumptions, or helper functions, and it must include a representative for every distinct requirement and input grammar class rather than only examples the implementation was designed around.",
  "Never fabricate a format-valid recovery or reconstruction answer: every recovered value must include source provenance linking it to the actual artifact.",
  "Exercise the real dependencies, runtime, interfaces, configuration, and output environment required by the contract; do not substitute mocks, stubs, or simplified paths unless the contract permits them.",
  "When behavior depends on a serialized, generated, installed, or deployed output, reload or restart that output through its actual final consumer and prove in a fresh process that the claimed behavior and metrics persist beyond producer-side or in-memory state.",
  "Verify installed dependencies and runnable entrypoints end to end in a fresh process: run every required command unconditionally and require its real exit status; do not mask failures with shell conditionals or fallbacks, and do not treat parsing, importing, setup, compilation, or process startup as proof that the required behavior executed.",
  "When the contract names a dependency, version, runtime, or entrypoint, prove installation and successful execution through that exact named path separately; synthesized outputs or a substitute algorithm satisfy neither requirement.",
  "Treat every explicitly named transport, API, CLI, hostname, identity, path, and caller boundary as part of the contract: an internal shortcut such as direct filesystem or in-process access does not prove the required external interface, even when both reach the same data.",
  "Probe relevant adversarial edge cases such as boundaries, invalid or empty inputs, repeated operations, and failure paths.",
  "Any verification that mutates task state must restore the contract-required final state, rerun every affected final-state assertion after the last mutation, and use proof from a check that leaves the required state intact. The required final state is the task's postcondition, not the pre-task snapshot: clean temporary probe data only, never undo requested configuration, stop required services, remove required deliverables, or leave a stated post-completion workflow unable to run.",
  "Inspect final artifacts directly, including files, outputs, metadata, and unintended leftovers, and compare them against the contract before claiming completion.",
  "If the contract requires executed proof and that proof is absent or incomplete, continue using tools to verify and repair rather than emitting a final answer."
].join(" ");

/** Legacy createHarnessAgent defaults: society off and fresh per-task in-memory stores; memory.persistDir selects file-backed stores. */
export function fullProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: "full",
    maxTurns: 10_000,
    toolConcurrency: 4,
    webSearch: true,
    compactToolDefinitions: false,
    organs: {
      contextManager: { metacognition: true, engageMinTokens: 8_000 },
      curiosity: { baseSeed: 1 },
      toolSkill: true,
      toolForgeHints: true,
      toolForgeEngine: { maxForgesPerRun: 1 },
      foraging: { maxForagesPerRun: 2, relevanceJudge: false },
      pressure: true,
      embodiment: true,
      embodiedCuriosity: true,
      rotDetector: true,
      adversarialVerify: { maxRetries: 1 }
    },
    governance: { approval: "auto-approve", preActionDeny: false, syscallAudit: false },
    memory: {},
    society: false,
    ...overrides
  };
}

export const LONG_HORIZON_PROFILE_ID = "long-horizon-v1" as const;

/**
 * Opt-in full composition for hour-scale tasks; 100,000 turns allows 3.47 turns/s over eight hours.
 * Each turn calls the model; organ caps stay unchanged (organs.ts). This is a backstop, not a timer.
 * No single-agent clock exists in HarnessProfile: the caller must bound the task with its signal.
 * Spend stays uncapped as in fullProfile; overrides can supply governance.spendBudget.
 */
export function longHorizonProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return fullProfile({ id: LONG_HORIZON_PROFILE_ID, maxTurns: 100_000, ...overrides });
}

/** Profile id of {@link longHorizonV2Profile}: opt-in v1 plus bounded verify-before-finish. */
export const LONG_HORIZON_V2_PROFILE_ID = "long-horizon-v2" as const;

/** Opt-in long-horizon-v1 composition plus bounded verify-before-finish; v1 stays unchanged. */
export function longHorizonV2Profile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return longHorizonProfile({ id: LONG_HORIZON_V2_PROFILE_ID, verifyBeforeFinish: { maxContinuations: 2 }, ...overrides });
}

/** Profile id of {@link pythonSessionProfile}: long-horizon tools plus a persistent python_session. */
export const PYTHON_SESSION_PROFILE_ID = "python-session-v1" as const;
/** Profile id of {@link pythonSessionReplaceProfile}: python_session replaces the file and shell tools. */
export const PYTHON_SESSION_REPLACE_PROFILE_ID = "python-session-v1-replace" as const;

/** Long-horizon composition with one persistent Python session per task attempt. */
export function pythonSessionProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return longHorizonProfile({ id: PYTHON_SESSION_PROFILE_ID, pythonSession: { mode: "alongside", protocol: PYTHON_SESSION_PROTOCOL }, ...overrides });
}

/** Same session, replacing the named file/shell tools while retaining other capabilities. */
export function pythonSessionReplaceProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return pythonSessionProfile({ id: PYTHON_SESSION_REPLACE_PROFILE_ID, pythonSession: { mode: "replace", protocol: PYTHON_SESSION_PROTOCOL }, ...overrides });
}

/** Shared release-safe composition used by the first product/benchmark parity proof. */
export function alphaParityProfile(): HarnessProfile {
  return {
    id: ALPHA_PARITY_PROFILE_ID,
    maxTurns: Number.MAX_SAFE_INTEGER,
    toolConcurrency: 4,
    completionInstructions: ALPHA_PARITY_COMPLETION_INSTRUCTIONS,
    verificationMode: "executed-spec-audit",
    webSearch: true,
    organs: {
      contextManager: { metacognition: true, engageMinTokens: 8_000 },
      curiosity: { baseSeed: 1 },
      toolSkill: true,
      toolForgeHints: true,
      toolForgeEngine: false,
      foraging: false,
      pressure: true,
      embodiment: true,
      embodiedCuriosity: true,
      rotDetector: true,
      // Alpha parity is a release posture: with no isolated verifier there is no verified pass, so
      // the turn is refused rather than accepted. Declared here, never derived from `id`.
      adversarialVerify: {
        mode: "executed_spec",
        maxRetries: 3,
        onError: "block",
        isolationUnavailable: "block"
      }
    },
    governance: { approval: "auto-approve", preActionDeny: false, syscallAudit: false },
    memory: {},
    society: false
  };
}

/** The low-cost baseline every comparison is measured against: the loop, tools and the components that make no model calls. */
export function leanProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: "lean",
    maxTurns: 1_000,
    toolConcurrency: 4,
    webSearch: true,
    organs: {
      contextManager: false,
      curiosity: false,
      toolSkill: false,
      toolForgeHints: false,
      toolForgeEngine: false,
      foraging: false,
      pressure: false,
      embodiment: false,
      embodiedCuriosity: false,
      rotDetector: false,
      adversarialVerify: false
    },
    governance: { approval: "auto-approve", preActionDeny: false, syscallAudit: false },
    memory: {},
    society: false,
    ...overrides
  };
}

/** Full profile + society decomposition (members execute through the same composed runner); no peer-review round (society.ts). */
export function societyProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return { ...fullProfile(), id: "society", society: { maxConcurrentSubtasks: 3 }, ...overrides };
}

const ABLATABLE_ORGANS = [
  "contextManager",
  "curiosity",
  "toolSkill",
  "toolForgeHints",
  "toolForgeEngine",
  "foraging",
  "pressure",
  "embodiment",
  "embodiedCuriosity",
  "rotDetector",
  "adversarialVerify"
] as const;

export type AblatableOrgan = (typeof ABLATABLE_ORGANS)[number];

/** Turn one component off, to measure what it contributes. The profile id gains `~no-<name>`. */
export function ablate(profile: HarnessProfile, organ: AblatableOrgan): HarnessProfile {
  return {
    ...profile,
    id: `${profile.id}~no-${organ}`,
    organs: { ...profile.organs, [organ]: false }
  };
}

/**
 * Resolve a profile id to its profile.
 *
 * Bases include `full`, `lean`, `society`, `alpha-parity-v1`, `long-horizon-v1`, `long-horizon-v2`,
 * `python-session-v1` and `python-session-v1-replace`. Turn components off with `~no-<name>` suffixes,
 * for example `full~no-contextManager~no-foraging`.
 *
 * @param id - The profile id, with any `~no-<name>` suffixes.
 * @returns The profile, with the named components off.
 * @throws {Error} When the base or a component name is unknown, so a typo never runs the wrong
 *   configuration.
 */
export function resolveProfile(id: string): HarnessProfile {
  const [base, ...suffixes] = id.split("~");
  let profile: HarnessProfile;
  if (base === "full") profile = fullProfile();
  else if (base === "lean") profile = leanProfile();
  else if (base === "society") profile = societyProfile();
  else if (base === ALPHA_PARITY_PROFILE_ID) profile = alphaParityProfile();
  else if (base === LONG_HORIZON_PROFILE_ID) profile = longHorizonProfile();
  else if (base === LONG_HORIZON_V2_PROFILE_ID) profile = longHorizonV2Profile();
  else if (base === PYTHON_SESSION_PROFILE_ID) profile = pythonSessionProfile();
  else if (base === PYTHON_SESSION_REPLACE_PROFILE_ID) profile = pythonSessionReplaceProfile();
  else throw new Error(`Unknown profile "${base}" (expected full | lean | society | alpha-parity-v1 | long-horizon-v1 | long-horizon-v2 | python-session-v1 | python-session-v1-replace).`);
  for (const suffix of suffixes) {
    if (!suffix.startsWith("no-")) throw new Error(`Bad profile suffix "~${suffix}" (expected ~no-<organ>).`);
    const organ = suffix.slice(3);
    if (!(ABLATABLE_ORGANS as readonly string[]).includes(organ)) {
      throw new Error(`Unknown ablatable organ "${organ}" (expected one of ${ABLATABLE_ORGANS.join(", ")}).`);
    }
    profile = ablate(profile, organ as AblatableOrgan);
  }
  return profile;
}

// Type-only; imported here so the cited declarations above keep their line numbers.
import type { SocietyAskMemberOptions } from "@omega/core";
import { SOCIETY_INTEGRATOR_MODE_DEFAULT } from "@omega/core";

/** `maxConcurrentSubtasks`, merged into the `SocietyConfig` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyConfig {
  /**
   * "flat" mode: how many members may work at the same time, as `runSociety`'s `maxConcurrentSubtasks`. Default `1`:
   * the members run one after another.
   *
   * Above 1, the subtasks of one wave (those that do not depend on each other) run up to this many at a time, and the
   * next wave starts once all of them have ended; a subtask that depends on another still waits for it. Each run keeps
   * its own sandbox and deadline (`perSubtaskMs`) and each member its own session. When the width is above 1 and the
   * task has a workdir, members work in their own copies of it, which core makes and merges after each wave (only a
   * workspace declared shared, `membersShareWorkspace`, runs them one at a time; `societyWidth` says so). Raise it for
   * independent pieces of work; members that change the same file differently end in a conflict. "verified" ignores it.
   *
   * It takes a whole number from 1 to 32 (`OMEGA_FAN_OUT_MAX_CONCURRENCY`, the cap the chat's society lanes have). Any
   * other value fails the task before the society plans anything or calls a model: `runSocietyTask`, and so the agent's
   * `runTask`, rejects with a `RangeError` that says the range. On the command line, `--max-concurrent-subtasks <n>`
   * sets it for `--profile society`. Bench records state the width asked, `1` when unset; `societyWidth.ran` the width run.
   */
  readonly maxConcurrentSubtasks?: number;
}

/**
 * The society a profile runs, as records state it. The composition record of every attempt hashes it, and
 * `agent-harness bench run` writes it into run.json and onto every attempt record (`BenchRunConfig.society`), so two
 * runs whose societies differ, such as in how many members may work at the same time, never look the same.
 */
export type HarnessSocietyDeclaration = {
  /** How the members run: the harness drives each of them through the agent's own runner (society.ts). */
  readonly mechanism: "harness-orchestrated/v1";
  /** `"off"` for a profile with no society, else its `SocietyConfig.mode` (`"flat"` when it sets none). */
  readonly mode: "off" | "flat" | "verified";
  /** `SocietyConfig.maxPeerRounds`, or `null` when the profile sets none or runs no society. */
  readonly maxPeerRounds: number | null;
  /**
   * "flat" mode only: how many members may work at the same time (`SocietyConfig.maxConcurrentSubtasks`). `1` when the
   * profile sets none, since that is what then runs.
   */
  readonly maxConcurrentSubtasks?: number;
  /** "flat" mode only: `"default"` when the profile sets no `maxConcurrentSubtasks`, `"profile"` when it sets one. */
  readonly maxConcurrentSubtasksSource?: "default" | "profile";
  /**
   * "flat" mode, more than one member at a time: `"verifier-only"` when the team's integrating step joins and checks the
   * parts (`SocietyConfig.integratorMode`, unset or set so), so its records differ from a rewriting team's. Absent for a
   * rewriting team, and for a team at a width of 1, which has no integrating step: they declare the fields they had before.
   */
  readonly integratorMode?: "verifier-only";
};

/**
 * The society a profile runs, in the form records state it. Pass it as `BenchRunConfig.society` to have run.json and
 * every attempt record state it, as `agent-harness bench run` does for a society profile.
 *
 * A "flat" society also states how many members may work at the same time: the profile's `maxConcurrentSubtasks`, or
 * `1` with `maxConcurrentSubtasksSource: "default"` when it sets none, and, with more than one at a time, `integratorMode:
 * "verifier-only"` when its integrating step joins and checks the parts. A profile with no society, or a "verified" one,
 * states only its mechanism, mode and `maxPeerRounds`, as its records always have.
 *
 * @param profile - The profile the agent was built with.
 * @returns The profile's society declaration.
 */
export function harnessSocietyDeclaration(profile: HarnessProfile): HarnessSocietyDeclaration {
  if (profile.society === false) return { mechanism: "harness-orchestrated/v1", mode: "off", maxPeerRounds: null };
  const mode = profile.society.mode ?? "flat";
  const maxPeerRounds = null; // The rounds that run: none. createHarnessAgent wires no peerReviewExecutorRevision, so no peer round runs (society.ts).
  if (mode !== "flat") return { mechanism: "harness-orchestrated/v1", mode, maxPeerRounds };
  const set = profile.society.maxConcurrentSubtasks;
  return {
    mechanism: "harness-orchestrated/v1",
    mode,
    maxPeerRounds,
    maxConcurrentSubtasks: set ?? 1,
    maxConcurrentSubtasksSource: set === undefined ? "default" : "profile",
    // A team that can integrate (more than one member at a time) says when it integrates verifier-only.
    ...((set ?? 1) > 1 && (Object.getOwnPropertyDescriptor(profile.society, "integratorMode")?.value ?? SOCIETY_INTEGRATOR_MODE_DEFAULT) === "verifier-only"
      ? { integratorMode: "verifier-only" as const } : {})
  };
}

/** `memberTurnShares` and `maxModelCalls`, merged into the `SocietyConfig` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyConfig {
  /**
   * "flat" mode: give each member run an equal share of the task's turns instead of all of them. Unset, as before, every
   * member run may take the task's whole `maxTurns` (the profile's `maxTurns` when the task sets none).
   *
   * Set to a whole number `n`, the share is worked out once, when the first member starts:
   *   - the society's own model calls made before then (the planner's, and a role proposal when the roster is not the
   *     default one) are taken from the task's turns first, one turn each;
   *   - the turns left are divided into `n` equal whole shares, and every member run gets one share as its `maxTurns`;
   *   - the remainder of that division is given to no member, and a share is never less than 1 turn.
   * For example, 24 turns, one planner call and `n` 3: (24 - 1) / 3 gives each member run 7 turns, and 2 turns go unused.
   * Set `n` to the number of member runs you expect: core tells a member nothing about the size of the plan, so the
   * harness cannot count them before they start. A plan with more runs than `n` can use more than the task's turns in
   * all; `maxModelCalls` caps the whole team. A whole number from 1 up; any other value fails the task before the
   * society plans. "verified" mode ignores it.
   */
  readonly memberTurnShares?: number;
  /**
   * "flat" mode: the most model calls the whole team may make on one task: the society's own (the planner's, and any
   * role proposal, peer reply or `ask_member` answer) and every call each member run makes, its components' included.
   * Once that many have been made no further member is started (`terminatedBy` is `maxModelCalls:<n>`). A call past the
   * limit is refused before it is sent, as a spend budget refuses one, and the member that asked ends `budget_exhausted`.
   * Either way the run ends `failed`, with an error that names the limit. Each call the harness asks for counts once,
   * however many times a provider retries it beneath. Unset: no limit. A whole number from 1 up; any other value fails
   * the task before the society plans. "verified" mode ignores it.
   */
  readonly maxModelCalls?: number;
}

/** `requireChainReason`, merged into the `SocietyConfig` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyConfig {
  /**
   * "flat" mode: `runSociety`'s `requireChainReason`. Default on above a `maxConcurrentSubtasks` of 1 (core's default): a
   * chain the planner writes without its one-sentence `chainReason` (the planner is asked for one) is not accepted, and
   * core's fallback lanes run instead; the run is not failed for it, `societyWork.planSubstituted` says so and core's
   * `chain-without-reason` diagnostic says why. `false` runs such a chain as planned, each step on its member in chain
   * order. A width of 1 never judges a chain.
   */
  readonly requireChainReason?: boolean;
}

/** `parts`, merged into the `SocietyConfig` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyConfig {
  /**
   * "flat" mode: the parts of the task, given by the caller instead of planned. When set, the society's planner is not
   * asked: the list is the team's whole plan (core's `decompositionAuthority: "fixed"`), and each part runs as one
   * member run, given its `goal`. No part depends on another, so the parts run up to `maxConcurrentSubtasks` at a time,
   * in list order, and each later one starts as a member finishes. Part `n` (from 1) is subtask `part-<n>`. Give at
   * most `maxSubtaskRuns` parts (default 20). A part's `owner`, when set, is the id of the member that runs it (one of
   * the team's candidates; the default team's are `harness:researcher`, `harness:implementer` and `harness:critic`);
   * unset, core assigns the part as it assigns a planned one. Unset, the planner plans the task as before.
   *
   * The list fails the task with a RangeError before the society plans or calls a model when it is empty, when a part's
   * goal is blank, when two goals are the same once case and punctuation are ignored (core would run only the first),
   * when an owner is not one of the team's candidates, or when it has more parts than `SocietyConfig.maxSubtaskRuns`
   * (default 20). "verified" mode ignores it.
   */
  readonly parts?: readonly { readonly goal: string; readonly owner?: string }[];
}

/** `integratorMode`, merged into the `SocietyConfig` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyConfig {
  /**
   * "flat" mode, with members at the same time in copies of the task's workdir: how the team's integrating step makes
   * the answer (core's `integratorMode`). Default `"verifier-only"`, core's `SOCIETY_INTEGRATOR_MODE_DEFAULT`: there is
   * no integrating run. Core joins the parts' answers, the task's required outputs are checked in the merged workdir
   * with no model call (core's `societyRequiredOutputsVerifier`), the completion check reads that check, and a path
   * members changed differently stays unsettled, so the run fails on it. `"rewrite"`: one harness run in the merged
   * workdir reads the parts, changes what the goal still needs and answers. Under `"verifier-only"` the result's
   * `societyTelemetry.integrator` says which path ran (`integratorMode`, `integratorRan`, `integratorVerifyCalls`,
   * `integratorRewriteCalls`, `memberConflict`, `memberConflictPaths`, `integratorVerified`, `integratorChecksRun`; verified only when at
   * least one required output was checked); under `"rewrite"` it carries none of them. A
   * width of 1, a shared workspace or a task with no workdir has no integrating step, so either value runs the same
   * there. Any other value fails the task with a `TypeError` before the society plans. On the command line,
   * `--society-integrator <rewrite|verifier-only>` sets it for `--profile society`. "verified" mode ignores it.
   */
  readonly integratorMode?: import("@omega/core").SocietyIntegratorMode;
}

/** `seats`, merged into the `SocietyConfig` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyConfig {
  /**
   * "flat" mode: N seats seat N members. The team gets a roster of this many seats instead of the default three
   * (`DEFAULT_SOCIETY_CANDIDATES`): `societySeatRoster(seats)`, ids `societySeatId(1)` to `societySeatId(N)`, that is
   * `harness:member-01` to `harness:member-NN` (two digits), all with the same capabilities, which say any member can do
   * any kind of work. Core forms the team with one required all-work role per seat (`seat-01` to `seat-NN`) and its
   * capability scorer as the bidder, so seat i fills role i: N seated members, deterministically, with no model call to
   * propose roles or to bid. Given `parts` run on those members by owner (a part's `owner` names a seat), or evenly over
   * the members free in a wave. Set it with `maxConcurrentSubtasks` to run K members at once on K seats. Unset, the
   * default three run under the fixed role set, as before.
   *
   * A whole number from 1 to `maxSubtaskRuns` (default 20, `HARNESS_SOCIETY_MAX_SEATS`); any other value fails the task with a RangeError before
   * the society plans or calls a model. Seats with `runSocietyTask`'s own `candidates` or `members` fail with a
   * TypeError. "verified" mode ignores it.
   */
  readonly seats?: number;
}

/**
 * Which terminal turns the model skeptic judges, and the shape of its verdict request. Declared at the
 * end of the file (interface merging) so that no line the docs cite above moves.
 */
export interface ModelSkepticAdversarialVerifyConfig {
  /**
   * Which terminal turns the model skeptic judges. A turn it does not judge gets a typed `abstained`
   * receipt and no skeptic model call; it is unverified, not verified.
   * - `"auto"` (default when unset): abstain on an explicit prose refusal (`declined_task`); and, for a
   *   turn that dispatched no state-changing tool call, on a reply that asks the user, in English, for
   *   details or confirmation (`verifiable_contract`) and on a follow-up turn of a conversation
   *   (`RunInput.history` holds prior turns; `effectful_work`). Single-shot completion answers,
   *   effectful turns and replies the English detector cannot read are judged. A state-changing call
   *   is one whose tool declares `mutating: true` when any offered tool does, else any call whose tool
   *   is not declared `readOnly`.
   * - `"effectful"`: abstain on prose refusals and on every turn that dispatched no state-changing tool.
   * - `"all"`: judge every terminal turn, as the skeptic did without this field.
   *
   * Measured on paired tau2 airline runs: `"auto"` held the pass rate at parity with judging every
   * turn while making about 5× fewer skeptic calls (median 0); turning the skeptic off lost 0.19 of
   * the pass rate (p = 0.004).
   */
  readonly eligibility?: "auto" | "all" | "effectful";
  /**
   * Send the skeptic's instructions as a system message with a two-line verdict contract (`VERDICT:`,
   * then one single-sentence `FLAW:` line when the verdict is not CORRECT, and no other text), and
   * request `"low"` reasoning effort on routes known to accept it. The verdict carries the same fields
   * either way: core's parser reads only the `VERDICT:` and `FLAW:` lines. Defaults to `true` when
   * `sideCallCaching` is on (the default) and `false` when it is off.
   */
  readonly compactVerdict?: boolean;
}

/** `maxSubtaskRuns`, merged into the `SocietyConfig` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyConfig {
  /**
   * "flat" mode: the most member runs (subtasks) the society starts, sent to core as `termination.maxSubtaskRuns`.
   * Default `20`, core's default: unset, no value is sent and core applies 20. It also bounds `parts` (at most that
   * many parts) and `seats` (at most that many seats; `HARNESS_SOCIETY_MAX_SEATS` is the default seat cap). A whole
   * number from 1 to 99; any other value fails the task with a RangeError before the society plans or calls a model.
   * "verified" mode ignores it.
   */
  readonly maxSubtaskRuns?: number;
}
/**
 * The strict verify gate's reminder budget, merged into the {@link HarnessProfile} declared above. Kept at the end of this
 * file so the lines cited above keep their numbers.
 */
export interface HarnessProfile {
  /**
   * How many times the strict verify gate sends a finish back before it allows an unverified one: core's
   * `VerifyGatePolicy.maxNudges`, an integer from 1 to 5. Absent means 1. Read only when the gate is on for the run.
   */
  readonly verifyGateMaxNudges?: number;
  /**
   * Carry open subgoals across turns through `AgentTaskInput.goalStack` and `AgentTaskResult.goalStack`.
   * Absent or `false` keeps the goal stack off. When `true`, each run wires a `GoalStack` into its
   * context manager, restores a matching-session input snapshot (ignoring and tracing a snapshot from
   * another session), exposes `omega_subgoal` to the model, and returns the updated snapshot stamped
   * with the run's session identifier.
   */
  readonly carryGoalStack?: boolean;
  /**
   * Opt-in duplicate-mutation suppression (`OmegaRuntimeRunOptions.dedupeIdenticalMutations`).
   * Absent or `false` keeps exact repeats enabled; `true` suppresses an exact repeat of a mutating
   * tool call that already succeeded in the same run.
   */
  readonly dedupeIdenticalMutations?: boolean;
  /**
   * Opt-in raw string tool-result serialization (`OmegaRuntimeRunOptions.rawStringToolResults`).
   * Absent or `false` keeps `JSON.stringify` on all tool messages; `true` passes successful unedited
   * string tool outputs verbatim without double-JSON-encoding.
   */
  readonly rawStringToolResults?: boolean;
  /**
   * Opt-in strict tool allowlist enforcement when `AgentTaskInput.allowedTools` is set: passes
   * `strictToolAllowlist: true` to the runtime (blocking silent `forge_tool` injection) while
   * keeping explicitly opted-in protocol tools (`omega_subgoal`, `omega_plan_action`) callable.
   */
  readonly strictAllowedTools?: boolean;
  /**
   * Opt-in context-aware pre-write policy/confirmation/grounding check before mutating tool calls
   * (`createModelPreWriteAuthorizer`). Absent or `false` keeps pre-write verification off.
   */
  readonly preWriteVerify?: false | true | {
    readonly maxBlocksPerCallSignature?: number;
    readonly maxBlocksPerRun?: number;
    readonly maxOutputTokens?: number;
  };
  /**
   * Opt-in policy-respecting completeness check before final replies (`createPolicyCompletenessVerifier`).
   * Retains full system instructions, never refutes valid policy refusals or confirmation prompts,
   * and catches partial multi-action execution or phantom state-change claims.
   */
  readonly policyCompleteness?: false | true | {
    readonly maxRetries?: number;
    readonly maxOutputTokens?: number;
  };
}

/**
 * The opt-in phantom-completion check of the model skeptic's `"auto"` eligibility. Declared at the end of the
 * file (interface merging) so that no line the docs cite above moves.
 */
export interface ModelSkepticAdversarialVerifyConfig {
  /**
   * Off by default (unset or `false`): `"auto"` eligibility abstains on every follow-up turn that dispatched no
   * state-changing tool call, as documented on `eligibility`. `true`: such a turn is judged instead when its
   * reply claims, in English, that the agent changed state ("I have cancelled your reservation") and no
   * state-changing tool call in the conversation backs it, neither in this run nor in the earlier turns of
   * `RunInput.history` (core's `priorHistoryToolCalls`, with the same state-changing rule as this run's
   * calls). A recap of a change an earlier turn made still abstains. Only `"auto"` reads it: `"all"` judges
   * every turn and `"effectful"` abstains on every turn without a state-changing call.
   *
   * ENGLISH ONLY: the claim detector is core's `agentAnswerClaimsStateChange`. A reply in another language is
   * not read as a claim, so that turn abstains as it does with the option off. A verifier input with no
   * `priorHistoryToolCalls` (a runtime that records none) is treated as backed, so that turn abstains too.
   */
  readonly phantomCheck?: boolean;
}
