/**
 * Society chat-turn glue (Phase F core) — the seam the chat controller calls instead of a single-agent turn
 * when society mode is on. Runs `runSociety`, folds the live `SocietyEvent` stream into a `SocietyTree`
 * incrementally (calling `onTree` per event so the UI re-renders the live agent tree), and returns the ONE
 * final answer. Single in, single out; the tree is progress, the `text` is the reply.
 *
 * Governance (Phase I): by default society members run text-only on the injected provider. Callers can opt into a
 * governed `workerExecutor` for member tool use; the chat layer scopes that executor to read-only tools.
 */
import { createSocietyExecutionRecorder, societyNestedRuntimeUsage, type SocietyExecutionRecorder } from "./execution-diagnostics.js";
import { DEFAULT_SOCIETY_WORKER_MAX_WALL_CLOCK_MS, runAgent, type JsonObject, type Sandbox, type ToolApprovalHandler } from "@omega/core";
import { societyShareToolsSandbox } from "./share-tools-sandbox.js";
import { createElasticExecutionBound, type ElasticExecutionBound } from "./elastic-execution-bound.js";
import { runSociety, type SocietyRunOptions, type SocietyTurnMessage } from "./run-society.js";
import type { UsageTotals } from "./usage-counter.js";
import { createSocietyUsageLedger, type SocietyLedgerProvider, type SocietyParticipantUsage, type SocietySpendSession } from "./society-usage-ledger.js";
import { createSocietyTreeFold, type SocietyRecapMesh, type SocietyRecapMeshMessage, type SocietyTreeFold } from "./fold-tree.js";
import type { SocietyEvent, SocietyTree } from "./contract.js";
import { isEmptyRecall, type BrainRecall, type BrainWriteResult, type SocietyBrain } from "./brain.js";
import { classifyVerdict, type VerdictClass } from "./execution-verifier.js";
import { presentSocietyFinalAnswer } from "./final-answer.js";
import { deriveTaskRoster, rosterFromRecallDetailed, formatRoster, rosterMarkerFor, splitRosterFromInsight, roleOfMemberLabel, evolveRosterFromOutcomes, MIN_ROSTER } from "./roster.js";
import {
  societyCandidateReconciliation,
  type SocietyCandidateReconciliationReceipt,
} from "./candidate-reconciliation.js";

export interface SocietyChatTurnInput {
  readonly text: string;
  /** Existing structured task requirements; never infer them from a rendered handoff. */
  readonly successCriteria?: readonly string[];
  readonly provider: SocietyRunOptions["provider"];
  /** Recursion depth (default 2 = full arch). */
  readonly depth?: number;
  /** Optional explicit roster. Used by task-tree society handoffs and operator-specified society roles. */
  readonly roles?: readonly string[];
  /** Optional independent root teams to seed as parallel child societies. */
  readonly parallelTeams?: readonly string[];
  /** Prior conversation turns (oldest→newest, excluding this request): the context a normal turn has, for follow-ups. */
  readonly history?: readonly SocietyTurnMessage[];
  /** Why the last turn's FORGED_TOOL markers were refused (`forgedToolRefusalFeedback`); added to the forge guidance. */ readonly forgeFeedback?: string;
  /** The always-on machine-local SHARED BRAIN (Phase D). When present, the turn RECALLS prior learnings before
   *  solving and CONTRIBUTES a soft-prior insight after — cross-session, multi-society learning. */
  readonly brain?: SocietyBrain;
  /** Session id for contribution provenance. */
  readonly sessionId?: string;
  /** Address (Phase G): a role/solver the user is addressing — routes this turn's society (bias, 1-in/1-out). */
  readonly address?: string;
  /** Interrupt signal. Forwarded into the society engine (`runSocietyTree.signal`), so Esc/Ctrl-C aborts
   *  the whole run — every node and member execution — not just the outer turn. On abort we DON'T settle
   *  or CONTRIBUTE — an abandoned turn must not pollute the shared brain with a soft prior. */
  readonly signal?: AbortSignal;
  readonly getWorkBlockReason?: SocietyRunOptions["getWorkBlockReason"];
  /** Host-side controls for the active in-process tree. */
  readonly control?: SocietyRunOptions["control"];
  /** Canonical replayable event stream, before the UI-facing SocietyEvent projection. */
  readonly onStreamEvent?: SocietyRunOptions["onStreamEvent"];
  /** Core society lifecycle boundaries, threaded straight through to `runSociety` so the ROUTED fan-out
   *  records its lanes in the same place the tool-invoked route does. See `SocietyRunOptions`. */
  readonly beforeNode?: SocietyRunOptions["beforeNode"];
  readonly afterNode?: SocietyRunOptions["afterNode"];
  readonly beforeMemberTask?: SocietyRunOptions["beforeMemberTask"];
  readonly afterMemberTask?: SocietyRunOptions["afterMemberTask"];
  /** Called with the folded tree after EACH event — drives the live UI. */
  readonly onTree?: (tree: SocietyTree) => void;
  /** Mutable live fold for throttled consumers; call `snapshot()` only when an update is forwarded. */
  readonly onTreeModel?: (fold: SocietyTreeFold) => void;
  /** Raw event hook (optional; for logging/telemetry). */
  readonly onEvent?: (event: SocietyEvent) => void;
  /** Phase N-FLEET — execution-grounded node verifier (e.g. `createExecutionVerifier(sandbox)`). Passed through
   *  to the engine's `verifyNode` slot; a runnable artifact that fails execution becomes a struggle signal. */
  readonly verifyNode?: SocietyRunOptions["verifyNode"];
  /** Optional governed member executor. The chat runtime uses this to let fixed-society members call read-only tools. */
  readonly workerExecutor?: SocietyRunOptions["workerExecutor"];
  /** Phase L2 — cap-only budget (max agents/depth). The society self-configures within it. */
  readonly budget?: SocietyRunOptions["budget"];
  /**
   * The turn's total wall clock in milliseconds: roster preparation, every member and the final synthesis.
   * Unset, `OMEGA_SOCIETY_MAX_WALL_CLOCK_MS` (see `resolveSocietyTurnMaxWallClockMs`), else the society
   * default for a run with a worker, 1_800_000 (30 minutes).
   */
  readonly maxWallClockMs?: number;
  /** v2/L2 — roster structural-seed (default ON). Set false to disable the recall/derive + persist of the society
   *  ROSTER — formation falls back to the engine's default staffing and the +1 derive call is skipped (cost opt-out). */
  readonly rosterSeed?: boolean;
  /** v2/L4 — EXPLORE/REFORM-on-recall: when a SOFT (unverified) roster is recalled, returning true RE-DERIVES a fresh
   *  competing roster instead of reusing it, so a better candidate can emerge and the L3 verified-preference can
   *  actually re-select over runs (breaks the recall-first lock-in). A VERIFIED recalled roster is ALWAYS reused
   *  (never explored away). Default: never explore (deterministic). The live controller injects an epsilon policy. */
  readonly exploreRoster?: () => boolean;
  /**
   * The chat session this turn spends in (SOC-S2): checked before the roster call, each member call and the synthesis call;
   * past `--token-budget` or `--cost-budget-usd` no further member starts and no synthesis call is made (the stop
   * reason names the budget; finished work is kept). With `add`, told each call's usage as it lands.
   */
  readonly spend?: SocietySpendSession;
  /**
   * Share tools between the members of each team through the core capability plane (`capabilityPlane`). A member
   * writes a tool on a `FORGED_TOOL:` line, in the format of {@link SOCIETY_FORGE_GUIDANCE} with its tests. When all
   * tests pass in the confined `sandbox`, the tool is published even without `"publish": true`. Peers get it as a callable
   * tool from their next wave, and each call asks `approveTool`. A member that runs through `workerExecutor` gets the
   * tool in `context.adoptedTools`, which the chat's own member runner does not mount: it sees advisory text only.
   * Unset: on when `OMEGA_SOCIETY_SHARE_TOOLS` is `1` (with no `approveTool`, so every call is refused); `false`: off.
   */
  readonly shareTools?: SocietyChatShareTools | false;
}

/** How a fixed-society chat turn shares tools between its members (`SocietyChatTurnInput.shareTools`). */
export interface SocietyChatShareTools {
  /** Decides each call of an adopted tool. Without it every call is refused: an adopted tool always asks. */
  readonly approveTool?: ToolApprovalHandler;
  /** Where tools' tests and calls run, as `node` subprocesses. Default: `societyShareToolsSandbox()`: the code reads only its folder, never a home credential path, and has no network where the host can refuse it. */
  readonly sandbox?: Sandbox;
}

/** The environment variable that turns tool sharing on for fixed-society chat turns (`1` on, `0` or unset off). */
export const OMEGA_SOCIETY_SHARE_TOOLS_ENV = "OMEGA_SOCIETY_SHARE_TOOLS" as const;

/** The key word of the line chat society members write a tool on, which a turn that shares tools reads too. */
export const SOCIETY_FORGE_MARKER = "FORGED_TOOL:" as const;

/**
 * Whether `OMEGA_SOCIETY_SHARE_TOOLS` turns tool sharing on: `1` on; `0`, empty or unset off.
 *
 * @throws RangeError - For any other value, naming the variable.
 */
export function resolveSocietyShareTools(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = env[OMEGA_SOCIETY_SHARE_TOOLS_ENV]?.trim();
  if (raw === undefined || raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new RangeError(`${OMEGA_SOCIETY_SHARE_TOOLS_ENV} must be 1 or 0, got ${JSON.stringify(raw)}`);
}

/** The core `capabilityPlane` of a turn that shares tools: the `FORGED_TOOL:` line, run in the given or the confined sandbox. */
export function societyChatCapabilityPlane(share: SocietyChatShareTools): NonNullable<SocietyRunOptions["capabilityPlane"]> {
  // Never the --forge-tools sandbox: tests and adopted calls share one runner, built from this confined sandbox.
  const sandbox = share.sandbox ?? societyShareToolsSandbox();
  return { enabled: true, marker: SOCIETY_FORGE_MARKER, sandbox };
}

/**
 * Format recalled brain knowledge into a goal preamble — clearly labeled as SOFT PRIORS, not ground truth.
 *
 * v2/L2 CONSUME: a recalled society ROSTER (the semantic role set a prior similar task converged on) is split out of
 * its insight and surfaced as a formation hint — so the structure isn't inert prose. L3 quality ratchet: an
 * EXECUTION-VERIFIED roster is labeled "prefer these", a soft one "reuse if it fits". (The roster ALSO seeds
 * `runSociety({ roles })` deterministically; this preamble line just makes the prior visible to the members too.)
 */
export function formatRecall(recall: BrainRecall): string | undefined {
  if (isEmptyRecall(recall)) {
    return undefined;
  }
  const lines: string[] = [
    "What the shared brain already knows (soft priors from prior sessions — weigh them, verify before relying):",
  ];
  const verifiedRosters: string[] = [];
  const softRosters: string[] = [];
  for (const insight of recall.insights.slice(0, 5)) {
    const { base, roster, verified } = splitRosterFromInsight(insight);
    if (roster === undefined) {
      lines.push(`- ${insight}`);
      continue;
    }
    // Split the roster out of the insight: bucket it (deduped) by whether it was execution-verified, and keep the
    // bullet free of the machine suffix.
    const bucket = verified ? verifiedRosters : softRosters;
    if (roster.length > 0 && !bucket.includes(roster)) { bucket.push(roster); }
    if (base.length > 0) { lines.push(`- ${base}`); }
  }
  for (const sol of recall.verifiedSolutions.slice(0, 3)) {
    lines.push(`- verified solution for a similar goal: ${cutForDisplay(sol.artifact, 300)}`);
  }
  for (const dec of recall.decompositions.slice(0, 2)) {
    lines.push(`- a decomposition that worked before: ${dec.subtasks.join(" · ")}`);
  }
  if (recall.toolNames.length > 0) {
    lines.push(`- forged tools available: ${recall.toolNames.slice(0, 10).join(", ")}`);
  }
  if (verifiedRosters.length > 0) {
    lines.push(
      `Specialist rosters that produced an execution-verified result before (prefer these): ${verifiedRosters.slice(0, 3).join("  |  ")}`
    );
  }
  if (softRosters.length > 0) {
    lines.push(
      `Specialist rosters that handled similar requests before (reuse the roster if it fits): ${softRosters.slice(0, 3).join("  |  ")}`
    );
  }
  return lines.join("\n");
}

/** Distill a turn into a reusable soft-prior insight (never a certified fact). */
function distillInsight(goal: string, answer: string): string {
  const a = answer.trim();
  return `For a request like "${cutForDisplay(goal, 120)}", a prior society produced: ${cutForDisplay(a, 400)}`;
}

/** An answer worth remembering (skip empties/short error markers so the brain isn't polluted with noise). */
function worthContributing(answer: string): boolean {
  const a = answer.trim();
  return a.length >= 16 && !a.toLowerCase().startsWith("error") && !a.startsWith("executor-error");
}

/**
 * The society engine builds its final by CONCATENATING every member/sub-society artifact with "\n---\n"
 * (society-tree mergedArtifact). For a CHAT reply that yields multiple stitched (often duplicate) answers — bad
 * UX. When there are 2+ parts, do ONE provider call to synthesize them into a single coherent, non-redundant
 * answer. Best-effort: on any failure, fall back to the raw concatenation (never break the turn).
 */
async function synthesizeAnswer(
  provider: SocietyRunOptions["provider"],
  question: string,
  concatenated: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const out = await runAgent(
      {
        id: "society-synthesizer",
        name: "Synthesizer",
        instructions:
          "You merge a team's partial answers into ONE clear, coherent, non-redundant final answer to the user's " +
          "question. Remove duplication and contradictions; keep the best, most complete content. Output ONLY the " +
          "final answer — no preamble, no mention of 'partial answers' or the team.",
        model: provider.id,
        tools: [],
      },
      `User's question:\n${question}\n\nThe team produced these partial answers (separated by '---'). Merge them into ONE final answer:\n${concatenated}`,
      {
        providers: [provider],
        ...(signal !== undefined ? { run: { signal } } : {}),
      },
    );
    const text = typeof out.content === "string" ? out.content : "";
    return text.trim().length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

export interface SocietyChatTurnResult {
  readonly execution?: JsonObject;
  readonly text: string;
  readonly tree: SocietyTree;
  /** Total token usage of every model call this turn made (SOC-S2): roster and task planning, every member (the
   *  text-only provider path and the `workerExecutor` runs), every peer reply and the synthesis. */
  readonly usage: UsageTotals;
  /** The same usage per participant and kind (`planner`, a member id, `synthesizer`), for the recap. */
  readonly members?: readonly SocietyParticipantUsage[];
  /** Member-to-member mesh messages (the recap surfaces the delivered ones). Absent when no bus ran. */
  readonly mesh?: SocietyRecapMesh;
  /**
   * False when the engine settled but produced NO deliverable — every member failed (the text is the
   * honest "nothing usable came back" close) or the assembly read as working notes. The caller must
   * not settle the turn on that non-answer; it falls back to the direct lane instead. Absent/true =
   * the text is a real (possibly partial) deliverable.
   */
  readonly deliverable?: boolean;
  /** The session budget that stopped this society (`session token budget`, `session cost budget`), never another stop. */
  readonly spendStop?: string;
  /** Runtime-owned record of concrete terminal values present before and after team synthesis. */
  readonly candidateReconciliation?: SocietyCandidateReconciliationReceipt;
  /**
   * True when the runtime ran its own lanes for want of a plan: a fixed team (the root or a sub-team) ran fallback
   * lanes because its planner returned no usable plan, and the text ends with `SOCIETY_PLAN_SUBSTITUTED_NOTE`; or the
   * elastic answer comes from a round that ran the whole-task unit because its decomposer returned no units, and the
   * text ends with `SOCIETY_ELASTIC_WHOLE_TASK_NOTE`. It is still a deliverable unless the run stopped early.
   */
  readonly planSubstituted?: true;
  /**
   * What became of this turn's answer at the shared brain, when a brain was given and the turn was neither
   * interrupted nor stopped early: the brain's own write result, or `written: false` with the reason. A substituted
   * plan (`planSubstituted`) is never offered (`SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP`): no insight, roster or solution.
   */
  readonly brainContribution?: BrainWriteResult;
}

/**
 * Why a society turn whose plan was substituted (a fixed team's `planSubstituted`, or an elastic round that ran the
 * runtime's whole-task unit) writes nothing to the shared brain: its lanes were not a plan, so it is not a lesson.
 */
export const SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP =
  "plan substituted: a team of this society ran the runtime's own fallback lanes instead of a plan, so nothing " +
  "from this turn is saved to the brain";

/**
 * Defensively pull the delivered member→member messages out of the engine's mesh result (whose `log` is an
 * opaque JsonObject) into the typed recap shape. Returns undefined when the run carried no mesh traffic.
 */
function extractRecapMesh(mesh: unknown): SocietyRecapMesh | undefined {
  const log = (mesh as { log?: unknown } | undefined)?.log;
  const raw = (log as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const messages: SocietyRecapMeshMessage[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const m = entry as Record<string, unknown>;
    if (typeof m.from !== "string" || typeof m.to !== "string" || typeof m.content !== "string") continue;
    messages.push({
      from: m.from,
      to: m.to,
      content: m.content,
      ...(typeof m.blocked === "boolean" ? { blocked: m.blocked } : {}),
      ...(typeof m.crossNode === "boolean" ? { crossNode: m.crossNode } : {}),
    });
  }
  return messages.length > 0 ? { log: { messages } } : undefined;
}

/**
 * FORGE-G1 — the standing forge instruction injected into every chat society goal. Members emit a reusable helper
 * as RUNNABLE code WITH ITS TESTS in the one format `parseForgedTools` reads; the tests run in the forge sandbox, with no
 * network, and must pass before the tool is saved (rulings 108, 116). Concise + opt-in so it doesn't bloat trivial turns.
 */
export const SOCIETY_FORGE_GUIDANCE =
  'If — and only if — you build a small, GENERAL, reusable helper that future turns could reuse, ALSO emit it, with its tests, on its ' +
  'own line, exactly as:\nFORGED_TOOL: {"name":"snake_case_name","description":"what it does","code":"function run(input){ /* sync or async */ return /* JSON-serializable */; }","tests":[{"name":"what it checks","input":{"text":"a b"},"expected":2}]}\n' +
  'The "code" MUST be self-contained, runnable JavaScript defining function run(input) — NOT a JSON schema, type, or ' +
  'signature. "tests" MUST hold 1 to 8 tests: each calls run(input) in a sandbox with no network before the tool is saved and must return exactly "expected", so a tool with no test, or one that fails, is refused. Do not read secrets/env or shell out. Skip this entirely for one-off work.';

/**
 * Standing search-query formulation rule for every society/elastic member prompt. A member that passes its
 * FULL sub-task sentence as the search query gets 0 results even solo — the constraint is query shape, not
 * rate limiting. ONE exported constant so the tool-capable member runner and the elastic member prompt path
 * can never drift apart. Phrased conditionally so it stays inert for text-only members.
 */
export const MEMBER_SEARCH_QUERY_GUIDANCE =
  "When you call a search tool: the query MUST be 2-6 keywords (key entities plus distinguishing qualifiers), " +
  "NEVER a full sentence or a question — sentence-shaped queries match nothing. " +
  "If a search returns 0 results, retry ONCE with fewer, broader keywords before concluding the information is unavailable. " +
  "Before repeating one parameterized API or page template across a collection, run one representative request and validate that its response is successful and has the expected record/schema. " +
  "When an evidence-fetch tool accepts structured query parameters, pass the base URL plus that parameter object instead of manually concatenating or pre-encoding a query string. " +
  "When a bounded batch-fetch tool is available for a finite known collection, validate one representative response and then acquire the ordered collection in one batch call; aggregate its saved artifacts locally instead of issuing one model/tool round trip per item. " +
  "If that response contains a structured error, stop the template and correct its parameters before any fan-out; do not repeat the same malformed request for other items. " +
  "When the source API supports retrieving multiple requested entities in one response without losing their identities, batch them instead of spending one shared tool call per entity.";

/**
 * The note a fixed-society turn appends to its answer when a team of the society (the root or a sub-team) ran
 * the runtime's own fallback lanes because its planner returned no usable plan (`planSubstituted`).
 */
export const SOCIETY_PLAN_SUBSTITUTED_NOTE =
  "_Note: no usable plan came back for at least one team of this society, so that team ran the runtime's own " +
  "fallback lanes, built from the request, instead of a plan._";

/** The environment variable that sets the fixed-society turn's total wall clock, in milliseconds. */
export const OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV = "OMEGA_SOCIETY_MAX_WALL_CLOCK_MS" as const;

/**
 * The fixed-society turn's total from `OMEGA_SOCIETY_MAX_WALL_CLOCK_MS`: a whole number of milliseconds from
 * 1 to 2147483647. Unset or empty gives `undefined` (the turn then uses the society default, 30 minutes).
 *
 * @throws RangeError - For any other value, naming the variable; the value is never clamped.
 */
export function resolveSocietyTurnMaxWallClockMs(
  env: Readonly<Record<string, string | undefined>> = process.env
): number | undefined {
  const raw = env[OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV]?.trim();
  if (raw === undefined || raw === "") return undefined;
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError(
      `${OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV} must be a whole number of milliseconds between 1 and 2147483647, got ${JSON.stringify(raw)}`
    );
  }
  return value;
}

export async function runSocietyChatTurn(input: SocietyChatTurnInput): Promise<SocietyChatTurnResult> { return withSocietyModelRetry(() => runRetriedSocietyChatTurn(input)); } async function runRetriedSocietyChatTurn(input: SocietyChatTurnInput): Promise<SocietyChatTurnResult> {
  // One total for roster preparation, recursive member work and final synthesis: the caller's setting, else
  // the user's OMEGA_SOCIETY_MAX_WALL_CLOCK_MS, else the society default for a run with a worker (a 60 s
  // total could never give one member its own limit).
  const maxWallClockMs = input.maxWallClockMs ?? resolveSocietyTurnMaxWallClockMs() ?? DEFAULT_SOCIETY_WORKER_MAX_WALL_CLOCK_MS;
  const shareTools = input.shareTools === false ? undefined : input.shareTools ?? (resolveSocietyShareTools() ? {} : undefined);
  const bound = createElasticExecutionBound(input.signal, maxWallClockMs, "fixed society");
  // One ledger for every call of the turn: the provider path, the member runner and the session budget.
  const ledger = createSocietyUsageLedger(input.spend !== undefined ? { session: input.spend } : {});
  const provider = ledger.provider(input.provider);
  const diagnostics = createSocietyExecutionRecorder(), planLog = createSocietyPlanLog();
  // The tree as of the last event before the deadline: the partial result names the members that finished in time.
  const retainedFold = createSocietyTreeFold();
  try {
    return await runBoundedSocietyChatTurn({ ...input, signal: bound.signal, shareTools: shareTools ?? false,
      ...(input.workerExecutor !== undefined ? { workerExecutor: ledger.fixedMemberRunner(input.workerExecutor) } : {}),
      getWorkBlockReason: () => input.getWorkBlockReason?.() ?? ledger.blockReason(),
      onEvent: (event) => {
        if (bound.reason() !== undefined) return;
        retainedFold.apply(event);
        input.onEvent?.(event);
      },
      ...(input.onTree !== undefined ? {
        onTree: (tree: SocietyTree) => { if (bound.reason() === undefined) input.onTree?.(tree); },
      } : {}),
      ...(input.onTreeModel !== undefined ? {
        onTreeModel: (fold: SocietyTreeFold) => { if (bound.reason() === undefined) input.onTreeModel?.(fold); },
      } : {}),
    }, bound, provider, diagnostics, planLog);
  } catch (error) {
    if (bound.reason() !== "deadline") {
      input.signal?.throwIfAborted();
      throw error;
    }
    await planLog.settled(PLAN_LOG_SETTLE_MS); const unfinished = planLog.unfinished(), retainedTree = retainedFold.snapshot(), finishedWork = planLog.finished();
    const text = withUnfinishedNote((finishedWork.some((work) => work.team !== undefined) ? withSocietyTeamsPartialResult(finishedWork) : withSocietyPartialResult)(withSocietyMemberCopiesStatus(`I stopped before completing the answer: the fixed society reached its total wall-clock limit (maxWallClockMs:${maxWallClockMs}).`, (error as { readonly memberCopies?: SocietyMemberCopiesOutcome } | undefined)?.memberCopies), retainedTree, ledger.memberOutputs()), unfinished); // the finished members' work is the partial result
    const rescueFold = createSocietyTreeFold(retainedTree);
    for (const node of retainedTree.nodes.values()) {
      for (const agent of node.agents) {
        if (agent.status === "running") rescueFold.apply(
          { kind: "agent.end", nodeId: node.id, agentId: agent.id, ok: false, summary: `maxWallClockMs:${maxWallClockMs}`, at: Date.now() });
      }
    }
    rescueFold.apply({ kind: "final", text });
    const tree = rescueFold.snapshot();
    input.onEvent?.({ kind: "final", text });
    input.onTree?.(tree);
    return { text, tree, usage: provider.totals(), members: ledger.participants(), deliverable: false, ...(unfinished.length > 0 ? { unfinished } : {}),
      execution: diagnostics.snapshot("deadline", provider.totals(), societyNestedRuntimeUsage(input.workerExecutor !== undefined, ledger.memberRunnerReported())),
      candidateReconciliation: societyCandidateReconciliation({ workers: [], synthesized: text }) };
  } finally { diagnostics.close(); bound.dispose(); }
}

async function runBoundedSocietyChatTurn(input: SocietyChatTurnInput, bound: ElasticExecutionBound,
  provider: SocietyLedgerProvider, diagnostics: SocietyExecutionRecorder, planLog: SocietyPlanLog): Promise<SocietyChatTurnResult> {
  const fold = createSocietyTreeFold();
  bound.check();

  // D3 — RECALL before solving: seed the goal with what other sessions/societies already learned (soft priors).
  let priorKnowledge: string | undefined;
  let recall: BrainRecall | undefined;
  if (input.brain !== undefined) {
    recall = await bound.run(() => input.brain!.recall({ text: input.text }));
    priorKnowledge = formatRecall(recall);
  }

  // v2/L2 STRUCTURAL SEED — choose the society's starting ROSTER (the actual `roles` formation staffs), preferring:
  //  1. a roster a prior similar task converged on (RECALL → "same kind of task → same proven shape"), else
  //  2. a task-specific roster DERIVED by one cheap model call ("a new kind of task self-derives its own shape").
  // This is the deterministic seed (not just a text hint): `roles` flows to `runSociety` → `roleDefs` → the engine
  // staffs THOSE specialists. The cap still bounds the live count. We remember which path won so we only re-derive
  // (and re-persist) when there was nothing to reuse — recalled rosters converge without spending another call.
  // The recall is similarity-gated (pass `input.text`) so a loosely-related prior doesn't seed the wrong specialists.
  // `rosterSeed:false` opts out entirely → engine default staffing + no derive call (cost opt-out); so does a session past its budget.
  //
  // L4 EXPLORE/REFORM (breaks the recall-first lock-in): a VERIFIED recalled roster is always EXPLOITED (it's proven);
  // a SOFT one is exploited UNLESS the explore policy fires, in which case we re-derive a fresh COMPETING roster so a
  // better candidate can emerge and the L3 verified-preference can re-select over runs. Default policy never explores.
  const explicitRoster = input.roles !== undefined && input.roles.length > 0 ? [...input.roles] : undefined;
  const rosterSeedEnabled = explicitRoster === undefined && input.rosterSeed !== false;
  const recalled = rosterSeedEnabled && recall !== undefined
    ? rosterFromRecallDetailed(recall, input.text)
    : { roster: [] as string[], verified: false };
  const explore = input.exploreRoster ?? (() => false);
  const reuseRecalled = recalled.roster.length >= MIN_ROSTER && (recalled.verified || !explore());
  const seedRoster = explicitRoster ?? (!rosterSeedEnabled
    ? []
    : reuseRecalled
      ? recalled.roster
      : (input.signal?.aborted === true || provider.ledger.blockReason() !== undefined ? [] : await bound.run((signal) => deriveTaskRoster(provider, input.text, signal))));

  bound.check();
  const run = await runSociety(
    {
      text: input.text,
      ...(input.successCriteria !== undefined ? { successCriteria: input.successCriteria } : {}),
      ...(input.history !== undefined ? { history: input.history } : {}),
      ...(priorKnowledge !== undefined ? { priorKnowledge } : {}),
      ...(input.address !== undefined ? { address: input.address } : {}),
      forgeGuidance: societyForgeGuidance(input.forgeFeedback),
    },
    {
      provider,
      executionRecorder: diagnostics, planLog,
      maxWallClockMs: Math.max(0, bound.deadlineAt - Date.now()),
      ...(seedRoster.length > 0 ? { roles: seedRoster } : {}),
      ...(input.parallelTeams !== undefined ? { parallelTeams: input.parallelTeams } : {}),
      ...(input.depth !== undefined ? { depth: input.depth } : {}),
      ...(input.verifyNode !== undefined ? { verifyNode: input.verifyNode } : {}),
      ...(input.workerExecutor !== undefined ? { workerExecutor: input.workerExecutor } : {}),
      ...(input.budget !== undefined ? { budget: input.budget } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.getWorkBlockReason !== undefined ? { getWorkBlockReason: input.getWorkBlockReason } : {}),
      ...(input.control !== undefined ? { control: input.control } : {}),
      ...(input.onStreamEvent !== undefined ? { onStreamEvent: input.onStreamEvent } : {}),
      ...(input.beforeNode !== undefined ? { beforeNode: input.beforeNode } : {}),
      ...(input.afterNode !== undefined ? { afterNode: input.afterNode } : {}),
      ...(input.beforeMemberTask !== undefined ? { beforeMemberTask: input.beforeMemberTask } : {}),
      ...(input.afterMemberTask !== undefined ? { afterMemberTask: input.afterMemberTask } : {}), ...societyTurnMemberCopiesOptions(input), ...(input.perSubtaskMs !== undefined ? { perSubtaskMs: input.perSubtaskMs } : {}),
      ...(input.shareTools !== undefined && input.shareTools !== false ? {
        capabilityPlane: societyChatCapabilityPlane(input.shareTools),
        ...(input.shareTools.approveTool !== undefined ? { memberApproval: { approveTool: input.shareTools.approveTool } } : {}),
      } : {}),
    },
    (event) => {
      fold.apply(event);
      input.onEvent?.(event);
      input.onTreeModel?.(fold);
      if (input.onTree !== undefined) input.onTree(fold.snapshot());
    }
  );
  // SOC-S2: members of one wave can pass the session budget while they run, so it is checked again before the
  // synthesis call (past it the run stopped early at the budget); a run the budget stopped tells the session.
  const partCount = run.text.split("\n---\n").map((p) => p.trim()).filter((p) => p.length > 0).length;
  const budgetStop = run.stoppedEarly === undefined && partCount >= 2 && input.signal?.aborted !== true ? provider.ledger.blockReason() : undefined;
  const result = budgetStop === undefined ? run : { ...run, stoppedEarly: budgetStop };
  const spendStop = result.stoppedEarly !== undefined ? provider.ledger.stopReason() : undefined;
  if (spendStop !== undefined) input.spend?.stopped?.(spendStop);
  let finalText = result.text; // SYNTHESIZE one answer: the engine joins parts with "\n---\n"; chat wants one coherent reply.
  if (partCount >= 2 && result.stoppedEarly === undefined && input.signal?.aborted !== true) {
    const synthesized = await bound.run((signal) => synthesizeAnswer(provider, input.text, result.text, signal));
    if (synthesized !== undefined) {
      finalText = synthesized;
    }
  }
  // Display-layer fail-closed: never present the synthesizer's (or engine's) working notes as the answer.
  finalText = withSocietyMemberCopiesStatus(presentSocietyFinalAnswer(finalText), result.memberCopies);
  // DEFECT B — never spin silently, never return nothing. An early stop (budget, stall rounds, degraded
  // memory) is stated in the reply and the partial work is still handed back.
  if (result.stoppedEarly !== undefined) {
    finalText = finalText.trim().length > 0
      ? `${finalText}\n\n_Partial result: the team stopped early (${result.stoppedEarly})._`
      : `I stopped before producing an answer: the team stopped early (${result.stoppedEarly}), and no member returned anything usable. Ask me again, or narrow the task.`; finalText = withUnfinishedNote(finalText, result.unfinished ?? []);
  }
  // Keep the tree's `final` consistent with the answer we actually return (callers settle on `text`).
  const finalTree: SocietyTree = finalText === result.text ? result.tree : { ...result.tree, final: finalText };

  // D4 + N-FLEET memory — CONTRIBUTE after the turn, GATED on execution-verify (now that the society has a real
  // verifier, the brain stops being opinion-only): re-run the verifier on the FINAL answer and classify it.
  //  • `failed`        → the answer's code actually ran and FAILED → do NOT contribute (never pollute the brain with
  //                      a broken result). This is the self-improving-memory ratchet: only non-broken results enter.
  //  • `passed`        → its code ran cleanly → contribute as `executionVerified:true` (a TRUSTED prior; recall
  //                      surfaces these as "verified solutions").
  //  • `unverifiable`  → nothing runnable to check → contribute as a soft prior (`executionVerified:false`, as before).
  // Fail-closed + best-effort; skip entirely if interrupted (an abandoned turn must not write a prior).
  //  • a SUBSTITUTED plan (`planSubstituted`) is never offered: its lanes were the runtime's fallback lanes, not a
  //    plan for this request, so the turn teaches nothing (no insight, no roster, no verified solution). The skip
  //    and its reason are on the result (`brainContribution`), for every brain implementation alike.
  let brainContribution: BrainWriteResult | undefined;
  const reachesBrain = input.brain !== undefined && result.stoppedEarly === undefined && input.signal?.aborted !== true;
  if (reachesBrain && result.planSubstituted === true) {
    brainContribution = { written: false, reason: SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP };
  } else if (reachesBrain && !worthContributing(finalText)) {
    brainContribution = { written: false, reason: "the answer is too short or an error, so it is not saved" };
  } else if (reachesBrain) {
    let verdictClass: VerdictClass = "unverifiable";
    if (input.verifyNode !== undefined) {
      try {
        verdictClass = classifyVerdict(await bound.run(() => input.verifyNode!({ goal: input.text, artifact: finalText, nodeId: "final", depthRemaining: 0 })));
      } catch {
        verdictClass = "unverifiable"; // a probe error must not block (or falsely "verify") a contribution
      }
    }
    if (verdictClass !== "failed") {
      // v2/L2 — persist the formed semantic ROSTER alongside the learning, so a future similar task recalls "this kind
      // of task was staffed by this set of specialists" and SEEDS it (the loop closes). We persist the roster the
      // society was FORMED with (pre-cull) — NOT the post-cull survivors — so repeated runs don't ratchet the roster
      // down toward a degenerate minimum.
      // L3 quality ratchet: tag the persisted roster with the EXECUTION verdict — a `passed` turn writes the
      // VERIFIED marker, which recall prefers over a soft (unverified) roster. So the loop evolves toward the roster
      // that produced a verified result, not merely the first one a model proposed. (Both markers live in the
      // `insight` — the only channel that survives the fail-closed gate for an unverified chat turn.)
      // L3 per-MEMBER evolution: before persisting, prune roles whose staffed members WHOLLY failed this run (mapping
      // each member's label back to its role via the engine's candidate-id convention), so the persisted roster sheds
      // specialists that didn't contribute and converges toward the team that works. Fail-safe (see evolveRoster…).
      const succeededRoles = new Set<string>();
      const failedRoles = new Set<string>();
      for (const node of finalTree.nodes.values()) {
        for (const member of node.agents) {
          const role = roleOfMemberLabel(member.label);
          if (role === undefined) continue;
          if (member.status === "ok") succeededRoles.add(role);
          else if (member.status === "failed") failedRoles.add(role);
        }
      }
      for (const r of succeededRoles) failedRoles.delete(r); // a role that succeeded anywhere is not "failed"
      const evolvedRoster = evolveRosterFromOutcomes(seedRoster, succeededRoles, failedRoles);
      const rosterStr = evolvedRoster.length >= MIN_ROSTER ? formatRoster(evolvedRoster) : undefined;
      const baseInsight = distillInsight(input.text, finalText);
      const written = await bound.run(() => input.brain!
        .contribute({
          goal: input.text,
          artifact: finalText,
          executionVerified: verdictClass === "passed",
          insight: rosterStr !== undefined ? `${baseInsight}${rosterMarkerFor(verdictClass === "passed")}${rosterStr}` : baseInsight,
          provenance: { source: "society-chat", ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}) },
        })
        .catch(() => undefined));
      brainContribution = written ?? { written: false, reason: "the brain write failed, so nothing was saved" };
    } else {
      brainContribution = { written: false, reason: "the execution check failed the answer, so it is not saved" };
    }
  }

  // The note on a substituted turn's answer. Such a turn wrote nothing to the brain (above): the lanes that ran
  // were the runtime's own, not a plan for this request.
  if (result.planSubstituted === true) {
    finalText = `${finalText}\n\n${SOCIETY_PLAN_SUBSTITUTED_NOTE}${result.chainWithoutReason === true ? `\n\n${SOCIETY_CHAIN_WITHOUT_REASON_NOTE}` : ""}`;
  }
  const settledTree: SocietyTree = finalText === finalTree.final ? finalTree : { ...finalTree, final: finalText };

  bound.check();
  const recapMesh = extractRecapMesh(result.mesh);
  const workerCandidates = result.text
    .split("\n---\n")
    .map((output) => output.trim())
    .filter((output) => output.length > 0)
    .map((output, index) => ({ unitId: `fixed-part-${index + 1}`, output }));
  const candidateReconciliation = societyCandidateReconciliation({
    workers: workerCandidates,
    synthesized: finalText,
  });
  return {
    text: finalText,
    tree: settledTree,
    usage: provider.totals(),
    members: provider.ledger.participants(),
    execution: diagnostics.snapshot(result.stoppedEarly !== undefined ? "failed" : "returned", provider.totals(), societyNestedRuntimeUsage(input.workerExecutor !== undefined, provider.ledger.memberRunnerReported())),
    ...(recapMesh !== undefined ? { mesh: recapMesh } : {}),
    ...(result.stoppedEarly !== undefined ? { deliverable: false, ...(result.unfinished !== undefined ? { unfinished: result.unfinished } : {}) } : {}), ...(spendStop !== undefined ? { spendStop } : {}),
    ...(result.planSubstituted === true ? { planSubstituted: true as const } : {}),
    ...(brainContribution !== undefined ? { brainContribution } : {}), ...(result.memberCopies !== undefined ? { memberCopies: result.memberCopies } : {}),
    candidateReconciliation,
  };
}

/** The forge guidance a society turn's members read: SOCIETY_FORGE_GUIDANCE, then the last refusals' feedback, if any. */
export function societyForgeGuidance(feedback: string | undefined): string {
  return feedback === undefined || feedback.trim().length === 0 ? SOCIETY_FORGE_GUIDANCE : `${SOCIETY_FORGE_GUIDANCE}\n${feedback}`;
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "../display-cut.js";

/**
 * The second note a fixed-society turn adds after `SOCIETY_PLAN_SUBSTITUTED_NOTE` when the plan that came back was a chain
 * without its reason (`SocietyResult.chainWithoutReason`): members work at the same time, so a chain is used only
 * with the planner's reason why its steps cannot run side by side (core's `requireChainReason`, on by default).
 */
export const SOCIETY_CHAIN_WITHOUT_REASON_NOTE =
  "_Note: the plan that came back was a chain (each step waiting on the one before it) without the planner's reason " +
  "why its steps could not run side by side, so it was not used._";

/** The opt-in member-copies fields, merged into the `SocietyChatTurnInput` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyChatTurnInput {
  /** Opt-in, OFF by default: members work in their own copies (`SocietyRunOptions.memberCopies`). Forwarded only when true. */
  readonly memberCopies?: boolean;
  /** Members working at once across the whole run, every team and nested society included (2 to 32 with `memberCopies`). */
  readonly maxConcurrentSubtasks?: number;
  /** With `memberCopies`: the integrating step's mode. Default `"rewrite"`. */
  readonly integratorMode?: SocietyMemberCopiesIntegratorMode;
  /** With `memberCopies`: the user's tree. */
  readonly workspaceRoot?: string;
  /** With `memberCopies`: the one approval card before anything reaches the user's tree. */
  readonly confirmMemberCopies?: (request: ChatConfirmRequest) => Promise<boolean>;
}

/** `memberCopies`, merged into the `SocietyChatTurnResult` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyChatTurnResult {
  /** With `memberCopies`: what reached the user's tree, the conflicts and what was kept; its status line ends `text`. */
  readonly memberCopies?: SocietyMemberCopiesOutcome;
}

/** The width a turn forwards to `runSociety` on every route, and the member-copies options only when `memberCopies` is true. */
function societyTurnMemberCopiesOptions(input: SocietyChatTurnInput): Partial<SocietyRunOptions> {
  const width = { ...(input.maxConcurrentSubtasks !== undefined ? { maxConcurrentSubtasks: input.maxConcurrentSubtasks } : {}), ...(input.maxParallelTeams !== undefined ? { maxParallelTeams: input.maxParallelTeams } : {}) };
  if (input.memberCopies !== true) return width;
  return {
    memberCopies: true,
    ...width,
    ...(input.integratorMode !== undefined ? { integratorMode: input.integratorMode } : {}),
    ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
    ...(input.confirmMemberCopies !== undefined ? { confirmMemberCopies: input.confirmMemberCopies } : {}),
    ...(input.memberCopiesDirectory !== undefined ? { memberCopiesDirectory: input.memberCopiesDirectory } : {}),
    ...(input.memberCopiesLimits !== undefined ? { memberCopiesLimits: input.memberCopiesLimits } : {}),
  };
}

// Imports for the opt-in member copies, at the end so the cited lines above do not move.
import type { ChatConfirmRequest } from "../chat/types.js";
import { withSocietyMemberCopiesStatus, type SocietyMemberCopiesIntegratorMode, type SocietyMemberCopiesLimits, type SocietyMemberCopiesOutcome } from "./member-copies.js";

/**
 * A time-limit stop's text with the partial result appended: each member that finished before the limit, by
 * role and id, with its latest answer (else its completion summary). Says so when no member finished.
 */
export function withSocietyPartialResult(stopText: string, tree: SocietyTree, outputs: ReadonlyMap<string, string>): string {
  const agents = [...tree.nodes.values()].flatMap((node) => node.agents);
  const finished = agents.filter((agent) => agent.status === "ok");
  if (agents.length === 0) return stopText;
  if (finished.length === 0) return `${stopText}\n\nPartial result: no member finished before the limit.`;
  const parts = finished.map((agent) => {
    const work = outputs.get(agent.id) ?? agent.activity ?? "(no output recorded)";
    return `### ${agent.label} (${agent.id})\n\n${work.trim()}`;
  });
  return `${stopText}\n\nPartial result: the work ${finished.length} of ${agents.length} members finished before the limit.\n\n${parts.join("\n\n")}`;
}

/** Seeded teams, merged into the `SocietyChatTurnInput` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyChatTurnInput {
  /** The most `parallelTeams` the turn seeds, as `SocietyRunOptions.maxParallelTeams`: any whole number (default: every named team). */
  readonly maxParallelTeams?: number;
}

/** The elastic plan, merged into the `SocietyChatTurnResult` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyChatTurnResult {
  /**
   * With `splitByParts` (elastic): the members the latest plan started, the most it was allowed, and the planner's
   * one-line reason for that width when it gave one.
   */
  readonly elasticPlan?: { readonly members: number; readonly maxMembers: number; readonly parts?: readonly string[]; readonly why?: string };
}

/** The member time limit, merged into the `SocietyChatTurnInput` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyChatTurnInput {
  /** How long one member may work, in milliseconds (`runSociety`'s `perSubtaskMs`). Default 60 s, chat's own. */
  readonly perSubtaskMs?: number;
}

/** Where the copies go and how large a workspace they take, merged into the `SocietyChatTurnInput` declared above. */
export interface SocietyChatTurnInput {
  /** With `memberCopies`: the folder the run's copies are made under. Default `.omega/society-copies` in the workspace. */
  readonly memberCopiesDirectory?: string;
  /** With `memberCopies`: the most files and bytes a workspace may hold to be copied (core's defaults otherwise). */
  readonly memberCopiesLimits?: SocietyMemberCopiesLimits;
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withSocietyModelRetry } from "./society-model-retry.js";
/** How long a turn stopped at its time limit waits for its societies to report what they had finished. */
const PLAN_LOG_SETTLE_MS = 500;
/** `text` with the undone parts named under it, when there are any. */
function withUnfinishedNote(text: string, unfinished: readonly SocietyUnfinishedPart[]): string {
  const note = societyUnfinishedNote(unfinished);
  return note === undefined ? text : `${text}\n\n${note}`;
}
/** As `withSocietyPartialResult`, for a run with named teams: each team's finished work under the team's own name. */
function withSocietyTeamsPartialResult(work: readonly SocietyFinishedWork[]): typeof withSocietyPartialResult {
  return (stopText) => `${stopText}\n\nPartial result: what the teams finished before the limit.\n\n${
    work.map(({ team, text }) => `### ${team ?? "The whole request"}\n\n${text}`).join("\n\n")}`;
}
/** The undone parts, merged into the `SocietyChatTurnResult` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyChatTurnResult {
  /** On a turn that stopped before it was done: the parts of the request nobody finished, by name, each with its reason. */
  readonly unfinished?: readonly SocietyUnfinishedPart[];
}
// Imported last (imports are hoisted) so the lines above do not move.
import { createSocietyPlanLog, societyUnfinishedNote, type SocietyFinishedWork, type SocietyPlanLog, type SocietyUnfinishedPart } from "./unfinished-parts.js";
