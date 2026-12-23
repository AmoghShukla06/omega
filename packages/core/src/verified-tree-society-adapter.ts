/**
 * verified-tree-society-adapter.ts — make verified decomposition SOCIETY-ACCESSIBLE in practice.
 *
 * `verified-task-tree` leaves `solve`/`decompose` as injected ports so the protocol stays neutral. This adapter
 * binds the `solve` port to a real worker: `agentNodeSolver` dispatches a node to a single live agent (`runAgent`)
 * — the "one member works a node" granularity of the owner's vision (the tree divides the aim; each member / team /
 * sub-society works a node; verified work composes upward). Because `runVerifiedTaskTree` already threads a failed
 * certificate's evidence back as `ctx.feedback` to the next solve attempt, a feedback-consuming solver gets the
 * localized-repair loop for free: attempt N is rejected by the executed gate → the gate's RAW evidence becomes the
 * agent's instruction for attempt N+1 → it repairs the specific failing part.
 *
 * THE DELIVERABLE BRIDGE (the load-bearing contract): a node's certifier (e.g. `executedRealityCertifier`) verifies
 * a DELIVERABLE the executed check can read — typically a FILE at a path. `runAgent` returns TEXT. So the solver
 * must turn the agent's run into the node output the certifier expects. `deliverableFrom` is that bridge and it is
 * REQUIRED to agree with the certifier's `deliverableContextOf`: if the certifier reads a file path, `deliverableFrom`
 * must return an object carrying that path — either the path the agent itself wrote to (give it file/bash tools and
 * tell it the path), or a path `deliverableFrom` writes the agent's text to. Get this wrong and every node certifies
 * INSUFFICIENT (fail-closed: nothing to check), so nothing ever verifies. The default returns only `{ text }`, which
 * is correct ONLY for a certifier that checks the text directly (no file).
 */
import type { JsonValue, ModelProvider } from "./types.js";
import type { RunOutput } from "./types.js";
import {
  runVerifiedTaskTree,
  type TaskNode, type NodeSolver, type SolveResult, type NodeCertifier, type NodeDecomposer,
  type DecomposeResult, type ChildComposer, type TreeEvent, type TreeResult,
  type CertVerdict, type TaskTreeMutation, type TaskTreePortContext,
} from "./verified-task-tree.js";
import { InMemoryVerifiedTreeMemory, type VerifiedTreeMemory } from "./verified-tree-memory.js";
import { runSociety, type SocietyRunResult, type SocietyRuntimeOptions } from "./society-runtime.js";
import type { SocietyCandidate } from "./society-emergence.js";
import { ownField } from "./own-fields.js";
import { runAgent, type OmegaAgent, type DefineAgentOptions, type RunAgentOptions, type OmegaRunValue } from "./framework.js";

/** The context the tree hands a solver: already-verified siblings (collaboration) + prior-attempt feedback (repair). */
export interface SolveContext {
  readonly feedback?: string;
  readonly siblings: readonly TaskNode[];
  /** The tree's port signal (`runVerifiedTaskTree` passes it); the solvers below hand it to their model calls. */
  readonly signal?: AbortSignal;
}

export interface AgentNodeSolverOptions {
  /**
   * Build the agent that solves this node. Inject node.goal (and, when you want static repair guidance,
   * ctx.feedback) into its instructions. The agent may be given file/bash tools so it WRITES its deliverable.
   */
  readonly agentOf: (node: TaskNode, ctx: SolveContext) => OmegaAgent | DefineAgentOptions;
  /**
   * The input passed to `runAgent`. Default: the node goal, with the prior certificate's executed evidence appended
   * as an explicit repair instruction when present (this is the §11 localized-repair loop — fix from real evidence,
   * do not re-assert done).
   */
  readonly inputOf?: (node: TaskNode, ctx: SolveContext) => OmegaRunValue;
  /** Options forwarded to `runAgent` (providers, etc.). */
  readonly runAgentOptions?: RunAgentOptions;
  /**
   * THE DELIVERABLE BRIDGE — map the agent's RunOutput to the node output the certifier will check. MUST agree with
   * the certifier's `deliverableContextOf` (see file header). Default: `{ text: <final text> }` (text-only certifier).
   */
  readonly deliverableFrom?: (output: RunOutput, node: TaskNode, ctx: SolveContext) => JsonValue;
}

/** One signal that aborts when either does; undefined when neither is given. */
function combinedSignal(own: AbortSignal | undefined, tree: AbortSignal | undefined): AbortSignal | undefined {
  if (own === undefined) return tree;
  if (tree === undefined || tree === own) return own;
  return AbortSignal.any([own, tree]);
}

/** Extract the agent's final answer text from a RunOutput (string content, or concatenated text parts). */
export function finalText(output: RunOutput): string {
  const c = output.content;
  if (typeof c === "string") return c;
  return c
    .map((part) => (typeof part === "string" ? part : typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .join("");
}

/**
 * Summarize the node's ALREADY-VERIFIED siblings so a node can BUILD ON their proven work — tree-level
 * collaboration (the owner's "the tree divides the aim, members collaborate"). Only verified siblings with an
 * output are surfaced (a node never builds on unverified/abandoned work). Empty when there are none. NOTE: with
 * `concurrency > 1` siblings are solved in parallel, so a node sees whatever happens to be verified WHEN IT READS —
 * for a decomposition where node B genuinely DEPENDS on node A's result, run that level at `concurrency: 1` so the
 * ordering is deterministic (each later node sees all earlier verified siblings). Deeper any-to-any mesh chatter
 * mid-solve is the SUB-SOCIETY layer (a node solved by `runSociety` + the mesh bus), not the tree's concern.
 */
export function collaborationDigest(siblings: readonly TaskNode[]): string {
  const verified = siblings.filter((s) => s.status === "verified" && s.output !== undefined);
  if (verified.length === 0) return "";
  const lines = verified.map((s) => `- ${s.goal}: ${JSON.stringify(s.output).slice(0, 400)}`);
  return `\n\nALREADY-VERIFIED sibling results you may BUILD ON (do not redo them; use them):\n${lines.join("\n")}`;
}

const defaultInput = (node: TaskNode, ctx: SolveContext): OmegaRunValue => {
  const collaboration = collaborationDigest(ctx.siblings);
  const repair = ctx.feedback !== undefined && ctx.feedback.length > 0
    ? `\n\nYOUR PREVIOUS ATTEMPT WAS REJECTED by an independent check that executed against your deliverable. Do NOT re-assert it is done. REASON from this exact executed evidence and fix the SPECIFIC problem it names:\n${ctx.feedback}`
    : "";
  return `${node.goal}${collaboration}${repair}`;
};

/**
 * Build a {@link NodeSolver} that dispatches each node to a single live agent via {@link runAgent}. Pass this as
 * `options.solve` to `runVerifiedTaskTree`. The SAME node-tree traversal now runs on a real agent per node, with
 * proof-gated progression and the repair loop — society access at member granularity. (Team / sub-society
 * granularity is the same wiring over `runSociety`; build it only once this single-member loop is proven.)
 */
export function agentNodeSolver(opts: AgentNodeSolverOptions): NodeSolver {
  const inputOf = opts.inputOf ?? defaultInput;
  const deliverableFrom = opts.deliverableFrom ?? ((output: RunOutput): JsonValue => ({ text: finalText(output) }));
  return async (node: TaskNode, ctx: SolveContext): Promise<SolveResult> => {
    const agentLike = opts.agentOf(node, ctx);
    // The tree's signal stops the agent run too; a `run.signal` of your own in runAgentOptions still applies.
    const callerRun = opts.runAgentOptions?.run;
    const signal = combinedSignal(callerRun?.signal, ctx.signal);
    // The node input (default or `inputOf`) is tree-authored, so it is not the user's reply to a proposal in the history.
    const metadata = { ...(callerRun !== undefined ? ownField(callerRun, "metadata") ?? {} : {}), omegaInputContinuation: "orchestration" };
    const runOptions: RunAgentOptions = {
      ...opts.runAgentOptions, run: { ...callerRun, metadata, ...(signal !== undefined ? { signal } : {}) }
    };
    const output = await runAgent(agentLike, inputOf(node, ctx), runOptions);
    return {
      output: deliverableFrom(output, node, ctx), claim: finalText(output).slice(0, 500),
      ...(output.usage !== undefined ? { usage: output.usage } : {}),
    };
  };
}

// ---------------------------------------------------------------------------
// Society granularity — a node solved by a whole SUB-SOCIETY/TEAM (not one member). "given to the society."
// ---------------------------------------------------------------------------

export interface SubSocietyNodeSolverOptions {
  /** The candidate members/roles that form the sub-society for THIS node. */
  readonly candidatesFor: (node: TaskNode, ctx: SolveContext) => readonly SocietyCandidate[];
  /** Forwarded to `runSociety` (workerProvider, workerExecutor, termination, mesh, …). */
  readonly runtimeOptions?: SocietyRuntimeOptions;
  readonly policy?: { readonly quorum?: number; readonly tenantId?: string; readonly societyId?: string };
  /** The goal handed to the sub-society. Default: node.goal + verified-sibling collaboration + prior-attempt repair. */
  readonly goalOf?: (node: TaskNode, ctx: SolveContext) => string;
  /** Map the society's run result → the node output the certifier checks. Default: `{ artifact, status }`. */
  readonly deliverableFrom?: (result: SocietyRunResult, node: TaskNode, ctx: SolveContext) => JsonValue;
  /** Seam for tests: the runSociety implementation (defaults to the real one — non-orphan in production). */
  readonly runSocietyImpl?: typeof runSociety;
}

const defaultSocietyGoal = (node: TaskNode, ctx: SolveContext): string => {
  const collaboration = collaborationDigest(ctx.siblings);
  const repair = ctx.feedback !== undefined && ctx.feedback.length > 0
    ? `\n\nA PRIOR ATTEMPT WAS REJECTED by an executed check. Fix the SPECIFIC problem this names; do not re-assert done:\n${ctx.feedback}`
    : "";
  return `${node.goal}${collaboration}${repair}`;
};

/**
 * Build a {@link NodeSolver} that dispatches each node to a whole SUB-SOCIETY via {@link runSociety} — the
 * "given to the society" granularity (a team of members collaborates on the node, vs. {@link agentNodeSolver}'s
 * single member). Same proof-gated traversal; the cost is higher (a society per node), so reserve it for nodes a
 * single member can't carry. The deliverable bridge (see {@link AgentNodeSolverOptions.deliverableFrom}) applies
 * here too: pair `deliverableFrom`/the society's `workerExecutor` with the certifier so the gate reads what the
 * society actually produced.
 */
export function subSocietyNodeSolver(opts: SubSocietyNodeSolverOptions): NodeSolver {
  const goalOf = opts.goalOf ?? defaultSocietyGoal;
  const deliverableFrom = opts.deliverableFrom
    ?? ((result: SocietyRunResult): JsonValue => ({ artifact: result.mergedArtifact, status: result.status }));
  const run = opts.runSocietyImpl ?? runSociety;
  return async (node: TaskNode, ctx: SolveContext): Promise<SolveResult> => {
    const signal = combinedSignal(opts.runtimeOptions?.signal, ctx.signal);
    const runtimeOptions = signal !== undefined ? { ...opts.runtimeOptions, signal } : opts.runtimeOptions ?? {};
    const result = await run(goalOf(node, ctx), opts.candidatesFor(node, ctx), opts.policy ?? {}, runtimeOptions);
    return { output: deliverableFrom(result, node, ctx), claim: (result.mergedArtifact ?? "").slice(0, 500) };
  };
}

// ---------------------------------------------------------------------------
// General decomposer — the model splits ANY goal into independently-verifiable sub-steps (emergent, not hardcoded).
// ---------------------------------------------------------------------------

export interface LlmNodeDecomposerOptions {
  readonly model: ModelProvider;
  readonly maxSubgoals?: number;
  /** Override the decomposition instruction (task-agnostic by default; supply domain framing if you must). */
  readonly instructions?: string;
}

/** Parse a model's reply into subgoal objects — tolerant of code fences and a leading/trailing prose. */
export function parseDecompositionReply(text: string, max: number): DecomposeResult {
  const fenced = /```(?:json)?\s*(?!\s)([\s\S]*?)```/.exec(text);
  const body = (fenced !== null ? fenced[1] : text) ?? text;
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start >= 0 && end > start) {
    try {
      const arr = JSON.parse(body.slice(start, end + 1)) as unknown;
      if (Array.isArray(arr)) {
        const subgoals = arr
          .map((e) => (typeof e === "string" ? e : e && typeof (e as { goal?: unknown }).goal === "string" ? (e as { goal: string }).goal : ""))
          .filter((g) => g.length > 0)
          .slice(0, max)
          .map((goal) => ({ goal }));
        if (subgoals.length > 0) return { subgoals };
      }
    } catch { /* fall through to empty */ }
  }
  return { subgoals: [] };
}

/**
 * Build a {@link NodeDecomposer} that asks the model to split a node's goal into independently-VERIFIABLE
 * sub-steps. Emergent (the model decides the split), task-agnostic. Returns no subgoals when the model declines or
 * the reply is unparseable — the tree then abandons fail-closed rather than inventing a split.
 */
export function llmNodeDecomposer(opts: LlmNodeDecomposerOptions): NodeDecomposer {
  const max = opts.maxSubgoals ?? 5;
  const lead = opts.instructions
    ?? "Decompose this goal into independently-VERIFIABLE sub-steps: each a concrete deliverable whose correctness can be CHECKED far more cheaply than it is to produce. Keep them few and ordered.";
  return async (node: TaskNode, ctx?: TaskTreePortContext): Promise<DecomposeResult> => {
    const prompt = [
      lead,
      `GOAL:\n${node.goal}`,
      `Reply with ONLY a JSON array of 2–${max} objects: [{"goal": "<the sub-step, including a concrete 'Done when:' check>"}]. No prose, no fences.`,
    ].join("\n\n");
    const resp = await generateViaStream(opts.model, {
      agent: { id: "omega-tree-decomposer", name: "Decomposer", instructions: "You decompose goals into verifiable sub-steps.", model: opts.model.id },
      messages: [{ role: "user", content: prompt }],
      tools: [],
      modalities: ["text"],
      ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
    }, { stream: spendBudgetLedgerForProvider(opts.model) === undefined });
    const text = typeof resp.content === "string" ? resp.content : JSON.stringify(resp.content ?? "");
    const parsed = parseDecompositionReply(text, max);
    return resp.usage !== undefined ? { ...parsed, usage: resp.usage } : parsed;
  };
}

// ---------------------------------------------------------------------------
// THE COMMON COMPONENT — any task → verified tree → society solves nodes → improves over time.
// ---------------------------------------------------------------------------

export interface VerifiedSocietySolverOptions {
  /** How a node is solved — a single member ({@link agentNodeSolver}) or a whole team ({@link subSocietyNodeSolver}). */
  readonly solve: NodeSolver;
  /** How a node is verified — by EXECUTION ({@link executedRealityCertifier}). */
  readonly certify: NodeCertifier;
  /** How a node is split — e.g. {@link llmNodeDecomposer}. */
  readonly decompose: NodeDecomposer;
  readonly compose?: ChildComposer;
  /**
   * The compounding ratchet — recall a previously-verified (goal,inputs) result instead of re-solving, and
   * remember decompositions that worked. THIS is "over time": pass a `FileVerifiedTreeMemory` to compound across
   * runs. Defaults to an in-process memory (compounds within a single solve only).
   */
  readonly memory?: VerifiedTreeMemory;
  readonly contextOf?: (node: TaskNode) => JsonValue | undefined;
  readonly maxDepth?: number;
  readonly maxAttemptsPerNode?: number;
  readonly deadRouteThreshold?: number;
  readonly concurrency?: number;
  readonly onEvent?: (event: TreeEvent) => void;
  /** DYNAMIC re-planning: on a non-pass certificate, propose tree mutations (grow/re-aim/prune) from the evidence. */
  readonly replan?: (input: { readonly node: TaskNode; readonly verdict: CertVerdict; readonly evidence: string; readonly siblings: readonly TaskNode[] }) => Promise<readonly TaskTreeMutation[]>;
  /** TEAM RE-ORGANIZATION: after the tree mutates, re-form/free/re-assign the society around the new shape. */
  readonly reorganize?: (input: { readonly nodes: readonly TaskNode[]; readonly changed: readonly string[] }) => void | Promise<void>;
}

/**
 * The reusable, task-agnostic capability the framework exposes: **any task → decomposed into a verified tree →
 * its nodes handed to the society (member or sub-society) → solved, verified by execution, and IMPROVED OVER TIME
 * via memory.** Bundles the proven primitives behind one `solve(goal)` so a surface (chat, a benchmark bridge, an
 * operator workflow) gets verified decomposition without hand-wiring the ports. Memory defaults ON so repeated /
 * similar work compounds. The TB bridge is one consumer; this is the general home.
 */
export function createVerifiedSocietySolver(opts: VerifiedSocietySolverOptions): { solve: (goal: string) => Promise<TreeResult> } {
  const memory = opts.memory ?? new InMemoryVerifiedTreeMemory();
  return {
    solve: (goal: string) => runVerifiedTaskTree(goal, {
      solve: opts.solve,
      certify: opts.certify,
      decompose: opts.decompose,
      memory,
      ...(opts.compose !== undefined ? { compose: opts.compose } : {}),
      ...(opts.contextOf !== undefined ? { contextOf: opts.contextOf } : {}),
      ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
      ...(opts.maxAttemptsPerNode !== undefined ? { maxAttemptsPerNode: opts.maxAttemptsPerNode } : {}),
      ...(opts.deadRouteThreshold !== undefined ? { deadRouteThreshold: opts.deadRouteThreshold } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
      ...(opts.replan !== undefined ? { replan: opts.replan } : {}),
      ...(opts.reorganize !== undefined ? { reorganize: opts.reorganize } : {}),
    }),
  };
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";
