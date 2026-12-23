/**
 * ELASTIC society chat-turn glue (Phase ELASTIC / EL1) — a sibling to `runSocietyChatTurn` that routes a chat
 * turn through the core `runElasticSociety` fork–join instead of the fixed-roster tree. The difference that
 * matters: membership is DECIDED BY THE WORK. The turn first decomposes the request into INDEPENDENT units;
 * the COUNT of units is the elastic signal (how many members to fan out), bounded by a conservative concurrency
 * cap. Each member solves its unit in parallel (text-only, like Phase-I members), then the outputs are JOINed
 * into one coherent answer. Single in, single out; the live tree is progress, the `text` is the reply.
 *
 * Honest scope (the chat has NO answer key — owner constraint: no benchmark oracle in chat): the `verify` port
 * only confirms a NON-EMPTY integrated deliverable. The value here is the elastic fan-out (a request with N
 * genuinely independent parts gets N parallel members; a simple request stays a single member), NOT a
 * verifier-driven retry loop. Whether elastic membership produces a BETTER answer than the fixed roster is an
 * empirical question that needs a real run — this glue does not claim it.
 *
 * Concurrency is capped LOW by default (the advisor's warning: elastic multiplies the per-member call rate, so
 * if the base member path is rate-limited, more parallelism makes it strictly worse). The cap is the lever that
 * bounds that amplification.
 */
import {
  resolveSocietyFanOutConcurrency,
  runAgent,
  runElasticSociety,
  type MemberResult,
  type ParallelUnit,
  type ToolResult,
  type RuntimeToolCallBudget,
  type ModelProvider,
} from "@omega/core";
import { createSocietyUsageLedger, SocietySpendBudgetError, type SocietyLedgerProvider, type SocietySpendSession } from "./society-usage-ledger.js";
import { createSocietyTreeFold, type SocietyTreeFold } from "./fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyEvent, type SocietyTree } from "./contract.js";
import { formatRecall, MEMBER_SEARCH_QUERY_GUIDANCE, SOCIETY_FORGE_GUIDANCE, SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP, type SocietyChatTurnInput, type SocietyChatTurnResult } from "./society-turn.js";
import { classifyVerdict, type VerdictClass } from "./execution-verifier.js";
import { looksLikeReasoningScratchpad, societyWorkingNotesFinalAnswer } from "./final-answer.js";
import { societyCandidateReconciliation } from "./candidate-reconciliation.js";
import { createElasticExecutionBound, elasticToolCallAllowanceAvailable, type ElasticExecutionBound } from "./elastic-execution-bound.js";

export interface ElasticChatTurnInput {
  readonly text: string;
  readonly provider: SocietyChatTurnInput["provider"];
  /** Prior conversation turns (oldest→newest, excluding this request) — same context a normal turn gets. */
  readonly history?: SocietyChatTurnInput["history"];
  /** Why the last turn's FORGED_TOOL markers were refused; every member reads it with the shared context. */ readonly forgeFeedback?: string;
  /** Same shared brain used by the fixed society path: recall before fork, contribute after join. */
  readonly brain?: SocietyChatTurnInput["brain"];
  /** Session id for contribution provenance. */
  readonly sessionId?: SocietyChatTurnInput["sessionId"];
  readonly signal?: AbortSignal;
  /** Called with the folded tree after EACH event — drives the live UI (reuses the society tree renderer). */
  readonly onTree?: (tree: SocietyTree) => void;
  /** Mutable live fold for throttled consumers; call `snapshot()` only when an update is forwarded. */
  readonly onTreeModel?: (fold: SocietyTreeFold) => void;
  readonly onEvent?: (event: SocietyEvent) => void;
  /** Most members (default 8, the elastic engine's own); `Infinity` sets no limit. Units past it are shared out among these members, never dropped. */
  readonly maxMembers?: number;
  /**
   * Minimum number of genuinely independent lanes once a caller has already earned the elastic
   * route. The default remains 1, so direct users of this primitive keep the existing
   * decomposition-driven shape. The live society route supplies 2: when a single-answer request
   * cannot be decomposed, one primary solution and one skeptical independent solution still give
   * the joiner real disagreement/completeness evidence instead of a one-member "team".
   */
  readonly minimumIndependentMembers?: number;
  /** Members at the same time; the rest wait. Defaults to the shared core fan-out contract (`fan-out-limits.ts`:
   *  default 4, `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` override); a caller's value is used as given, up to `maxMembers`.
   *  Bounds the amplification of any per-member call-rate failure. */
  readonly maxConcurrent?: number;
  /** Wall-clock budget for the fork–join loop in ms (default 120s). Bounds the re-decompose-on-empty retry. */
  readonly deadlineMs?: number;
  /** Execution-grounded verifier for final memory gating, shared with the fixed society path. */
  readonly verifyNode?: SocietyChatTurnInput["verifyNode"];
  /** Optional tool-capable member runner. When absent, members use the original text-only provider path. */
  readonly memberRunner?: ElasticMemberRunner;
  /** The same captured delegated ledger used by members; never a new per-society budget. */
  readonly toolCallBudget?: RuntimeToolCallBudget;
  /**
   * The chat session this turn spends in (SOC-S2): checked before each member starts and before the join call. Once
   * the session passes `--token-budget` or `--cost-budget-usd`, no further member starts, the members already
   * running finish, no join call is made, and the turn returns their finished work as a partial result naming it.
   */
  readonly spend?: SocietySpendSession;
}

export interface ElasticMemberRunnerInput {
  readonly question: string;
  readonly unit: ParallelUnit;
  /** The first lane owns end-to-end acquisition/computation; later lanes corroborate without duplicating it. */
  readonly laneRole?: "primary" | "corroborator";
  /** True only for the one lane allowed to operate a shared stateful interactive tool family. */
  readonly statefulToolOwner?: boolean;
  readonly history?: SocietyChatTurnInput["history"];
  readonly priorKnowledge?: string;
  readonly signal?: AbortSignal;
  /** Told the usage of each of the member's model responses (the society usage ledger, SOC-S2). */
  readonly onUsage?: (usage: MemberRunnerUsage, attribution?: { readonly providerId: string; readonly model?: string; readonly route?: ModelProvider["route"] }) => void;
}

/** The usage one model response of a member run reported (absent when it reported none). */
export type MemberRunnerUsage = { readonly inputTokens?: number; readonly outputTokens?: number } | undefined;

export interface ElasticMemberRunnerResult {
  readonly text: string;
  readonly toolResults?: readonly ToolResult[];
}

export type ElasticMemberRunner = (input: ElasticMemberRunnerInput) => Promise<string | ElasticMemberRunnerResult>;

const ROOT_ID = "elastic-root";
/** Membership width default — matches the core elastic engine's own default (8). */
const DEFAULT_MAX_MEMBERS = 8;
/** Redundant whole-task solving is a verification primitive, not unbounded vote amplification. */
export const MAX_MINIMUM_INDEPENDENT_MEMBERS = 3;

/**
 * The note an elastic turn appends to its answer when that answer comes from a round that ran the core engine's own
 * whole-task unit because the decomposer returned no units (`planSubstituted`): the request was not split.
 */
export const SOCIETY_ELASTIC_WHOLE_TASK_NOTE =
  "_Note: no usable split came back for at least one round of this team, so that round ran the runtime's own " +
  "whole-task unit, one member on the entire request, instead of a plan._";

/**
 * A decomposer is correct to return one unit for an inherently sequential/single-answer request,
 * but an already-engaged society must still contain independent work. Expand that lone unit into
 * bounded complementary whole-task lanes: the original primary plan plus skeptical verification
 * (and, when explicitly requested, one completeness/recomputation lane). No prompt, benchmark,
 * site, or answer is inspected; the rule is solely the decomposition cardinality and caller cap.
 */
export function ensureMinimumIndependentUnits(
  units: readonly ParallelUnit[],
  minimumIndependentMembers: number,
): readonly ParallelUnit[] {
  const minimum = Math.max(
    1,
    Math.min(
      MAX_MINIMUM_INDEPENDENT_MEMBERS,
      Math.floor(Number.isFinite(minimumIndependentMembers) ? minimumIndependentMembers : 1),
    ),
  );
  if (units.length === 0 || units.length >= minimum) return units;

  const expanded: ParallelUnit[] = [...units];
  if (expanded.length < minimum) {
    expanded.push({
      id: "independent-skeptical-solve",
      subtask:
        "Independently solve the entire request end-to-end as a skeptical checker. Seek conflicting evidence, " +
        "alternate interpretations, missing requested items, and format/scope mistakes; return your own complete answer.",
    });
  }
  if (expanded.length < minimum) {
    expanded.push({
      id: "independent-completeness-solve",
      subtask:
        "Independently solve the entire request end-to-end with a completeness and recomputation focus. Check every " +
        "requested item, calculation, ordering rule, and final-answer constraint; return your own complete answer.",
    });
  }
  return expanded;
}

/** Extract the first JSON array of strings from a model reply (tolerant of prose/fences around it). */
function parseUnits(reply: string): string[] {
  const planned = elasticPlanSubtasks(reply); if (planned !== undefined) return planned; const start = reply.indexOf("[");
  const end = reply.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(reply.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((u) => (typeof u === "string" ? u : typeof u === "object" && u !== null && "subtask" in u ? String((u as { subtask: unknown }).subtask) : ""))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  } catch {
    return [];
  }
}

function historyPreamble(history: ElasticChatTurnInput["history"]): string {
  if (history === undefined || history.length === 0) return "";
  const recent = history.slice(-6).map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : ""}`.trim());
  return `\n\nConversation so far (for context):\n${recent.join("\n")}`;
}

function priorKnowledgePreamble(priorKnowledge: string | undefined): string {
  return priorKnowledge === undefined ? "" : `\n\n${priorKnowledge}`;
}

function memberGuidancePreamble(priorKnowledge: string | undefined): string {
  const blocks = [
    priorKnowledge,
    SOCIETY_FORGE_GUIDANCE,
    MEMBER_SEARCH_QUERY_GUIDANCE,
  ].filter((b): b is string => b !== undefined && b.trim().length > 0);
  return blocks.length === 0 ? "" : `\n\nShared context and standing guidance:\n${blocks.join("\n\n")}`;
}

function distillElasticInsight(goal: string, answer: string, memberCount: number): string {
  const a = answer.trim();
  return `For a request like "${cutForDisplay(goal, 120)}", an elastic ${memberCount}-member fork-join society produced: ${cutForDisplay(a, 400)}`;
}

function worthContributing(answer: string): boolean {
  const a = answer.trim();
  return a.length >= 16 && !a.toLowerCase().startsWith("error") && !a.startsWith("executor-error");
}

/** DECOMPOSE: ask the lead model to split the request into INDEPENDENT units; the COUNT is the elastic signal. */
async function decompose(
  provider: ElasticChatTurnInput["provider"],
  question: string,
  history: ElasticChatTurnInput["history"],
  priorKnowledge: string | undefined,
  cap: number,
  signal: AbortSignal, splitByParts = false, plan: { why?: string | undefined } = {},
): Promise<readonly ParallelUnit[]> {
  try {
    const out = await runAgent(
      {
        id: "elastic-decomposer",
        name: "Decomposer",
        instructions: splitByParts ? elasticPartsDecomposerInstructions(cap) :
          "You split a request into INDEPENDENT sub-tasks that can be worked on in PARALLEL without depending on " +
          "each other's results. For evidence-heavy research, the FIRST sub-task must be one primary executor that " +
          "owns the complete answer contract from acquisition through deterministic computation and final candidate; " +
          "never spend a lane on planning alone. Add at most two narrowly scoped corroborators that do not duplicate " +
          "the executor's collection or stateful browser work. Prefer one bounded batch operation over one request per " +
          "collection item. Return ONLY a JSON array of short sub-task strings (no prose). If the request is simple or " +
          "inherently sequential, return a single-element array." +
          (Number.isFinite(cap) ? ` Never return more than ${cap} elements.` : ""),
        model: provider.id,
        tools: [],
      },
      { input: `Request:\n${question}${historyPreamble(history)}${priorKnowledgePreamble(priorKnowledge)}\n\nReturn the JSON array of independent sub-tasks${splitByParts ? ", as the subtasks of the JSON object your instructions describe" : ""}:`, signal },
      { providers: [provider] },
    );
    const text = typeof out.content === "string" ? out.content : "";
    const shares = withinMemberCap(parseUnits(text), cap, splitByParts); plan.why = splitByParts ? elasticPlanWhy(text) : undefined;
    return shares.map((share, i) => elasticUnit(`u${i}`, share));
  } catch {
    return []; // elastic falls back to a single "whole task" member
  }
}

/** What one member produced: its integrated text plus any tool calls it made (for the per-member tree badge). */
interface SolvedMember {
  readonly text: string;
  readonly toolResults: readonly ToolResult[];
}

/** Solve ONE unit (text-only member, given the original question as context). Runs in parallel with siblings. */
async function solveMember(
  provider: ElasticChatTurnInput["provider"],
  question: string,
  unit: ParallelUnit,
  history: ElasticChatTurnInput["history"],
  priorKnowledge: string | undefined,
  signal: AbortSignal | undefined,
  memberRunner: ElasticMemberRunner | undefined,
  laneRole: "primary" | "corroborator",
  statefulToolOwner: boolean, ownsPart = false,
): Promise<SolvedMember> {
  if (memberRunner !== undefined) {
    const out = await memberRunner({
      question, provider, ...(ownsPart ? { ownsPart } : {}),
      unit,
      laneRole,
      statefulToolOwner,
      ...(history !== undefined ? { history } : {}),
      ...(priorKnowledge !== undefined ? { priorKnowledge } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    const text = typeof out === "string" ? out : out.text;
    if (text.trim().length === 0) throw new Error("member produced an empty result");
    const toolResults = typeof out === "string" ? [] : (out.toolResults ?? []);
    return { text, toolResults };
  }

  const out = await runAgent(
    {
      id: "elastic-member",
      name: "Member",
      instructions:
        "You are one member of a team working in parallel. Complete ONLY your assigned sub-task, thoroughly and " +
        `self-containedly, so it can be merged with the others. Output only your result — no preamble. ${ELASTIC_MEMBER_ASK_NOTE}`,
      model: provider.id,
      tools: [],
    },
    {
      input: `Overall request:\n${question}${historyPreamble(history)}${memberGuidancePreamble(priorKnowledge)}\n\nYour assigned sub-task:\n${unit.subtask}`,
      // The turn's interrupt signal (Esc/Ctrl-C) must reach the in-flight model call too, not just the
      // loop boundary — otherwise Esc settles the UI while the member keeps spending to completion.
      ...(signal !== undefined ? { signal } : {}),
    },
    { providers: [provider] },
  );
  const text = typeof out.content === "string" ? out.content : "";
  if (text.trim().length === 0) throw new Error("member produced an empty result");
  return { text, toolResults: [] };
}

/** The labeled per-lane blocks every deterministic assembly shares (join prompt + concat fallback). */
function memberOutputParts(results: readonly MemberResult[]): readonly string[] {
  return results
    .filter((r) => r.error === undefined && r.output.trim().length > 0)
    .map((r, i) => `[part ${i + 1} — ${r.unit.subtask}]\n${r.output}`);
}

/** The deterministic assembly: labeled lane outputs concatenated (the joiner's own fallback shape). */
function concatenateMemberOutputs(results: readonly MemberResult[]): string {
  return memberOutputParts(results).join("\n\n");
}

/** JOIN: merge the parallel member outputs into ONE coherent, non-redundant answer. */
async function join(
  provider: ElasticChatTurnInput["provider"],
  question: string,
  results: readonly MemberResult[],
  signal: AbortSignal,
): Promise<string> {
  const parts = memberOutputParts(results);
  if (parts.length === 0) return "";
  if (parts.length === 1) return results.find((r) => r.error === undefined)?.output ?? "";
  try {
    const out = await runAgent(
      {
        id: "elastic-joiner",
        name: "Joiner",
        instructions:
          "You integrate a team's parallel partial results into ONE clear, coherent, non-redundant final answer " +
          "to the user's request. Remove duplication and resolve contradictions from the concrete evidence and " +
          "calculations in the parts — never average conflicting values or pick one by majority. Preserve every " +
          "requested item, ordering rule, response scope, and exact final-answer format. " +
          "If a useful valid FORGED_TOOL line appears in the parts, preserve it exactly once at the end. " +
          "Output ONLY the final answer — no preamble, no mention of 'parts' or the team.",
        model: provider.id,
        tools: [],
      },
      { input: `User's request:\n${question}\n\nThe team produced these parallel parts. Integrate them into ONE final answer:\n${parts.join("\n\n")}`, signal },
      { providers: [provider] },
    );
    const text = typeof out.content === "string" ? out.content : "";
    return text.trim().length > 0 ? text : parts.join("\n\n");
  } catch {
    return parts.join("\n\n"); // fall back to the concatenation; never break the turn
  }
}

interface ElasticExecutionEvidence {
  tree: SocietyTree;
  fold?: SocietyTreeFold;
  /** The session budget that stopped the turn (SOC-S2), once it did. */
  spendStop?: string;
  readonly members: Array<{ readonly round: number; readonly result: MemberResult }>;
}

function observeElasticTree(input: ElasticChatTurnInput, tree: SocietyTree, event: SocietyEvent, fold?: SocietyTreeFold): void {
  // Presentation is not execution authority. A failed sync/async observer must not erase an
  // already produced finding, prevent artifact persistence, or turn a cancelled run into a throw.
  try { void Promise.resolve(input.onEvent?.(event)).catch(() => undefined); } catch { /* observer only */ }
  try { void Promise.resolve(fold === undefined ? undefined : input.onTreeModel?.(fold)).catch(() => undefined); } catch { /* observer only */ }
  try { void Promise.resolve(input.onTree?.(tree)).catch(() => undefined); } catch { /* observer only */ }
}

/** A lane output a stopped turn keeps for its partial answer: non-empty and not working notes. */
function isRetainedLaneOutput(output: string): boolean {
  return output.trim().length > 0 && !looksLikeReasoningScratchpad(output);
}

function retainedMemberOutputs(evidence: ElasticExecutionEvidence): MemberResult[] {
  const multipleRounds = new Set(evidence.members.map(({ round }) => round)).size > 1;
  return evidence.members.filter(({ result }) => isRetainedLaneOutput(result.output))
    .map(({ round, result }) => ({ ...result, unit: { ...result.unit,
      id: multipleRounds ? `round-${round}:${result.unit.id}` : result.unit.id,
      subtask: `round ${round}, ${result.unit.id}: ${result.unit.subtask}` } }));
}

export async function runElasticSocietyChatTurn(input: ElasticChatTurnInput): Promise<SocietyChatTurnResult> { return withSocietyModelRetry(() => runRetriedElasticSocietyChatTurn(input)); } async function runRetriedElasticSocietyChatTurn(input: ElasticChatTurnInput): Promise<SocietyChatTurnResult> {
  const bound = createElasticExecutionBound(input.signal, input.deadlineMs ?? 120_000);
  // One ledger for every call of the turn: decomposer, members (provider or memberRunner), joiner, session budget.
  const provider = createSocietyUsageLedger(input.spend !== undefined ? { session: input.spend } : {}).provider(input.provider);
  const evidence: ElasticExecutionEvidence = { tree: EMPTY_SOCIETY_TREE, members: [] };
  try {
    return await runBoundedElasticSocietyChatTurn({ ...input, signal: bound.signal }, bound, provider, evidence);
  } catch {
    const why = bound.signal.reason instanceof Error ? bound.signal.reason.message : "elastic society stopped because an execution stage failed";
    if (evidence.spendStop !== undefined) input.spend?.stopped?.(evidence.spendStop);
    const members = retainedMemberOutputs(evidence);
    const partial = concatenateMemberOutputs(members);
    const unfinished = elasticUnfinished(evidence), note = societyUnfinishedNote(unfinished), text = `${partial.length > 0 ? `${partial}\n\n_Partial result: ${why}._` : `I stopped before producing an answer: ${why}.`}${note !== undefined ? `\n\n${note}` : ""}`;
    const event = { kind: "final" as const, text };
    const fold = evidence.fold ?? createSocietyTreeFold(evidence.tree);
    fold.apply(event);
    const tree = fold.snapshot();
    observeElasticTree(input, tree, event, fold);
    return { text, tree, usage: provider.totals(), members: provider.ledger.participants(), deliverable: false, ...(unfinished.length > 0 ? { unfinished } : {}), ...(evidence.spendStop !== undefined ? { spendStop: evidence.spendStop } : {}),
      candidateReconciliation: societyCandidateReconciliation({ workers: members.map((member) => ({ unitId: member.unit.id, output: member.output })), synthesized: text }) };
  } finally { bound.dispose(); }
}

async function runBoundedElasticSocietyChatTurn(input: ElasticChatTurnInput, bound: ElasticExecutionBound,
  provider: SocietyLedgerProvider, evidence: ElasticExecutionEvidence): Promise<SocietyChatTurnResult> {
  // The session budget (SOC-S2), set once a member was refused or the turn began past it: no further member or
  // join call; verify then stops the turn with the finished members' work.
  let spendStop: string | undefined;
  const checkAdmission = (stage: "decompose" | "member") => {
    if (!elasticToolCallAllowanceAvailable(input.toolCallBudget)) bound.stop("tool_budget_exhausted");
    spendStop ??= provider.ledger.blockReason();
    if (spendStop !== undefined) evidence.spendStop = spendStop;
    if (spendStop !== undefined && stage === "decompose") bound.stop("spend_budget", spendStop);
    bound.check();
    // A member past the budget is refused by the ledger before its first call (SocietySpendBudgetError).
  };
  checkAdmission("decompose");
  const fold = createSocietyTreeFold();
  let tree: SocietyTree = EMPTY_SOCIETY_TREE;
  evidence.fold = fold;
  const maxMembers = Math.max(1, input.maxMembers ?? DEFAULT_MAX_MEMBERS);
  const minimumIndependentMembers = Math.min(
    maxMembers,
    Math.max(1, input.minimumIndependentMembers ?? 1),
  );
  // A caller's width is used as given (the model-facing tools bound their own; `omega society run
  // --max-concurrent-subtasks` takes any), and the engine's society_scale progress meta reports it;
  // absent a caller value, the shared env-aware default applies.
  const maxConcurrent = Math.max(1, Math.min(
    input.maxConcurrent ?? resolveSocietyFanOutConcurrency(process.env),
    maxMembers
  ));
  let priorKnowledge: string | undefined;
  if (input.brain !== undefined) priorKnowledge = formatRecall(await bound.run(() => input.brain!.recall({ text: input.text })));
  // Why the last turn's FORGED_TOOL markers were refused reaches the members with the shared context.
  if (input.forgeFeedback !== undefined && input.forgeFeedback.trim().length > 0) priorKnowledge = [priorKnowledge, input.forgeFeedback].filter((b) => b !== undefined).join("\n\n");

  const emit = (event: SocietyEvent): void => {
    fold.apply(event);
    // A throttled model consumer does not need a full copy here. Keep a snapshot for legacy callbacks and terminal events.
    if (input.onTree !== undefined || event.kind === "final") {
      tree = fold.snapshot();
      evidence.tree = tree;
    }
    observeElasticTree(input, tree, event, fold);
  };

  const startedAt = bound.startedAt;
  // Conversational, not a router slogan — the live tree and narrator show THIS request, not
  // "elastic society · members scale to the work (fork → solve → join)".
  emit({ kind: "plan", nodeId: ROOT_ID, title: input.text, at: startedAt });

  let joined = "";
  let lastUnits: readonly ParallelUnit[] = [];
  // True when the latest round ran the core engine's own whole-task unit because its decomposer returned no units
  // (ruling 213 (b): not a plan, so not learned). decomposeParallel throws only once the bound stopped the turn.
  let lastRoundRanWholeTaskUnit = false;
  // The rounds that ran it, so a stopped turn knows whether its partial answer keeps such a round's lane.
  const wholeTaskRounds = new Set<number>();
  // DEFECT 2 — the lanes' own outputs from the LATEST round, kept so a run that stops on a bound AFTER
  // the fork but BEFORE the join still assembles whatever its completed members produced, instead of
  // reporting "nothing usable" over finished lanes.
  let roundOutputs: MemberResult[] = [];
  const completedByUnitId = new Map<string, MemberResult>();
  let lastRoundFailedUnits: Array<{ readonly id: string; readonly error: string }> = [];
  // Units of the current plan to run again: set only when some of the plan's units completed and others failed.
  let pendingFailedUnits: ParallelUnit[] = [];
  const deadlineMs = bound.deadlineAt; const planNote: { why?: string | undefined } = {}; const concerns = { unable: new Map<string, string>(), refused: new Map<string, string>() }; const memberIds = new Map<string, string>(); // per plan: members that could not act, and units the provider refused; per run: each seat's member
  const result = await runElasticSociety({
    decomposeParallel: async (_feedback, round) => {
      checkAdmission("decompose");
      roundOutputs = []; // a new round supersedes the previous round's lane outputs
      if (round > 1 && pendingFailedUnits.length > 0) {
        return pendingFailedUnits;
      }
      // A fresh decomposition starts a new plan: lane outputs and failures of an earlier plan's units (whose ids a new
      // plan can reuse) must not be merged into this plan's join.
      completedByUnitId.clear(); concerns.unable.clear(); concerns.refused.clear();
      pendingFailedUnits = [];
      lastRoundFailedUnits = [];
      const units = input.signal?.aborted === true
        ? [{ id: "whole", subtask: input.text }]
        : await bound.run((signal) => decompose(provider, input.text, input.history, priorKnowledge, maxMembers, signal, input.splitByParts === true, planNote));
      const independentUnits = ensureMinimumIndependentUnits(units, minimumIndependentMembers);
      lastRoundRanWholeTaskUnit = independentUnits.length === 0;
      if (lastRoundRanWholeTaskUnit) wholeTaskRounds.add(round);
      lastUnits = independentUnits.length > 0
        ? independentUnits
        : [{ id: "whole", subtask: "Complete the entire task end-to-end." }]; evidence.plan = { units: lastUnits, started: new Set(), finished: new Set(), errors: new Map(), unable: concerns.unable };
      // Preserve the core engine's empty-decomposition retry contract: an empty response stays
      // empty. The minimum is applied only once the decomposer supplied a real unit.
      return independentUnits;
    },
    solveMember: async (unit, ctx) => {
      checkAdmission("member");
      if (spendStop !== undefined) throw new SocietySpendBudgetError(spendStop); // a spent budget starts no further member
      evidence.plan?.started.add(unit.id); const seat = unit.id === "whole" ? "u0" : unit.id; const agentId = memberIds.get(seat) ?? `elastic-${ctx.round}-${ctx.index}`; memberIds.set(seat, agentId); // a plan's unit i is seat i: run again, or re-planned, it is the same member, so a run never has more members than --max-agents
      emit({ kind: "agent.start", nodeId: ROOT_ID, agentId, label: `member ${ctx.index + 1}/${ctx.total}`, task: cutForDisplay(unit.subtask, 200), at: Date.now() });
      // The ledger counts this member's calls under its name, on either path (provider or memberRunner).
      const participant = ctx.round === 1 ? `member ${ctx.index + 1}` : `member ${ctx.index + 1} (round ${ctx.round})`;
      try {
        const solved = await bound.run((signal) => solveMember(
          provider.ledger.providerFor(input.provider, participant, "member"),
          input.text,
          unit,
          input.history,
          priorKnowledge,
          signal,
          input.memberRunner !== undefined ? provider.ledger.elasticMemberRunner(input.memberRunner, participant) : undefined,
          input.splitByParts === true || ctx.index === 0 ? "primary" : "corroborator",
          ctx.index === 0, input.splitByParts === true,
        ));
        // Commit the finding before projecting transient UI events. Later rounds can supersede
        // the accepted candidate, but a stopped run must retain these earlier partial findings.
        const completed = { unit, output: solved.text };
        evidence.members.push({ round: ctx.round, result: completed });
        roundOutputs.push(completed); evidence.plan?.finished.add(unit.id);
        // ADDITIVE: surface each member tool call onto ITS node in the live tree (the ⎿ badge), so the panel shows
        // WHAT the member is doing — the same events still flow to the transcript as `elastic:<tool>` ToolResults.
        for (const tr of solved.toolResults) {
          emit({ kind: "agent.tool", nodeId: ROOT_ID, agentId, toolName: tr.name, ok: tr.ok, at: Date.now() });
        }
        const concern = societyMemberOutputConcern(solved.text, solved.toolResults.filter((tr) => tr.ok).length, input.goalNeedsWorkspace === true); if (concern !== undefined) concerns.unable.set(unit.id, concern); else concerns.unable.delete(unit.id); /* its output stays, flagged; a unit run again that did its part is covered */ emit({ kind: "agent.end", nodeId: ROOT_ID, agentId, ok: concern === undefined, summary: concern !== undefined ? `member could not do its part: ${concern}` : cutForDisplay(solved.text, 200), at: Date.now() });
        return solved.text;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err); if (bound.reason() === undefined) evidence.plan?.errors.set(unit.id, maskCaughtErrorText(err, message)); const refusal = societyProviderRefusal(err); if (refusal !== undefined) concerns.refused.set(unit.id, maskCaughtErrorText(err, refusal));
        emit({ kind: "agent.end", nodeId: ROOT_ID, agentId, ok: false, summary: maskCaughtErrorText(err, refusal !== undefined ? `member failed: the provider refused its content (not retried): ${refusal}` : `member failed: ${message}`), at: Date.now() });
        throw err; // elastic captures this as MemberResult.error (a failed member is not fatal)
      }
    },
    collaborate: async (results) => {
      for (const r of results) {
        if (r.error === undefined && r.output.trim().length > 0 && !looksLikeReasoningScratchpad(r.output)) {
          completedByUnitId.set(r.unit.id, r);
        }
      }
      const errorByUnitId = new Map<string, string>();
      for (const r of results) {
        if (r.error !== undefined || r.output.trim().length === 0) {
          errorByUnitId.set(r.unit.id, r.error ?? "empty member output");
        }
      }
      const expectedUnits = lastUnits.length > 0 ? lastUnits : results.map((r) => r.unit);
      const missing = expectedUnits.filter((u) => !completedByUnitId.has(u.id));
      // Only a partly finished plan re-runs its failed units; a round with no finished unit (or one that failed its
      // check with every unit done) is planned again from scratch.
      pendingFailedUnits = missing.length > 0 && missing.length < expectedUnits.length ? missing : [];
      lastRoundFailedUnits = missing.map((u) => ({ id: u.id, error: errorByUnitId.get(u.id) ?? "member failed" }));
      if (completedByUnitId.size > 0) {
        results = [...completedByUnitId.values()];
      }
      // Members admitted together (`maxConcurrent` > 1) can pass the session budget while they run, so it is
      // checked again before a join that would call the model; past it no join call is made, and verify stops the
      // turn with the finished members' work.
      if (memberOutputParts(results).length >= 2) spendStop ??= provider.ledger.blockReason();
      if (spendStop !== undefined) { evidence.spendStop = spendStop; return; }
      joined = await bound.run((signal) => join(provider, input.text, results, signal));
    },
    // Chat has no answer key — verify only confirms a non-empty integrated deliverable (NOT a benchmark oracle).
    // DEFECT 2: an assembled text that reads as the joiner's own working notes is NOT a deliverable —
    // fail the round so the loop re-integrates instead of accepting leaked reasoning as the answer.
    verify: async () => {
      if (spendStop !== undefined) {
        bound.stop("spend_budget", spendStop);
        return { passed: false, reason: `elastic society stopped at the ${spendStop}` };
      }
      const concernStop = elasticConcernStop(bound, concerns, [...completedByUnitId.keys()], lastRoundFailedUnits.length); if (concernStop !== undefined) return { passed: false, reason: concernStop }; if (lastRoundFailedUnits.length > 0) {
        const ids = lastRoundFailedUnits.map((u) => u.id).join(", ");
        return { passed: false, reason: `${lastRoundFailedUnits.length} member unit${lastRoundFailedUnits.length === 1 ? "" : "s"} failed (${ids})` };
      }
      const assembled = joined.trim();
      if (assembled.length === 0) return { passed: false, reason: "no member produced an answer" };
      if (looksLikeReasoningScratchpad(assembled)) {
        return { passed: false, reason: "the assembled answer read as working notes, not a final answer" };
      }
      return { passed: true };
    },
    maxMembers,
    maxConcurrent,
    deadlineMs,
    now: () => Date.now(),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });

  // DEFECT 2 — assemble the completed lanes the loop never joined. A bound can hit between fork and
  // join (deadline after the fork, circuit breaker); before this, those member outputs were thrown away
  // and the turn claimed "nothing usable came back" over FINISHED lanes.
  const stoppedEarly = !result.accepted || bound.reason() !== undefined || lastRoundFailedUnits.length > 0;
  const usableLaneOutputs = stoppedEarly ? retainedMemberOutputs(evidence) : roundOutputs.filter(
    (r) => r.error === undefined && r.output.trim().length > 0 && !looksLikeReasoningScratchpad(r.output),
  );
  // Lead ruling 262: the answer comes from the runtime's whole-task unit, not a split of the request, when the accepted
  // round ran it, or, on a stopped turn, when the partial answer keeps a lane of a round that ran it. Such a turn says so
  // (planSubstituted and SOCIETY_ELASTIC_WHOLE_TASK_NOTE) and is never offered to the brain.
  const planSubstituted = stoppedEarly
    ? evidence.members.some(({ round, result }) => wholeTaskRounds.has(round) && isRetainedLaneOutput(result.output))
    : lastRoundRanWholeTaskUnit;
  if (stoppedEarly && usableLaneOutputs.length > 0) joined = concatenateMemberOutputs(usableLaneOutputs);
  if (joined.trim().length === 0 && usableLaneOutputs.length > 0) {
    joined = usableLaneOutputs.length === 1
      ? usableLaneOutputs[0]?.output ?? ""
      : bound.reason() === undefined && Date.now() < deadlineMs
        ? await bound.run((signal) => join(provider, input.text, usableLaneOutputs, signal)).catch(() => concatenateMemberOutputs(usableLaneOutputs))
        : concatenateMemberOutputs(usableLaneOutputs); // out of budget: deterministic assembly, no extra spend
  }
  // DEFECT 2 — fail-closed: NEVER present reasoning/scratchpad text as the answer. A leaked join/member
  // deliberation falls back to the lanes' own usable outputs; with none, the honest close below fires.
  if (looksLikeReasoningScratchpad(joined)) {
    joined = usableLaneOutputs.length > 0 ? concatenateMemberOutputs(usableLaneOutputs) : "";
  }

  // DEFECT B — never spin silently, never return nothing. When the run stopped on a bound (deadline,
  // circuit breaker) rather than on an accepted result, SAY SO and hand back whatever was produced.
  // A run that stops on a bound has not produced an ACCEPTED integrated deliverable. Its usable lane
  // output remains valuable as a bounded candidate, but the caller must synthesize/finalize it rather
  // than shipping a deadline close as the answer.
  let deliverable = true; const uncovered = bound.reason() === "members_unable" ? undefined : elasticUncoveredParts(concerns.unable, lastUnits); // that stop's own reason says no part is covered
  if (stoppedEarly) {
    deliverable = false;
    const baseWhy = bound.reason() === "deadline" ? "elastic society stopped at its wall-clock deadline"
      : bound.reason() === "aborted" ? "elastic society aborted by the caller"
      : bound.reason() === "tool_budget_exhausted" ? "elastic society stopped because no delegated tool-call allowance remains"
      : bound.reason() === "spend_budget" ? `elastic society stopped at the ${spendStop ?? "session budget"}` : bound.reason() !== undefined && bound.signal.reason instanceof Error ? bound.signal.reason.message
      : result.lastVerdict?.reason ?? "the run hit its bound before a result was accepted";
    const missingIds = lastRoundFailedUnits.map((u) => u.id);
    // A bound (deadline, abort, budget) names its own stop; the missing units are named when no bound stopped the turn.
    const why = missingIds.length > 0 && bound.reason() === undefined && !missingIds.every((id) => baseWhy.includes(id))
      ? `${baseWhy} (missing units: ${missingIds.join(", ")})`
      : baseWhy;
    if (spendStop !== undefined) input.spend?.stopped?.(spendStop);
    if (joined.trim().length > 0) {
      joined = `${joined}\n\n_Partial result: ${why} after ${result.rounds} round${result.rounds === 1 ? "" : "s"} with up to ${Math.max(1, result.peakMembers)} agent${result.peakMembers === 1 ? "" : "s"}${uncovered !== undefined ? `; ${uncovered}` : ""}._`;
    } else {
      joined = `I stopped before producing an answer: ${why} (after ${result.rounds} round${result.rounds === 1 ? "" : "s"} with up to ${Math.max(1, result.peakMembers)} agent${result.peakMembers === 1 ? "" : "s"}). Nothing usable came back from the members — ask me again, or narrow the task.`;
    }
  } const unfinished = deliverable && uncovered === undefined ? [] : elasticUnfinished(evidence), unfinishedNote = societyUnfinishedNote(unfinished); if (unfinishedNote !== undefined && uncovered === undefined) joined = `${joined}\n\n${unfinishedNote}`;
  if (joined.trim().length === 0) {
    // Fail-closed even when the loop ACCEPTED: the scratchpad guard can empty a leaked "answer" —
    // the turn still never goes silent and never ships the working notes.
    joined = societyWorkingNotesFinalAnswer();
    deliverable = false;
  }
  if (planSubstituted) joined = `${joined}\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`; if (deliverable && uncovered !== undefined) { deliverable = false; joined = `${joined}\n\n_Partial result: ${uncovered}._`; } // the finished work, never as a success
  emit({ kind: "final", text: joined });
  // Lead ruling 213 (b), as on the fixed society: an accepted round that ran the core engine's own whole-task unit
  // (the decomposer returned no units, planSubstituted) is never offered to the brain, so no insight, soft prior or
  // verified solution records the runtime's placeholder as a plan. `brainContribution` says what became of the answer.
  let brainContribution: SocietyChatTurnResult["brainContribution"];
  const reachesBrain = input.brain !== undefined && !stoppedEarly && input.signal?.aborted !== true;
  if (reachesBrain && planSubstituted) {
    brainContribution = { written: false, reason: SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP };
  } else if (reachesBrain && !deliverable) {
    brainContribution = { written: false, reason: uncovered !== undefined ? "some members could not do their part, so the partial answer is not saved" : "the turn produced no final answer, so nothing is saved" };
  } else if (reachesBrain && !worthContributing(joined)) {
    brainContribution = { written: false, reason: "the answer is too short or an error, so it is not saved" };
  } else if (reachesBrain) {
    let verdictClass: VerdictClass = "unverifiable";
    if (input.verifyNode !== undefined) {
      try {
        verdictClass = classifyVerdict(await bound.run(() => input.verifyNode!({ goal: input.text, artifact: joined, nodeId: "elastic-final", depthRemaining: 0 })));
      } catch {
        verdictClass = "unverifiable";
      }
    }
    if (verdictClass === "failed") {
      brainContribution = { written: false, reason: "the execution check failed the answer, so it is not saved" };
    } else if (bound.reason() !== undefined) {
      brainContribution = { written: false, reason: "the turn reached its bound before the answer was saved" };
    } else {
      const written = await bound.run(() => input.brain!.contribute({
        goal: input.text,
        artifact: joined,
        executionVerified: verdictClass === "passed",
        insight: distillElasticInsight(input.text, joined, Math.max(1, result.peakMembers)),
        ...(verdictClass === "passed" ? { decomposition: lastUnits.map((u) => u.subtask) } : {}),
        provenance: { source: "elastic-society-chat", ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}) },
      })).catch(() => undefined);
      brainContribution = written ?? { written: false, reason: "the brain write failed, so nothing was saved" };
    }
  }
  if (deliverable && bound.reason() !== undefined) {
    deliverable = false;
    joined += `\n\n_Partial result: ${bound.signal.reason instanceof Error ? bound.signal.reason.message : "elastic society stopped"}._`;
    emit({ kind: "final", text: joined });
  }
  return { text: joined, tree, usage: provider.totals(), members: provider.ledger.participants(), deliverable, ...(unfinished.length > 0 ? { unfinished } : {}), ...(stoppedEarly && spendStop !== undefined ? { spendStop } : {}), candidateReconciliation: societyCandidateReconciliation({
    workers: usableLaneOutputs.map((lane) => ({ unitId: lane.unit.id, output: lane.output })),
    synthesized: joined,
  }), ...(planSubstituted ? { planSubstituted: true as const } : {}), ...(input.splitByParts === true ? { elasticPlan: { members: lastUnits.length, maxMembers, parts: lastUnits.flatMap((u) => partsOfElasticUnit(u).map((part) => cutForDisplay(part, 160))), ...(planNote.why !== undefined ? { why: planNote.why } : {}) } } : {}),
  ...(brainContribution !== undefined ? { brainContribution } : {}) };
}

// The one line an elastic member gets about asking, shared with the tool-capable member runner. The import sits at
// the end so the cited lines above keep their numbers.
import { ELASTIC_MEMBER_ASK_NOTE } from "./tool-member-runner.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "../display-cut.js";

/** The parts split, merged into the `ElasticChatTurnInput` declared above (declared here so the cited lines keep their numbers). */
export interface ElasticChatTurnInput {
  /**
   * Plan one member per independent part of the request (a file, a directory, an area, a listed item), up to
   * `maxMembers`, instead of one primary executor and at most two corroborators; each member then owns its part.
   * `omega society run --route elastic` sets it, so a wide goal uses the width it was given. The result's
   * `elasticPlan` says how many members were planned, of how many allowed, and the planner's reason.
   */
  readonly splitByParts?: boolean;
  /**
   * The request needs the workspace (it names files there, or asks to read, search or audit it; the exact rule is
   * `societyGoalNeedsWorkspace`): only then is a member that used no tool and wrote that it had no access to the files
   * or no tools read as unable to do its part. Without it, only an empty result is. `omega society run` sets it.
   */
  readonly goalNeedsWorkspace?: boolean;
}

/** The parts split's planner instructions: use the width, one member per independent part. */
function elasticPartsDecomposerInstructions(cap: number): string {
  const width = Number.isFinite(cap) ? `up to ${cap}` : "as many as there are parts";
  return "You split a request into INDEPENDENT sub-tasks that members work on in PARALLEL, each owning its part. Give " +
    "every independent part the request names or implies (a file, a directory, a module, an area, a question, a listed " +
    `item) its own sub-task, ${width} sub-tasks; split a part too large for one member into several. Never merge ` +
    "independent parts to use fewer members. Each sub-task names exactly what its member covers (the files or items), " +
    "so together they cover the whole request. If the request is simple or inherently sequential, use one sub-task. " +
    'Return ONLY a JSON object: {"subtasks": ["<sub-task>", ...], "why": "<one line: why this many sub-tasks>"}.';
}

/** The sub-tasks of a `{"subtasks": [...]}` plan, or undefined when the reply is not one. */
function elasticPlanSubtasks(reply: string): string[] | undefined {
  const subtasks = elasticPlanObject(reply)?.["subtasks"];
  if (!Array.isArray(subtasks)) return undefined;
  return subtasks.map((u) => (typeof u === "string" ? u : "")).map((u) => u.trim()).filter((u) => u.length > 0);
}

/** The planner's one-line reason for its width, from a `{"why": "..."}` plan. */
function elasticPlanWhy(reply: string): string | undefined {
  const why = elasticPlanObject(reply)?.["why"];
  return typeof why === "string" && why.trim().length > 0 ? cutForDisplay(why.replace(/\s+/gu, " ").trim(), 200) : undefined;
}

function elasticPlanObject(reply: string): Record<string, unknown> | undefined {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(reply.slice(start, end + 1));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? Object.fromEntries(Object.entries(parsed)) : undefined;
  } catch {
    return undefined;
  }
}

// Members that could not act, and content the provider refused (member-output-check.ts). At the end so the cited lines
// above keep their numbers.
import { societyMemberOutputConcern, societyProviderRefusal } from "./member-output-check.js";

/** The stop when the provider refused a member's content: the units and the first reason. Undefined when none was refused. */
function elasticRefusalStop(refused: ReadonlyMap<string, string>): string | undefined {
  const [first] = refused.values();
  if (first === undefined) return undefined;
  return `the provider refused the content of ${refused.size} member unit${refused.size === 1 ? "" : "s"} (${[...refused.keys()].join(", ")}), and the same content is refused again: ${first}`;
}

/** The stop when no member could do its part: the first member's concern. */
function elasticUnableStop(unable: ReadonlyMap<string, string>): string {
  const [first] = unable.entries();
  return `no member could do its part (${unable.size} of ${unable.size}; ${first?.[0] ?? "a member"} ${first?.[1] ?? "could not act"})`;
}

/** The parts whose members could not do them, so the run is not delivered though others finished. Undefined when there are none. */
function elasticUncoveredParts(unable: ReadonlyMap<string, string>, units: readonly ParallelUnit[]): string | undefined {
  const parts = units.flatMap(({ id, subtask }) => unable.has(id) ? [`${id} "${cutForDisplay(subtask.replace(/\s+/gu, " ").trim(), 160)}" ${unable.get(id)}`] : []);
  if (parts.length === 0) return undefined;
  return `${parts.length} of ${units.length} members could not do their part, so these parts are not covered: ${parts.join("; ")}`;
}

/** The member's provider, merged into the `ElasticMemberRunnerInput` declared above (declared here so the cited lines keep their numbers). */
export interface ElasticMemberRunnerInput {
  /**
   * The member's own provider, which the turn's usage ledger (and session budget) counts call by call, a call a stop
   * abandons included. A runner that calls the model through it must not also report those calls through `onUsage`.
   */
  readonly provider?: ElasticChatTurnInput["provider"];
  /** With `splitByParts`: the member owns its part of the request outright (no primary executor, no corroborators). */
  readonly ownsPart?: boolean;
}

/**
 * The stop a round's members call for, or undefined: the provider refused a member's content (the same content is
 * refused again, so no further round), or every member of the plan that finished could not do its part. The bound is
 * stopped with the reason, so the turn ends with the members' finished work.
 */
function elasticConcernStop(bound: ElasticExecutionBound, concerns: { readonly unable: ReadonlyMap<string, string>; readonly refused: ReadonlyMap<string, string> },
  completed: readonly string[], failedUnits: number): string | undefined {
  const refused = elasticRefusalStop(concerns.refused);
  if (refused !== undefined) { bound.stop("provider_refusal", refused); return refused; }
  if (failedUnits > 0 || completed.length === 0 || !completed.every((id) => concerns.unable.has(id))) return undefined;
  const unable = elasticUnableStop(concerns.unable);
  bound.stop("members_unable", unable);
  return unable;
}

/**
 * The plan's sub-tasks as at most `cap` members' work. A plan can name more than there are members, and each one is part
 * of the answer, so the ones past the cap are shared out in turn among the members there are. Unless the request is
 * split by parts, the first member is the primary executor and keeps its own task only (when there is another).
 */
function withinMemberCap(subtasks: readonly string[], cap: number, splitByParts: boolean): readonly (readonly string[])[] {
  const members = Math.max(1, Math.floor(cap));
  if (subtasks.length <= members) return subtasks.map((subtask) => [subtask]);
  const shares = subtasks.slice(0, members).map((subtask) => [subtask]);
  const sharing = splitByParts || members === 1 ? shares : shares.slice(1);
  subtasks.slice(members).forEach((subtask, i) => sharing[i % sharing.length]!.push(subtask));
  return shares;
}
/** The plan's own parts of each unit that holds several, so a unit that is not finished can name every one. */
const elasticUnitParts = new WeakMap<ParallelUnit, readonly string[]>();
/** One member's unit for its share of the plan. */
function elasticUnit(id: string, share: readonly string[]): ParallelUnit {
  const unit: ParallelUnit = { id, subtask: share.length === 1 ? share[0]! :
    `Do all ${share.length} of these sub-tasks and report on each: ${share.map((subtask, i) => `(${i + 1}) ${subtask}`).join(" ")}` };
  elasticUnitParts.set(unit, share);
  return unit;
}
/** The unit's parts as the plan named them; a unit made any other way is one part. */
function partsOfElasticUnit(unit: ParallelUnit): readonly string[] {
  return elasticUnitParts.get(unit) ?? [unit.subtask];
}
/** The plan's parts no member finished, each with the reason: its member could not act, failed, or never got to it. */
function elasticUnfinished(evidence: ElasticExecutionEvidence): SocietyUnfinishedPart[] {
  const { plan } = evidence;
  if (plan === undefined || plan.units.every((unit) => unit.id === "whole")) return []; // the whole task is not a part of it
  return plan.units.flatMap((unit) => {
    const unable = plan.unable.get(unit.id), done = plan.finished.has(unit.id);
    if (done && unable === undefined) return [];
    const reason = unable ?? plan.errors.get(unit.id) ?? (plan.started.has(unit.id) ? "stopped while it ran" : "not started");
    return partsOfElasticUnit(unit).map((part) => ({ part: part.replace(/\s+/gu, " ").trim(), reason: cutForDisplay(reason, 200) }));
  });
}
/** What the turn's latest plan came to, merged into the evidence a stopped turn is reported from. */
interface ElasticExecutionEvidence {
  plan?: {
    readonly units: readonly ParallelUnit[];
    readonly started: Set<string>;
    readonly finished: Set<string>;
    readonly errors: Map<string, string>;
    readonly unable: ReadonlyMap<string, string>;
  };
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withSocietyModelRetry } from "./society-model-retry.js";
import { societyUnfinishedNote, type SocietyUnfinishedPart } from "./unfinished-parts.js";
