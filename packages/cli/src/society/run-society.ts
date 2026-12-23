/**
 * `runSociety` adapter (Phase B / L2) — the public society-chat seam. Wraps the in-process engine
 * `runSocietyTree` (@omega/core), builds the charter + candidates, TRANSLATES the engine's live `onEvent`
 * stream into UI-facing `SocietyEvent`s, and returns one answer + the folded tree. Imports the engine but
 * NOT the UI — the `SocietyEvent` contract is the only thing the UI sees.
 */
import {
  resolveSocietyFanOutConcurrency,
  runSocietyTree,
  type Charter,
  type ModelProvider,
  type NodeResult,
  type RunSocietyTreeOptions,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
  type SocietyTreeResult,
  type SocietyTreeStreamEvent,
  type JsonObject,
} from "@omega/core";
import { createSocietyExecutionRecorder, type SocietyExecutionRecorder } from "./execution-diagnostics.js";
import { createSocietyTreeFold, reportSocietyCheck } from "./fold-tree.js";
import type { SocietyControlAction, SocietyEvent, SocietyTree } from "./contract.js";
import { presentSocietyFinalAnswer } from "./final-answer.js";
import { roleOfMemberLabel } from "./roster.js";
import type { FixedSocietyMemberRunner } from "./tool-member-runner.js";

/** A prior conversation turn, threaded into the society so multi-turn follow-ups have context. */
export interface SocietyTurnMessage {
  readonly role: string;
  readonly content: string;
}

export interface SocietyTask {
  readonly text: string;
  /** Exact structured requirements when a task-tree node already owns a charter. */
  readonly successCriteria?: readonly string[];
  readonly sessionId?: string;
  /** Prior conversation turns (oldest→newest, excluding the current request) — gives the society the same
   *  context a normal chat turn has, so "expand point 3" / "now do Q2" follow-ups work. */
  readonly history?: readonly SocietyTurnMessage[];
  /** Recalled SHARED-BRAIN knowledge (insights/verified solutions/tools from prior sessions, Phase D3),
   *  prepended to the goal as soft priors. Already formatted by the caller. */
  readonly priorKnowledge?: string;
  /** Optional ADDRESS (Phase G): a role/solver the user is addressing this turn (e.g. "researcher"). Folded into
   *  the goal as a lead-this directive — a routing BIAS, not a binding to a persistent agent (each turn forms a
   *  fresh society). Still 1-in/1-out. */
  readonly address?: string;
  /** FORGE-G1: a standing instruction telling members HOW to emit a reusable tool (runnable `code`, not a schema)
   *  so the post-turn extractor can admit + persist it. Appended to the goal verbatim when present. */
  readonly forgeGuidance?: string;
}

export interface SocietyRunOptions {
  /** Invocation-local diagnostic custody across an outer chat deadline; never an execution policy. */
  readonly executionRecorder?: SocietyExecutionRecorder;
  /** The chat's live model — members run on THIS (not the benchmark harness's Gemini). */
  readonly provider: ModelProvider;
  /** Role-formation provider. Defaults to `provider` (one model for everything, as in chat). */
  readonly emergenceProvider?: ModelProvider;
  /** Task-decomposition provider. Defaults to `provider`. */
  readonly decompositionProvider?: ModelProvider;
  /** Recursion depth (Charter.budget.depthRemaining). Default 2 (all features on). */
  readonly depth?: number;
  /** Role roster; defaults to manager/researcher/implementer/critic. */
  readonly roles?: readonly string[];
  /**
   * Optional independent root teams to seed before the society runs. This wires the core
   * `initialSubSocietyCharters` parallel-team seam into chat without hardcoding a benchmark adapter.
   * Each item becomes a direct child society; use only when the branches can write to isolated
   * workspaces/artifacts or are merge-gated.
   */
  readonly parallelTeams?: readonly string[];
  /** Phase N-FLEET — execution-grounded node verifier (e.g. `createExecutionVerifier(sandbox)`). When present, the
   *  engine runs it per node: a runnable artifact that fails execution is a struggle signal (grow/retry), never a
   *  same-model opinion. Omitted → no verify (today's behavior). */
  readonly verifyNode?: RunSocietyTreeOptions["verifyNode"];
  /** Optional governed member executor. When present, leaf members execute through this hook instead of the
   *  default text-only worker provider. */
  readonly workerExecutor?: FixedSocietyMemberRunner;
  /**
   * Whether members may ask each other questions while they work, as core's `askMember`. Default `true` here
   * (as core's): up to 2 asks per member per subtask, each reply waited for up to 60 s and no longer
   * than the subtask has left. A model member gets the `ask_member` tool; a `workerExecutor` member gets
   * `context.askMember`, which the tool-capable member runner offers as that tool. `false` turns it off, and
   * every member is then told, in one line, that it cannot ask.
   */
  readonly askMember?: SocietyRuntimeOptions["askMember"];
  /** Max subtasks of a wave in flight at once. Defaults to the shared core fan-out contract
   *  (`fan-out-limits.ts`: default 4, ceiling 32, `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` override) —
   *  bounded overlap without amplifying rate limits. */
  readonly maxConcurrentSubtasks?: number;
  /** Phase L2 (owner ask 2026-06-25) — a CAP-ONLY budget. Instead of prescribing the shape, give only ceilings:
   *  `maxAgents` (Darwinian carrying capacity) + `maxDepth` (recursion ceiling). The society then self-configures
   *  WITHIN the cap via the grow-on-struggle gate + survival selection (already in the engine) — it decides its own
   *  depth/breadth, never exceeding the budget. Omitted → the prior defaults (depth 2, capacity 5). */
  readonly budget?: { readonly maxAgents?: number; readonly maxDepth?: number };
  /** Outer cancellation (TUI Esc/Ctrl-C). Forwarded to `runSocietyTree`, which propagates it into every
   *  society node and member execution — the whole run aborts, not just the outer turn. */
  readonly signal?: AbortSignal;
  readonly getWorkBlockReason?: RunSocietyTreeOptions["getWorkBlockReason"];
  /** Host-side controls for pause, hold, stop and steer on the active tree. */
  readonly control?: RunSocietyTreeOptions["control"];
  /** Canonical replayable stream, before the legacy SocietyEvent translation. */
  readonly onStreamEvent?: (event: SocietyTreeStreamEvent) => void;
  readonly maxWallClockMs?: number;
  /** Node dispatch boundary, forwarded verbatim to `runSocietyTree`. See `beforeMemberTask` for why these exist here. */
  readonly beforeNode?: RunSocietyTreeOptions["beforeNode"];
  /** Node terminal boundary, forwarded verbatim to `runSocietyTree`. */
  readonly afterNode?: RunSocietyTreeOptions["afterNode"];
  /** Member dispatch boundary, forwarded verbatim to `runSocietyTree`.
   *  ROUTE PARITY: the tool-invoked route (`delegate_to_society`) reaches these four core boundaries through
   *  `DelegateSocietyOptions`. Without the same passthrough here, the ROUTED fan-out (`run_task_tree_society`)
   *  would record its lanes nowhere — the identical split already had to be fixed once for `onSocietyTree`. */
  readonly beforeMemberTask?: RunSocietyTreeOptions["beforeMemberTask"];
  /** Member terminal boundary, forwarded verbatim to `runSocietyTree`. */
  readonly afterMemberTask?: RunSocietyTreeOptions["afterMemberTask"];
  /** Tool sharing between the members of each team (core `capabilityPlane`), forwarded to every node's runtime. */
  readonly capabilityPlane?: SocietyRuntimeOptions["capabilityPlane"];
  /** Approval settings for members' tool calls (core `memberApproval`), forwarded to every node's runtime. */
  readonly memberApproval?: SocietyRuntimeOptions["memberApproval"];
}

/** Default recursion ceiling + Darwinian carrying capacity when no cap-only budget is given (prior behavior). */
export const DEFAULT_MAX_DEPTH = 2;
export const DEFAULT_MAX_AGENTS = 5;

/**
 * Phase L2 — resolve the society's CAP from opts: the budget is the single fixed input; `depth` is honored for
 * back-compat as the depth ceiling when no budget is set. Clamps to sane minimums (≥1 agent, ≥0 depth) so a
 * caller can't starve or unbound the society. Pure + testable — the topology within the cap is the society's call.
 */
/** Parse the cap-only budget from CLI args (Phase L2): `--society-max-agents <n>` / `--society-max-depth <n>`.
 *  Returns only the keys present (so it composes with `--society-depth` / defaults). Invalid values are ignored. */
export function resolveSocietyBudgetFromArgs(args: readonly string[]): { maxAgents?: number; maxDepth?: number } | undefined {
  const num = (flag: string): number | undefined => {
    const idx = args.indexOf(flag);
    const raw = idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
    if (raw === undefined) { return undefined; }
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const maxAgents = num("--society-max-agents");
  const maxDepth = num("--society-max-depth");
  if (maxAgents === undefined && maxDepth === undefined) { return undefined; }
  return { ...(maxAgents !== undefined ? { maxAgents } : {}), ...(maxDepth !== undefined ? { maxDepth } : {}) };
}

export function resolveSocietyBudget(opts: { readonly depth?: number; readonly budget?: { readonly maxAgents?: number; readonly maxDepth?: number } }): { readonly maxAgents: number; readonly maxDepth: number } {
  const rawDepth = opts.budget?.maxDepth ?? opts.depth ?? DEFAULT_MAX_DEPTH;
  const rawAgents = opts.budget?.maxAgents ?? DEFAULT_MAX_AGENTS; // Infinity (unlimited) is kept: the run's budgets bound it
  const maxAgents = rawAgents === Number.POSITIVE_INFINITY ? rawAgents : Math.max(1, Math.floor(Number.isFinite(rawAgents) ? rawAgents : DEFAULT_MAX_AGENTS));
  return {
    // The root occupies the only seat. Growing a child would run another member instance even when
    // core reuses the same candidate id there; a one-agent ceiling therefore permits no child team.
    maxDepth: maxAgents === 1 ? 0 : rawDepth === Number.POSITIVE_INFINITY ? rawDepth : Math.max(0, Math.floor(Number.isFinite(rawDepth) ? rawDepth : DEFAULT_MAX_DEPTH)),
    maxAgents
  };
}

export interface SocietyResult {
  readonly execution?: JsonObject;
  readonly text: string;
  readonly tree: SocietyTree;
  /**
   * Present ONLY when the run stopped on a bound rather than on success — the engine's termination reason
   * (budget exhausted, max stall rounds, degraded shared memory). The chat surface says this out loud and
   * still returns whatever the members produced.
   */
  readonly stoppedEarly?: string;
  /**
   * True when a society of the tree ran the runtime's own fallback lanes because its planner returned no
   * usable plan (`SocietyRunResult.planSubstituted`). When the root ran them, every one finished, nothing
   * stopped or escalated it, `verifyNode` (when set) failed none of the root's checks and no delegated team failed
   * with nothing covering it (a team that ran its own fallback lanes to the end has not failed), the text is a partial deliverable and `stoppedEarly` is absent. With a team that failed,
   * `stoppedEarly` is the tree's partial reason that names it; otherwise it carries the root's termination reason.
   */
  readonly planSubstituted?: true;
  /** Mesh-bus stats/log when the engine ran with the any→any bus (always on for this route). */
  readonly mesh?: SocietyTreeResult["mesh"];
}

const DEFAULT_ROLES = ["manager", "researcher", "implementer", "critic"] as const;
/** The standing roles a society forms — the STABLE addressable set for `/talk` (Phase G). Instance ids are
 *  ephemeral (a fresh society each turn), so addressing targets roles, not instances. */
export const SOCIETY_ROLES: readonly string[] = DEFAULT_ROLES;

/**
 * Parse `--society-depth <n>` from CLI args (Phase F/perf knob). Lower depth = far fewer sequential model calls
 * (depth 0 ≈ a single team, no sub-society recursion → fast; depth 2 = full arch but several LLM calls before
 * the tree even appears). Returns undefined when absent/invalid (caller keeps its default of 2). Any depth is taken,
 * and `unlimited` is Infinity: the run's member limit and budgets bound how much a deep tree does.
 */
export function resolveSocietyDepth(args: readonly string[]): number | undefined {
  const idx = args.indexOf("--society-depth");
  const raw = idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "unlimited") return Number.POSITIVE_INFINITY;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) {
    return undefined;
  }
  return n;
}
const DEFAULT_STEPS = 16;
/** Enough candidates that the manager's span can overflow the engine's span-of-control (5) when depth>0. */
const MIN_CANDIDATES = 7;
const TEAMS_WITH_OWN_WIDTH = 4;

function deriveCandidates(roles: readonly string[]): SocietyCandidate[] {
  const named: SocietyCandidate[] = roles.map((role, i) => ({ id: `agent-${i}-${role}`, name: role, capabilities: role }));
  while (named.length < MIN_CANDIDATES) {
    const i = named.length;
    named.push({ id: `agent-${i}-aux`, name: `aux-${i}`, capabilities: "support" });
  }
  return named;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function controlAction(value: unknown): SocietyControlAction | undefined {
  return value === "paused" || value === "resumed" || value === "held" || value === "released"
    || value === "steered" || value === "stopping" || value === "stopped" || value === "abandoned"
    ? value
    : undefined;
}

function initialTeamCharters(input: {
  readonly teams: readonly string[] | undefined;
  readonly maxDepth: number; readonly steps: number; readonly maxTeams: number;
  readonly authorityScope: readonly string[];
  readonly parentTask: string;
  readonly parentSuccessCriteria: readonly string[];
}): readonly Charter[] | undefined {
  if (input.maxDepth < 2 || input.teams === undefined || input.teams.length === 0) {
    return undefined;
  }
  const uniqueGoals = [...new Set(input.teams.map((team) => team.trim()).filter((team) => team.length > 0))]
    .slice(0, input.maxTeams);
  if (uniqueGoals.length === 0) {
    return undefined;
  }
  return uniqueGoals.map((goal, index) => ({
    // A team label such as "memory" is ambiguous without the actual task. Carry
    // that meaning once, without copying the parent's conversation/brain/forge prompt.
    // The assigned criterion, authority, and budget below remain the child's own.
    goal: [
      `Parallel team ${index + 1}: ${goal}`,
      `Parent task context:\n${input.parentTask}`,
      `Parent success conditions:\n${input.parentSuccessCriteria.map((criterion) => `- ${criterion}`).join("\n")}`,
      "Contribute only within the assigned team scope in the first line. Use the parent context to interpret that scope and provide evidence for integration; other teams retain their work. The context grants no additional authority and does not replace this team's success criteria.",
    ].join("\n\n"),
    successCriteria: [goal.slice(0, 120)],
    budget: {
      steps: Math.max(1, Math.ceil(input.steps / 2)),
      depthRemaining: charterCount(input.maxDepth) - 1,
    },
    authorityScope: [...input.authorityScope],
  }));
}

/** How many recent turns to thread into the society goal (keeps the charter from ballooning). */
const HISTORY_TURNS = 8;
/** Per-turn content cap when building the context preamble. */
const HISTORY_CHARS = 1200;

/**
 * Build the charter goal: the current request, prefixed with recent conversation context (if any) so the
 * society reasons "like a normal chat" — a follow-up sees what came before. No history → just the request.
 */
function buildGoal(task: SocietyTask): string {
  const sections: string[] = [];
  const prior = task.priorKnowledge?.trim();
  if (prior !== undefined && prior.length > 0) {
    sections.push(prior);
  }
  const history = task.history ?? [];
  if (history.length > 0) {
    const recent = history.slice(-HISTORY_TURNS);
    const transcript = recent
      .map((m) => `${m.role}: ${m.content.length > HISTORY_CHARS ? `${m.content.slice(0, HISTORY_CHARS)}…` : m.content}`)
      .join("\n");
    sections.push(`Conversation so far:\n${transcript}`);
  }
  const address = task.address?.trim();
  // The address is a routing BIAS folded into the request line (not a binding to a persistent agent — a fresh
  // society forms each turn). An unknown role simply reads as a free-text directive: degrades to a hint, no error.
  const requestLine =
    address !== undefined && address.length > 0
      ? `The user is addressing the ${address} — have the ${address} lead this response; other members support. Current request: ${task.text}`
      : `Current request: ${task.text}`;
  const forge = task.forgeGuidance?.trim();
  if (sections.length === 0 && (forge === undefined || forge.length === 0)) {
    return address !== undefined && address.length > 0 ? requestLine : task.text;
  }
  sections.push(requestLine);
  if (forge !== undefined && forge.length > 0) {
    sections.push(forge);
  }
  return sections.join("\n\n");
}

/**
 * Run a task through the real society and stream progress. `emit` receives `SocietyEvent`s live (for the UI);
 * the resolved `SocietyResult` carries the single final answer + the folded tree.
 */
export async function runSociety(task: SocietyTask, opts: SocietyRunOptions, emit: (event: SocietyEvent) => void): Promise<SocietyResult> {
  if (opts.memberCopies === true && !memberCopiesBindings.has(opts)) return runSocietyWithMemberCopies(task, opts, emit); const diagnostics = opts.executionRecorder ?? createSocietyExecutionRecorder(), planLog = opts.planLog ?? createSocietyPlanLog();
  const folded = createSocietyTreeFold(); // folded as it streams: a run keeps one row per member, never every event it sent
  const out = (event: SocietyEvent): void => { folded.apply(event); emit(event); };

  // Resolve the ceiling before seeding the roster: survival selection happens after work, so it cannot
  // enforce --max-agents on the initial formation or the tree's candidate-based expansion.
  const cap = resolveSocietyBudget(opts);
  const seedRoles = opts.roles !== undefined && opts.roles.length > 0 ? opts.roles : [...DEFAULT_ROLES];
  const roles = opts.budget?.maxAgents !== undefined ? seedRoles.slice(0, cap.maxAgents) : seedRoles, seats = Math.max(cap.maxAgents, roles.length); // every named role keeps its seat
  // Named role roster (Phase L1) so the engine staffs DISTINCT members per role. Chat passed none → the core's 3
  // generic roles → keyword mismatch → every subtask collapsed onto the lead. First two roles are required.
  const roleDefs = roles.map((name, i) => ({ name, description: `${name} — contributes its specialty toward the goal`, required: i < 2 }));
  const authorityScope = ["execute", "decompose", "delegate"];
  const charter: Charter = {
    goal: buildGoal(task),
    successCriteria: task.successCriteria !== undefined ? [...task.successCriteria] : [task.text.slice(0, 80)],
    budget: { steps: societyNodeSteps(seats), depthRemaining: charterCount(cap.maxDepth) },
    authorityScope,
  };
  const teamCharters = initialTeamCharters({
    teams: opts.parallelTeams, maxDepth: cap.maxDepth, steps: societyNodeSteps(seats), maxTeams: opts.maxParallelTeams ?? Number.POSITIVE_INFINITY, authorityScope,
    parentTask: task.text, parentSuccessCriteria: charter.successCriteria,
  });
  // Runtime charters retain the context; the tree keeps the concise assigned team title.
  const teamTitles = new Map(teamCharters?.map((team) => [team.goal, team.goal.split("\n")[0]!])); planLog.expect(new Map([...teamTitles].map(([goal, title]) => [goal, title.replace(/^Parallel team \d+: /u, "")])));
  const seededCandidates = deriveCandidates(roles);
  const candidates = opts.budget?.maxAgents !== undefined ? seededCandidates.slice(0, cap.maxAgents) : seededCandidates;
  const runtimeOptions: RunSocietyTreeOptions["runtimeOptions"] = {
    workerProvider: opts.provider,
    // DETERMINISTIC emergence by default (Phase L1, the real "stuck on forming" cure): chat previously fell back
    // to `opts.provider`, forcing ~21 REAL-model role-bidding calls EVERY turn before any work. `runSocietyTree`
    // defaults emergence to the deterministic mock when this is absent — so role assignment becomes instant.
    // Only inject a real emergence provider when a caller explicitly wants LLM-scored staffing.
    ...(opts.emergenceProvider !== undefined ? { emergenceProvider: opts.emergenceProvider } : {}),
    decompositionProvider: opts.decompositionProvider ?? opts.provider,
    roles: roleDefs,
    // In-run evolution + Darwinian survival (Phase L1) — the society re-optimizes roles, flags weak members, and
    // culls/reproduces across waves so it ADJUSTS/GROWS within a run (fleet-proven; governed, reversible).
    societyLearning: {
      enabled: true,
      survivalPressure: { enabled: true, ...(Number.isFinite(seats) ? { carryingCapacity: seats } : {}), selection: { atRiskBelow: 0.4, cullAtRisk: true } },
    },
    // Chat-appropriate backstop: a stalled subtask fails in 60s, not the 180s global default.
    termination: { perSubtaskMs: opts.perSubtaskMs ?? 60_000, ...societyNodeTermination(seats), ...societyNodeClock(opts) },
    // Nothing in the CLI resumes a society run, so each node keeps its work queue in memory: no file under
    // .omega/societies to write, lock or prune per subtask, and none left behind when a run fails.
    durableDispatch: { inMemory: true },
    // Members ask each other (ask_member) by default in chat; no peer review rounds run (core's maxPeerRounds 0).
    askMember: opts.askMember ?? true,
    // Bounded parallel waves — the shared core fan-out contract (same source as the direct delegate
    // tool): low enough that a rate-limited member path is not amplified, high enough that
    // independent subtasks overlap; an explicit caller value always wins.
    maxConcurrentSubtasks: opts.maxConcurrentSubtasks ?? resolveSocietyFanOutConcurrency(process.env), ...societyRunWideLimiter(opts, cap.maxAgents),
    // Core's default: above width 1 a planner's chain needs its reason, or the fallback lanes run and the answer says why.
    ...(opts.requireChainReason !== undefined ? { requireChainReason: opts.requireChainReason } : {}),
    ...(opts.capabilityPlane !== undefined ? { capabilityPlane: opts.capabilityPlane } : {}),
    ...(opts.memberApproval !== undefined ? { memberApproval: opts.memberApproval } : {}), ...memberCopiesRuntimeOptionsOf(opts),
    ...(opts.workerExecutor !== undefined
      ? {
          workerExecutor: async (input) => opts.workerExecutor!({
            ...input,
            onToolResult: (result) => {
              out({ kind: "agent.tool", nodeId: input.societyId, agentId: input.assignee,
                toolName: result.name, ok: result.ok,
                executed: result.metadata?.["runtimeToolCallBudgetDenied"] !== true
                  && result.metadata?.["runtimeFinalizationToolCallDenied"] !== true
                  && result.metadata?.["runtimeToolDenied"] !== true
                  && result.metadata?.["providerToolResultMediaDenied"] !== true
                  && result.metadata?.["preActionDenied"] !== true && result.metadata?.["runtimeNotRun"] === undefined,
                at: Date.now() });
            },
            meshInbox: [
              task.priorKnowledge !== undefined ? `SHARED BRAIN PRIORS:\n${task.priorKnowledge}` : "",
              input.meshInbox,
            ].filter((part) => part.trim().length > 0).join("\n\n"),
          }),
        }
      : {}),
  };

  const seen = new Set<string>();
  let rootNodeId: string | undefined;

  const ensurePlan = (event: SocietyTreeStreamEvent): void => {
    const parentId = str(event.metadata?.["parentId"]);
    if (rootNodeId === undefined) {
      rootNodeId = parentId ?? event.nodeId;
    }
    if (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId);
      out({ kind: "plan", nodeId: parentId, title: task.text, at: Date.now() });
    }
    if (seen.has(event.nodeId)) { return; }
    seen.add(event.nodeId);
    const isRoot = event.nodeId === rootNodeId;
    const nodeGoal = str(event.metadata?.["goal"]);
    const title = isRoot ? task.text : ((nodeGoal !== undefined ? teamTitles.get(nodeGoal) ?? nodeGoal : undefined)
      ?? str(event.metadata?.["objective"]) ?? `subtask ${seen.size - 1}`);
    // `at` = wall-clock stamp so the UI can show live per-agent + society-total elapsed (RAPID-R6 "society deeper").
    out({
      kind: "plan",
      nodeId: event.nodeId,
      ...(parentId !== undefined ? { parentId } : {}),
      title,
      at: Date.now(),
    });
  };

  const onEvent = (event: SocietyTreeStreamEvent): void => {
    opts.onStreamEvent?.(event);
    ensurePlan(event);
    // Child-node delegation shares this event kind but has no memberId. Keep its plan above,
    // without inventing a running member that can never receive a member completion event.
    const memberId = str(event.metadata?.["memberId"]);
    if (event.kind === "agent.task.delegated" && memberId !== undefined) {
      const objective = str(event.metadata?.["objective"]);
      const label = roleOfMemberLabel(memberId) ?? memberId;
      out({ kind: "agent.start", nodeId: event.nodeId, agentId: memberId, label, ...(objective !== undefined ? { task: objective } : {}), at: Date.now() });
    } else if (event.kind === "agent.task.progress" && memberId !== undefined) {
      // Phase M: live mid-task narration — a member streamed a chunk of work.
      const text = str(event.metadata?.["text"]);
      if (text !== undefined) {
        out({ kind: "agent.delta", nodeId: event.nodeId, agentId: memberId, text });
      }
    } else if (event.kind === "agent.task.completed" && memberId !== undefined) {
      const summary = str(event.metadata?.["summary"]);
      out({ kind: "agent.end", nodeId: event.nodeId, agentId: memberId, ok: event.metadata?.["ok"] !== false, ...(summary !== undefined ? { summary } : {}), at: Date.now() });
    } else if (event.kind === "agent.control") {
      const action = controlAction(event.metadata?.["action"]);
      const metadata = event.metadata ?? {};
      const actor = str(Object.hasOwn(metadata, "actor") ? metadata["actor"] : undefined);
      const scope = str(Object.hasOwn(metadata, "scope") ? metadata["scope"] : undefined);
      const rawReason = event.metadata?.["reason"];
      const reason = typeof rawReason === "string" ? rawReason : undefined;
      if (action !== undefined && actor !== undefined && scope !== undefined && reason !== undefined) {
        const taskId = str(event.metadata?.["taskId"]);
        out({ kind: "agent.control", nodeId: event.nodeId, action, actor, scope,
          ...(taskId === undefined ? {} : { taskId }), reason, at: Date.now() });
      }
    } else if (event.kind === "agent.mesh.message") {
      // A member DM'd a peer — surface it live so the panel can show the cooperation happening.
      const from = str(event.metadata?.["from"]);
      const to = str(event.metadata?.["to"]);
      const content = str(event.metadata?.["content"]);
      if (from !== undefined && to !== undefined && content !== undefined) {
        out({ kind: "mesh", from, to, content, ...(event.metadata?.["crossNode"] === true ? { crossNode: true } : {}), at: Date.now() });
      }
    }
  };

  // The nodes a verifyNode check failed (a verdict that is not ok, or a check that threw). The tree folds a
  // failed check into the node's result without saying so; this tells a substituted root's verdict apart.
  const verifyFailedNodeIds = new Set<string>();
  const verifyNode: RunSocietyTreeOptions["verifyNode"] = opts.verifyNode === undefined ? undefined : async (input) => {
    try {
      const verdict = await opts.verifyNode!(input);
      if (!verdict.ok) verifyFailedNodeIds.add(input.nodeId);
      return verdict;
    } catch (error) {
      verifyFailedNodeIds.add(input.nodeId);
      throw error;
    }
  };

  const treeOptions: RunSocietyTreeOptions = {
    runtimeOptions, ...societyTreeSeatsOf(cap.maxAgents, teamCharters?.length ?? 0),
    ...(opts.maxWallClockMs !== undefined ? { maxWallClockMs: opts.maxWallClockMs } : {}),
    onEvent,
    // Any→any cross-node member messaging. A flat single-node society has no cross-node peers, so
    // this only carries messages once sub-societies exist — enabling it is free for simple runs.
    mesh: { enabled: true },
    ...(teamCharters !== undefined ? { initialSubSocietyCharters: teamCharters } : {}),
    ...(verifyNode !== undefined ? { verifyNode: async (input) => reportSocietyCheck(out, input.nodeId, await verifyNode(input)) } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.getWorkBlockReason !== undefined ? { getWorkBlockReason: opts.getWorkBlockReason } : {}),
    ...(opts.control !== undefined ? { control: opts.control } : {}),
    ...(opts.beforeNode !== undefined ? { beforeNode: opts.beforeNode } : {}),
    ...(opts.afterNode !== undefined ? { afterNode: opts.afterNode } : {}),
    ...(opts.beforeMemberTask !== undefined ? { beforeMemberTask: opts.beforeMemberTask } : {}),
    ...(opts.afterMemberTask !== undefined ? { afterMemberTask: opts.afterMemberTask } : {}), ...memberCopiesTreeOptionsOf(opts)
  };
  const result = await runSocietyTree(charter, candidates, { quorum: 1 }, { ...treeOptions, onNodeDiagnostic: (input) => { diagnostics.observe(input); planLog.observe(input); } });
  diagnostics.observeTree(result); memberCopiesBindings.get(opts)?.observe(result);

  const finalText = presentSocietyFinalAnswer(result.rootResult.mergedArtifact);
  const planSubstituted = treePlanSubstituted(result.rootResult);
  // The root ran the runtime's own fallback lanes and they all finished: a partial deliverable, not an early
  // stop, unless the tree stopped or escalated it ("failed" is the only other reason a node gives), a verifyNode
  // check of the root failed (the verifier's verdict) or a delegated team failed uncovered (one that ran its own fallback lanes to the end has not), which stopReason names.
  const root = result.rootResult.runResult, failedTeams = uncoveredTeamsReason(withPlanFailures(result.rootResult), teamCharters?.length ?? 0, (child) => teamFinishedOnFallbackLanes(result.rootResult.subResults.get(child.nodeId), child.nodeId, verifyFailedNodeIds));
  const rootPlanFailure = plannerCallFailure(root), fallbackFinished = !result.rootResult.succeeded && root.planSubstituted === true && rootPlanFailure === undefined
    && root.terminatedBy === undefined && result.rootResult.terminationReason === "failed"
    && !verifyFailedNodeIds.has(result.rootNode.id)
    && (root.subtaskExecution ?? []).length > 0 && (root.subtaskExecution ?? []).every((lane) => lane.state === "done");
  const substitutedButFinished = fallbackFinished && failedTeams === undefined, stopReason = (fallbackFinished ? failedTeams : undefined) ?? societyPlanFailureReason(result.rootResult, rootPlanFailure, failedTeams) ?? result.rootResult.terminationReason;
  out({ kind: "rollup", nodeId: result.rootNode.id, summary: result.rootResult.succeeded ? "assembled" : substitutedButFinished ? "assembled from the fallback lanes" : stopReason });
  out({ kind: "final", text: finalText });

  return {
    execution: diagnostics.snapshot(result.rootResult.succeeded || substitutedButFinished ? "returned" : "failed"),
    text: finalText,
    tree: folded.snapshot(),
    // DEFECT B — an early stop must be REPORTABLE, not invisible. The engine already knows why it
    // stopped (budget, stall rounds, degraded memory); this carries that up to the chat surface so the
    // reply can say so instead of silently returning a partial (or nothing).
    ...(result.rootResult.succeeded || substitutedButFinished
      ? {}
      : { stoppedEarly: stopReason ?? "the society stopped before completing", ...unfinishedOf(planLog, result.rootResult) }),
    ...(planSubstituted ? { planSubstituted: true as const, ...(treeChainWithoutReason(result.rootResult) ? { chainWithoutReason: true as const } : {}) } : {}),
    ...(result.mesh !== undefined ? { mesh: result.mesh } : {})
  };
}

/** True when the root society or any society under it ran the runtime's own fallback lanes. */
function treePlanSubstituted(node: NodeResult): boolean {
  return node.runResult.planSubstituted === true || [...node.subResults.values()].some(treePlanSubstituted);
}

/**
 * The tree's partial reason for the delegated teams that failed with nothing covering them, in the tree's own words:
 * `partial: <k> of <n> delegated child teams failed: <id> ("<goal>": <its reason>), ...`, at most five listed. Undefined
 * when every delegated team succeeded, is covered, or is `finished` (ran its own fallback lanes to the end).
 */
function uncoveredTeamsReason(failedChildren: NodeResult["failedChildren"], delegated: number, finished: (child: NodeResult["failedChildren"][number]) => boolean = () => false): string | undefined {
  const uncovered = failedChildren.filter((child) => child.coveredBy === undefined && !finished(child));
  if (uncovered.length === 0) return undefined;
  const listed = uncovered.slice(0, 5).map((child) =>
    `${child.nodeId} (${JSON.stringify(clipLine(child.goal, 80))}: ${clipLine(child.terminationReason, 120)})`);
  const more = uncovered.length > listed.length ? `, and ${uncovered.length - listed.length} more` : "";
  return `partial: ${uncovered.length} of ${delegated} delegated child team${delegated === 1 ? "" : "s"} failed: ${listed.join(", ")}${more}`;
}

/** The text on one line, cut to `max` characters with "..." at the end when it is longer. */
function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

/**
 * True when a delegated team ran the runtime's own fallback lanes to the end, judged as runSociety judges the root: its
 * planner returned no usable plan, nothing stopped or escalated it, no verifyNode check of it failed, every lane is done,
 * and each of its own delegated teams that failed is covered or finished the same way. The tree calls such a team failed
 * only because a run on fallback lanes never completes; its work is in the answer, whose note says that no plan ran.
 */
function teamFinishedOnFallbackLanes(team: NodeResult | undefined, nodeId: string, verifyFailed: ReadonlySet<string>): boolean {
  if (team === undefined) return false;
  const run = team.runResult, lanes = run.subtaskExecution ?? [];
  return !team.succeeded && run.planSubstituted === true && plannerCallFailure(run) === undefined && run.terminatedBy === undefined && team.terminationReason === "failed"
    && !verifyFailed.has(nodeId) && lanes.length > 0 && lanes.every((lane) => lane.state === "done")
    && team.failedChildren.every((child) => child.coveredBy !== undefined
      || teamFinishedOnFallbackLanes(team.subResults.get(child.nodeId), child.nodeId, verifyFailed));
}

/** `requireChainReason`, merged into the `SocietyRunOptions` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunOptions {
  /**
   * Whether a planner's chain (each subtask waiting on the one before it) needs its one-sentence reason, as core's
   * `requireChainReason`. Default on above a `maxConcurrentSubtasks` of 1 (core's default; chat's width is 4 unless
   * `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` says otherwise): the planner is asked for the reason, and a chain without one
   * is not used: that team runs the runtime's fallback lanes, the turn is not failed for it, and the result says so
   * (`planSubstituted`, `chainWithoutReason`). `false` runs such a chain as planned.
   */
  readonly requireChainReason?: SocietyRuntimeOptions["requireChainReason"];
}

/** `chainWithoutReason`, merged into the `SocietyResult` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyResult {
  /**
   * With `planSubstituted`: true when a team ran the fallback lanes because its planner gave a chain without its reason
   * (core's `chain-without-reason` diagnostic, `requireChainReason`). The fixed-society turn then adds
   * `SOCIETY_CHAIN_WITHOUT_REASON_NOTE` to its answer.
   */
  readonly chainWithoutReason?: true;
}

/** True when the root society or any society under it refused its planner's chain for want of its reason. */
function treeChainWithoutReason(node: NodeResult): boolean {
  return (node.runResult.decompositionDiagnostics ?? []).some((diagnostic) => diagnostic.code === "chain-without-reason")
    || [...node.subResults.values()].some(treeChainWithoutReason);
}

/** The opt-in member-copies fields, merged into the `SocietyRunOptions` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunOptions {
  /**
   * Opt-in, OFF by default: members work in their own copies of the workspace (`omega society run --member-copies`,
   * the chat's `memberCopies` society setting). The run works in a staging copy, `.omega/society-copies/<runId>/root`,
   * never in `workspaceRoot`; core gives each member of a wave of two or more its own copy and merges the copies into the
   * staging copy; each `parallelTeams` child works in its own copy under `teams/<childId>`. At the end ONE approval card
   * (`confirmMemberCopies`) shows the diff and any conflicts; only an approval applies the staged files. Unset or
   * `false`: every option, tool and output is as without this field.
   */
  readonly memberCopies?: boolean;
  /** With `memberCopies`: the integrating step's mode (core's `integratorMode`). Default `"rewrite"`. */
  readonly integratorMode?: SocietyMemberCopiesIntegratorMode;
  /** With `memberCopies`: the user's tree. Default the process's working directory. */
  readonly workspaceRoot?: string;
  /** With `memberCopies`: the run's id, the folder name under `.omega/society-copies`. Default a fresh one. */
  readonly memberCopiesRunId?: string;
  /**
   * With `memberCopies`: shows the one approval card (the kind file edits use) and answers whether to apply. Absent:
   * nobody can approve, so nothing is applied and the staging copy is kept.
   */
  readonly confirmMemberCopies?: (request: ChatConfirmRequest) => Promise<boolean>;
}

/** `memberCopies`, merged into the `SocietyResult` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyResult {
  /** With `memberCopies`: what reached the user's tree, the conflicts, what was kept, and the one status line. */
  readonly memberCopies?: SocietyMemberCopiesOutcome;
}

/** A member-copies run's copies and the tree result it reads its reports from, by the options of the inner run. */
const memberCopiesBindings = new WeakMap<SocietyRunOptions, { readonly copies: SocietyMemberCopiesRun; observe(result: SocietyTreeResult): void }>();

/** With member copies: the staging work directory, the members' folder, the width and the integrating step for core. */
function memberCopiesRuntimeOptionsOf(opts: SocietyRunOptions): Partial<SocietyRuntimeOptions> {
  const binding = memberCopiesBindings.get(opts);
  if (binding === undefined) return {};
  return binding.copies.runtimeOptions({
    maxConcurrentSubtasks: opts.maxConcurrentSubtasks ?? resolveSocietyFanOutConcurrency(process.env),
    ...(opts.integratorMode !== undefined ? { integratorMode: opts.integratorMode } : {}),
  });
}

/** With member copies: each child team in its own folder, and the caller's node boundaries kept. */
function memberCopiesTreeOptionsOf(opts: SocietyRunOptions): Partial<RunSocietyTreeOptions> {
  const binding = memberCopiesBindings.get(opts);
  if (binding === undefined) return {};
  const { copies } = binding;
  return {
    beforeNode: async (input) => { await copies.nodeStarted(input); await opts.beforeNode?.(input); },
    afterNode: async (input) => { copies.nodeSettled(input); await opts.afterNode?.(input); },
    nodeWorkDirectory: (input) => copies.nodeWorkDirectory(input),
  };
}

/**
 * `runSociety` with `memberCopies`: starts the staging copy, runs the society in it, then shows the one approval card
 * and applies or keeps; `memberCopies.status` is the status line, which the caller ends its answer with
 * (`withSocietyMemberCopiesStatus`). On an error nothing is applied, and the error's
 * message ends with the status line that says what stayed (`memberCopies` on the error has the outcome).
 */
async function runSocietyWithMemberCopies(task: SocietyTask, opts: SocietyRunOptions, emit: (event: SocietyEvent) => void): Promise<SocietyResult> {
  const copies = await startSocietyMemberCopies({
    workspaceRoot: opts.workspaceRoot ?? process.cwd(),
    ...(opts.memberCopiesRunId !== undefined ? { runId: opts.memberCopiesRunId } : {}), ...(opts.memberCopiesDirectory !== undefined ? { copiesDirectory: opts.memberCopiesDirectory } : {}), ...(opts.memberCopiesLimits !== undefined ? { limits: opts.memberCopiesLimits } : {}),
  }).catch((error: unknown) => {
    throw new Error(`member copies could not copy the workspace, so the society did not run and nothing changed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });
  let tree: SocietyTreeResult | undefined;
  const inner: SocietyRunOptions = { ...opts };
  memberCopiesBindings.set(inner, { copies, observe: (result) => { tree = result; } });
  let result: SocietyResult;
  try {
    result = await runSociety(task, inner, emit);
  } catch (error) {
    const outcome = await copies.abandon(error);
    if (error instanceof Error) {
      Object.assign(error, { memberCopies: outcome });
      error.message = `${error.message} ${outcome.status}`;
    }
    throw error;
  }
  let outcome: SocietyMemberCopiesOutcome;
  try {
    outcome = await copies.settle({
      reports: tree !== undefined ? societyTreeWorkDirectoryReports(tree.rootResult) : [],
      ...(opts.confirmMemberCopies !== undefined ? { confirm: opts.confirmMemberCopies } : {}),
    });
  } catch (error) {
    // The diff or the apply failed (the staged copy over core's copy limits, for example): nothing more is applied, and
    // the status line says what stayed.
    outcome = await copies.abandon(error);
  }
  return { ...result, memberCopies: outcome };
}

// Imports for the opt-in member copies, at the end so the lines above do not move.
import type { ChatConfirmRequest } from "../chat/types.js";
import { societyTreeWorkDirectoryReports, startSocietyMemberCopies, type SocietyMemberCopiesIntegratorMode, type SocietyMemberCopiesLimits, type SocietyMemberCopiesOutcome, type SocietyMemberCopiesRun } from "./member-copies.js";

/**
 * The members one team of the society tree seats by default: core's spanOfControl default (society-tree.ts). A larger
 * `budget.maxAgents` seats that many (`societyTreeSeatsOf`); unlimited seats any number.
 */
export const SOCIETY_TREE_SEATS = 5;

/**
 * A node's subtask runs (its charter's steps): 16 up to the default 5 members, then 16 for every 5 members (rounded
 * up); with unlimited members, no per-node cap, so the run's budgets and time limit bound it.
 */
export function societyNodeSteps(maxAgents: number): number {
  if (!Number.isFinite(maxAgents)) return Number.MAX_SAFE_INTEGER;
  return Math.max(DEFAULT_STEPS, Math.ceil((DEFAULT_STEPS * maxAgents) / DEFAULT_MAX_AGENTS));
}

/** A count for a charter (a safe whole number): unlimited is the largest one. */
function charterCount(count: number): number {
  return Number.isFinite(count) ? count : Number.MAX_SAFE_INTEGER;
}

/** The tree's seats per team and child teams at once: the default 5, or more when `maxAgents` or the seeded teams need more. */
function societyTreeSeatsOf(maxAgents: number, seededTeams: number): Partial<RunSocietyTreeOptions> {
  const seats = Math.max(maxAgents, seededTeams);
  return seats > SOCIETY_TREE_SEATS ? { spanOfControl: seats } : {};
}

/** Parallel team seeds, merged into the `SocietyRunOptions` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunOptions {
  /** The most `parallelTeams` seeded as child teams: any whole number. Unset, every named team is seeded; past 4 they share the calls at once that 4 teams have. */
  readonly maxParallelTeams?: number;
}

// Imports for the run-wide member limit, here so the lines above do not move.
import { createSocietyRunLimiter, DEFAULT_SOCIETY_WORKER_MAX_WALL_CLOCK_MS, OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV } from "@omega/core";

/** Core's `termination.maxMessages` default: the messages one team's room may deliver. */
const SOCIETY_NODE_MESSAGES = 1000;

/**
 * A team's run limits past the default 5 members: its subtask runs and rounds (`societyNodeSteps`) and the messages its
 * room may deliver (1000 for every 5 members, rounded up) grow with `maxAgents`; with unlimited members none caps a
 * team, so the run's budgets and time limit bound it. At 5 members or fewer, core's defaults, as before.
 */
export function societyNodeTermination(maxAgents: number): NonNullable<SocietyRuntimeOptions["termination"]> {
  const steps = societyNodeSteps(maxAgents);
  if (steps <= DEFAULT_STEPS) return {};
  const maxMessages = Number.isFinite(maxAgents)
    ? Math.max(SOCIETY_NODE_MESSAGES, Math.ceil((SOCIETY_NODE_MESSAGES * maxAgents) / DEFAULT_MAX_AGENTS))
    : Number.MAX_SAFE_INTEGER;
  return { maxSubtaskRuns: steps, maxRounds: steps, maxMessages };
}

/**
 * The run-wide member limit (core `createSocietyRunLimiter`), only when the width was set on purpose: a caller's
 * `maxConcurrentSubtasks` (`--max-concurrent-subtasks`), `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY`, unlimited members, or more
 * than 4 seeded teams. Then at most that many model calls run at once across every team (their planning included) and
 * every society a member starts. Otherwise each team runs its own width at once, as before. Up to 4 teams have a width
 * each (4 x 4 = 16 calls at once by default), so a run of more teams, with no width set, shares that same total: it is
 * never slower than 4 teams were, and never sends more at once.
 */
function societyRunWideLimiter(opts: SocietyRunOptions, maxAgents: number): Partial<SocietyRuntimeOptions> {
  const width = opts.maxConcurrentSubtasks ?? resolveSocietyFanOutConcurrency(process.env);
  const explicit = opts.maxConcurrentSubtasks !== undefined ||
    (process.env[OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV] ?? "").trim().length > 0 ||
    !Number.isFinite(maxAgents);
  if (explicit) return { runLimiter: createSocietyRunLimiter(width) };
  if ((opts.maxParallelTeams ?? opts.parallelTeams?.length ?? 0) <= TEAMS_WITH_OWN_WIDTH) return {};
  return { runLimiter: createSocietyRunLimiter(TEAMS_WITH_OWN_WIDTH * width) };
}
/**
 * One team's clock when the run was given more time than core's default for a society with a worker (30 minutes): the
 * run's, so a team that waited for its turn is not stopped by a default while the run still has time. The tree's own
 * deadline still ends every team when the run's time is up.
 */
function societyNodeClock(opts: SocietyRunOptions): { readonly maxWallClockMs?: number } {
  return (opts.maxWallClockMs ?? 0) > DEFAULT_SOCIETY_WORKER_MAX_WALL_CLOCK_MS ? { maxWallClockMs: opts.maxWallClockMs! } : {};
}
/** Why a team has no plan of its own when its planning call failed, else undefined. */
function plannerCallFailure(run: NodeResult["runResult"]): string | undefined {
  return societyPlanningFailure(run);
}
/** The root's failed teams, each with its planning call's failure as its reason when that is why it has no plan. */
function withPlanFailures(root: NodeResult): NodeResult["failedChildren"] {
  return root.failedChildren.map((child) => {
    const team = root.subResults.get(child.nodeId);
    const failure = team === undefined || team.runResult.terminatedBy !== undefined ? undefined : plannerCallFailure(team.runResult);
    return failure === undefined ? child : { ...child, terminationReason: failure };
  });
}
/** What a run says when a planning call failed and no bound stopped it: the root's own failure, or the teams' by name. */
function societyPlanFailureReason(root: NodeResult, rootFailure: string | undefined, failedTeams: string | undefined): string | undefined {
  if (root.succeeded || root.runResult.terminatedBy !== undefined) return undefined;
  if (rootFailure !== undefined) return failedTeams === undefined ? `no plan was made: ${rootFailure}` : `no plan was made: ${rootFailure}; ${failedTeams}`;
  const teams = [...root.subResults.values()].some((team) => plannerCallFailure(team.runResult) !== undefined);
  return teams ? failedTeams : undefined;
}


/** The member time limit, merged into the `SocietyRunOptions` declared above (declared here so the lines above do not move). */
export interface SocietyRunOptions {
  /**
   * How long one member may work before it fails, in milliseconds. Default 60 s, chat's backstop for a stalled member;
   * `omega society run` passes `--member-timeout`, else its `--max-seconds`, so a long run's members get its time.
   */
  readonly perSubtaskMs?: number;
}

/** Where the copies go and how large a workspace they take, merged into the `SocietyRunOptions` declared above. */
export interface SocietyRunOptions {
  /** With `memberCopies`: the folder the run's copies are made under. Default `.omega/society-copies` in the workspace. */
  readonly memberCopiesDirectory?: string;
  /** With `memberCopies`: the most files and bytes a workspace may hold to be copied (core's defaults otherwise). */
  readonly memberCopiesLimits?: SocietyMemberCopiesLimits;
}
/** The plan log and the undone parts, merged into the types declared above (declared here so the lines above do not move). */
export interface SocietyRunOptions {
  /** Records each society's plan and what became of it, for a caller that must report a run that throws. Default: the run's own. */
  readonly planLog?: SocietyPlanLog;
}
export interface SocietyResult {
  /** With `stoppedEarly`: the parts of the request the run did not finish, by name, each with its reason. */
  readonly unfinished?: readonly SocietyUnfinishedPart[];
}
/** The run's undone parts; a failed team another one covered is left out, and so is an empty list. */
function unfinishedOf(log: SocietyPlanLog, root: NodeResult): { readonly unfinished?: readonly SocietyUnfinishedPart[] } {
  const covered = new Set(root.failedChildren.flatMap((child) => (child.coveredBy !== undefined ? [child.nodeId] : [])));
  const unfinished = log.unfinished(covered);
  return unfinished.length > 0 ? { unfinished } : {};
}
// Imported last (imports are hoisted) so the lines above do not move.
import { createSocietyPlanLog, societyPlanningFailure, type SocietyPlanLog, type SocietyUnfinishedPart } from "./unfinished-parts.js";
