/**
 * `chat-why-command` — S4 of the "Omega Glass Mind" chat experience.
 *
 * Implements the `/why` (alias `/blame`) slash command: given the trace of the last turn,
 * runs RANKED, FINGERPRINTED CAUSAL ATTRIBUTION (what memory/skill/route/tool caused the
 * output) and produces a REVIEWABLE one-operation ROLLBACK PROPOSAL (advisory, applied:false
 * — never enacts).
 *
 * Design invariants:
 * - Pure / deterministic: same trace inputs => same ranking, same fingerprints.
 * - No I/O, no side effects. All effects flow through the ChatSlashHandler's context.
 * - `applied: false` on every rollback proposal — the command only proposes, never applies.
 * - Composes core functions (`attributeRun`, `proposeRollback`, extractors) — does not
 *   reimplement attribution or rollback logic.
 * - Registry-compatible: exports a `ChatSlashCommand`-shaped definition the S5 integrator
 *   can register with `ChatSlashRegistry.register(whyCommand)`.
 */

import {
  attributeRun,
  proposeRollback,
  extractMemoryReadsFromTrace,
  extractSkillAdapterUsesFromTrace,
  extractRouteDecisionsFromTrace,
  type AttributionCandidate,
  type OmegaCausalAttribution,
  type OmegaRollbackProposal,
  type InMemoryTraceSink,
  type RunOutput,
} from "@omega/core";
import type { ChatSlashCommand } from "./chat-slash-registry.js";
import { formatServedModelReceipt, servedModelFromTrace, type ServedModelInfo } from "./chat/served-model.js";
import { buildChatSharedHealthRef, type ChatSharedHealthRef } from "./chat/shared-health.js";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./chat/workflow-cockpit-summary.js";

// ── Public type surface the S5 integrator needs ──────────────────────────────────────────────

/**
 * The context threaded to `/why` by the S5 integrator.
 *
 * `lastRunOutput` is the `RunOutput` from the most recent agent turn. `traceSink` is the
 * `InMemoryTraceSink` the integrator holds per-turn. `write` is the line-writer for the
 * current `io` channel (analogous to `writeOut` in `chat-command.ts`). `json` mirrors
 * the `--json` flag so structured output can be emitted instead of ANSI prose.
 */
export interface WhyCommandContext {
  /** The RunOutput from the last agent turn. Required to obtain the run/trace ids. */
  readonly lastRunOutput: RunOutput | undefined;
  /** The per-turn InMemoryTraceSink that captured trace events for the last run. */
  readonly traceSink: InMemoryTraceSink | undefined;
  /** Write a string to the chat output channel (the `writeOut` equivalent from chat-command.ts). */
  readonly write: (text: string) => void;
  /** When true, emit machine-readable JSON instead of prose. Mirrors the --json flag. */
  readonly json?: boolean;
  /** Shared chat health receipt identity for reliability-surface convergence. */
  readonly health?: WhyCommandHealthRef;
  /** Latest settled route evidence so attribution is not detached from organism/task-distribution context. */
  readonly workflow?: ChatWorkflowCockpitSummary;
  /**
   * ISO timestamp for the attribution artifact. Caller-supplied so the handler stays pure.
   * When absent, `attributeRun` defaults to a fixed epoch string for tests.
   */
  readonly attributedAt?: string;
}

export interface WhyCommandHealthRef {
  readonly protocol: "omega-chat-health/v0";
  readonly healthId: string;
  readonly status?: string;
  readonly session?: {
    readonly id: string;
    readonly project: string;
  };
  readonly context?: {
    readonly turns: number;
    readonly historyMessages: number;
  };
  readonly cost?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly priced: boolean;
    readonly usd?: number;
  };
  readonly tools?: {
    readonly total: number;
    readonly mcp: number;
    readonly mcpConfigured: number;
    readonly mcpWarnings: number;
  };
  readonly backgroundTasks?: {
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled: number;
    readonly total: number;
  };
  readonly realtime?: {
    readonly serverSource: "explicit" | "personal-process" | "attachment" | "none";
    readonly activeRealtimeSessions?: number;
    readonly notificationReceiptStatus?: string;
    readonly liveProbeCommand: string;
  };
}

/** Machine-readable output for `/why --json`: the attribution + the top-candidate proposal. */
export interface WhyCommandJsonOutput {
  readonly command: "why";
  readonly attribution: OmegaCausalAttribution;
  /** The model/provider that served the last response, when the trace captured it. */
  readonly servedModel?: ServedModelInfo;
  /** The proposal for the top-ranked cause (absent when there are no candidates). */
  readonly proposal: OmegaRollbackProposal | undefined;
  readonly health?: WhyCommandHealthRef;
  readonly sharedHealth?: ChatSharedHealthRef;
  readonly workflow?: ChatWorkflowCockpitSummary;
}

// ── Attribution rendering helpers ─────────────────────────────────────────────────────────────

/**
 * Render a single attribution candidate as a compact human-readable line.
 * Format: `[rank] label (kind) score=0.XX fingerprint=<first 8 chars of candidate.id>`
 */
export function renderAttributionCandidate(candidate: AttributionCandidate, rank: number): string {
  const scoreStr = candidate.score.toFixed(2);
  // candidate.id format: "ca-<kind>-<16 hex chars>"; use the full id for traceability
  return `  [${rank}] ${candidate.label} (${candidate.kind}) score=${scoreStr} id=${candidate.id}`;
}

/**
 * Render all ranked attribution candidates as a multi-line string.
 * When the list is empty, returns a message indicating no candidates were found.
 */
export function renderAttributionCandidates(candidates: readonly AttributionCandidate[]): string {
  if (candidates.length === 0) {
    return "  (no causal candidates found in trace)\n";
  }
  return candidates.map((c, i) => renderAttributionCandidate(c, i + 1)).join("\n") + "\n";
}

/**
 * Render a rollback proposal as a reviewable advisory card.
 *
 * The card is clearly labelled ADVISORY (applied:false), names the single op kind and its
 * target, and states that it is reversible and has not been applied.
 */
export function renderRollbackProposalCard(proposal: OmegaRollbackProposal): string {
  const op = proposal.op;
  let opDesc: string;
  switch (op.kind) {
    case "restore_memory":
      opDesc = `restore_memory  memoryBlockId=${op.memoryBlockId}  scope=${op.scope}`;
      break;
    case "retire_adapter":
      opDesc = `retire_adapter  adapter=${op.adapterName}${op.adapterVersion !== undefined ? `@${op.adapterVersion}` : ""}`;
      break;
    case "revert_route":
      opDesc = `revert_route  routeId=${op.routeId}  priorModel=${op.priorModelRef}`;
      break;
  }
  return [
    "  ADVISORY ROLLBACK PROPOSAL (applied: false — never auto-applied)",
    `  operation : ${opDesc}`,
    `  rationale : ${proposal.rationale}`,
    `  reversible: true (all v0 ops are reversible by design)`,
    `  fp        : ${proposal.fingerprint.slice(0, 16)}`,
  ].join("\n") + "\n";
}

// ── Core handler function ─────────────────────────────────────────────────────────────────────

/**
 * Run causal attribution + produce a one-operation rollback proposal for the last turn's trace.
 *
 * This function is the pure, testable heart of the `/why` handler. It composes `attributeRun`
 * and `proposeRollback` from `@omega/core` without reimplementing their logic.
 *
 * Returns `{ attribution, proposal }` where `proposal` targets the top-ranked candidate
 * (absent when there are no candidates). Both artifacts are deterministic for the same inputs.
 */
export function runWhyAttribution(
  output: RunOutput,
  traceSink: InMemoryTraceSink,
  attributedAt?: string
): { attribution: OmegaCausalAttribution; proposal: OmegaRollbackProposal | undefined } {
  const events = traceSink.events;

  const attribution = attributeRun({
    output,
    ...(attributedAt !== undefined ? { attributedAt } : {}),
    memoryReads: extractMemoryReadsFromTrace(events),
    skillAdapterUses: extractSkillAdapterUsesFromTrace(events),
    routeDecisions: extractRouteDecisionsFromTrace(events),
    traceEvents: events,
  });

  let proposal: OmegaRollbackProposal | undefined;
  const topCandidate = attribution.candidates[0];
  if (topCandidate !== undefined) {
    proposal = proposeRollback({
      attribution,
      targetCandidateId: topCandidate.id,
    });
  }

  return { attribution, proposal };
}

/**
 * Handle the `/why` (or `/blame`) slash command.
 *
 * Reads the last turn's trace from `ctx.traceSink`, runs attribution via `attributeRun`,
 * renders the ranked candidates + rollback proposal, and writes to `ctx.write`. When
 * `ctx.json` is true, emits a single JSON line instead of prose.
 *
 * This function is the handler body — the `ChatSlashCommand.run` implementation delegates to it.
 * Exported for direct testing without needing to wire a registry.
 */
export async function handleWhyCommand(ctx: WhyCommandContext): Promise<void> {
  if (ctx.lastRunOutput === undefined || ctx.traceSink === undefined) {
    if (ctx.json === true) {
      ctx.write(JSON.stringify({
        command: "why",
        error: "no_trace",
        detail: "no trace available — run a turn first",
        ...(ctx.workflow !== undefined ? { workflow: ctx.workflow } : {}),
        ...(ctx.health !== undefined ? {
          health: ctx.health,
          sharedHealth: buildChatSharedHealthRef(ctx.health)
        } : {})
      }) + "\n");
    } else {
      ctx.write("\n  /why — no trace available: run a turn first, then /why to attribute it.\n");
      if (ctx.workflow !== undefined) {
        ctx.write(`  workflow: ${formatWorkflowCockpitSummary(ctx.workflow)}\n`);
      }
    }
    return;
  }

  const { attribution, proposal } = runWhyAttribution(
    ctx.lastRunOutput,
    ctx.traceSink,
    ctx.attributedAt
  );
  const servedModel = servedModelFromTrace(ctx.traceSink.events);

  if (ctx.json === true) {
    const out: WhyCommandJsonOutput = {
      command: "why",
      attribution,
      ...(servedModel !== undefined ? { servedModel } : {}),
      proposal,
      ...(ctx.health !== undefined ? {
        health: ctx.health,
        sharedHealth: buildChatSharedHealthRef(ctx.health)
      } : {}),
      ...(ctx.workflow !== undefined ? { workflow: ctx.workflow } : {})
    };
    ctx.write(JSON.stringify(out) + "\n");
    return;
  }

  // Prose render
  ctx.write("\n");
  ctx.write(`  /why — causal attribution for run ${attribution.runId}\n`);
  ctx.write(`  trace   : ${attribution.traceId}\n`);
  const servedModelReceipt = formatServedModelReceipt(servedModel);
  if (servedModelReceipt !== undefined) {
    ctx.write(`  ${servedModelReceipt}\n`);
  }
  if (ctx.health !== undefined) {
    ctx.write(`  health  : ${ctx.health.healthId}${ctx.health.status !== undefined ? ` (${ctx.health.status})` : ""}\n`);
  }
  if (ctx.workflow !== undefined) {
    ctx.write(`  workflow: ${formatWorkflowCockpitSummary(ctx.workflow)}\n`);
  }
  ctx.write(`  summary : ${attribution.summary}\n`);
  ctx.write(`  fp      : ${attribution.fingerprint.slice(0, 16)}\n`);
  ctx.write("\n  ranked candidates (highest score = most likely cause):\n");
  ctx.write(renderAttributionCandidates(attribution.candidates));

  if (proposal !== undefined) {
    ctx.write("\n  top-cause rollback proposal:\n");
    ctx.write(renderRollbackProposalCard(proposal));
    ctx.write(
      "\n  To apply: extract the proposal from /why --json and pass through your governed pipeline.\n" +
      "  This command never enacts — it proposes only.\n"
    );
  }
  ctx.write("\n");
}

// ── ChatSlashCommand definition the S5 integrator registers ──────────────────────────────────

/**
 * The `/why` (alias `/blame`) slash command definition.
 *
 * The S5 integrator passes a `WhyCommandContext` as the `Ctx` type param and calls
 * `registry.register(whyCommand)` after constructing the context object per-turn.
 *
 * Both `/why` and `/blame` route to the same handler (aliases field). It accepts inline args so
 * `/why --json` works in an otherwise human-rendered chat; the trace context is provided via the
 * `WhyCommandContext`, not via the command line.
 *
 * Usage for S5:
 * ```ts
 * import { whyCommand } from "./chat-why-command.js";
 * // In the loop, build ctx from the current lastRunOutput + traceSink:
 * registry.register(whyCommand);
 * // Then in the resolve/dispatch loop, supply ctx carrying the current turn's trace.
 * ```
 */
export const whyCommand: ChatSlashCommand<WhyCommandContext> = {
  name: "/why",
  aliases: ["/blame"],
  summary: "causal attribution for the last turn: ranked causes + advisory rollback proposal",
  acceptsArgs: true,
  source: "builtin",
  run: async (_line: string, ctx: WhyCommandContext): Promise<void> => {
    await handleWhyCommand(ctx);
  },
};

// ── Named exports the S5 integrator needs (explicit contract) ─────────────────────────────────
// The integrator must:
//   1. import { whyCommand, WhyCommandContext } from "./chat-why-command.js"
//   2. register: registry.register(whyCommand)
//   3. supply ctx: per-turn construct a WhyCommandContext with lastRunOutput + traceSink
//   4. alias /blame is already wired via aliases — no separate registration needed
