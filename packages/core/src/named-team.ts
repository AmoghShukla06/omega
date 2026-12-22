import { recordInteractionTraceToTraceSink } from "./a2a-client.js";
import { createId } from "./id.js";
import { getAbortedSocietyRunResult, runSociety, type SocietyIntegrationInput, type SocietyRunResult, type SocietyRuntimeOptions } from "./society-runtime.js";
import type { SocietyCandidate } from "./society-emergence.js";
import { deriveRosterRolesFromCandidates } from "./society-roster-roles.js";
import type { RuntimeModelStreamEventHandler, ToolApprovalHandler } from "./runtime.js";
import type { ToolApprovalDecision, ToolRiskLevel } from "./types.js";

/** A host-loaded, project-scoped snapshot; this adapter never discovers agents. */
export interface NamedTeamSnapshot {
  /** Team id; must equal the id passed to runNamedTeam. */
  readonly id: string;
  /** Display name. */
  readonly name: string;
  /** Host revision of the team definition, echoed as teamRevision. */
  readonly revision?: string;
  /** Roster; ids must be nonblank and unique. Only roster members may be assigned work. */
  readonly members: readonly SocietyCandidate[];
}
type WorkerInput = Parameters<NonNullable<SocietyRuntimeOptions["workerExecutor"]>>[0];
type MemberCall = (WorkerInput & { readonly kind: "subtask" }) | {
  readonly kind: "integration";
  readonly subtaskId: "$integration";
  readonly societyId: string;
  readonly objective: string;
  readonly integration: SocietyIntegrationInput;
  readonly signal: AbortSignal;
};
/** Subtasks retain the runtime's context and deadline signal; integration carries all parts.
 * `approveTool` is bound to this member, subtask and attempt: forward it as the member runtime's `approveTool`
 * and a tool call that needs approval returns the team run as `waiting` (see resumeNamedTeam).
 * A member that does not forward it keeps its runtime's own approval behaviour.
 */
export type NamedTeamMemberInput = MemberCall & { readonly attempt: number; readonly approveTool: ToolApprovalHandler; /** Pass to the member run as `onModelStreamEvent` to stream its tokens to the team; absent when nobody listens. */ readonly onModelStreamEvent?: RuntimeModelStreamEventHandler };
/** One member attempt at a subtask or at integration, as recorded by runNamedTeam. */
export interface NamedTeamMemberResult {
  /** Roster member that ran the attempt. */
  readonly memberId: string;
  /** Planned subtask id, or "$integration" for the integration step. */
  readonly subtaskId: string;
  /** 1-based attempt number for this member and subtask. */
  readonly attempt: number;
  /** Whether the attempt was a subtask or the integration step. */
  readonly kind: MemberCall["kind"];
  /** Member-reported status, "cancelled" after abort, or "error" when the member threw. */
  readonly status: "completed" | "failed" | "cancelled" | "error";
  /** Member output, when it returned one. */
  readonly output?: string;
  /** Error message for non-completed attempts. */
  readonly error?: string;
}
/** Host hooks and limits for runNamedTeam. */
export interface NamedTeamRunOptions {
  /** Loads the team snapshot; a missing team or id mismatch rejects with TypeError. */
  readonly loadTeam: (teamId: string, input: { readonly signal?: AbortSignal }) => Promise<NamedTeamSnapshot | null | undefined>;
  /** Runs one roster member on a subtask or integration input; a string result counts as completed. */
  readonly executeMember: (memberId: string, input: NamedTeamMemberInput) => Promise<string | { readonly output: string; readonly status: "completed" | "failed" | "cancelled" }>;
  /** Optional roster-member assertion: integration fails if the runtime chooses a different member. */
  readonly integrator?: string;
  /** Maximum number of independent subtasks the society may execute at once. */
  readonly maxConcurrentSubtasks?: number;
  /** The host executor's shared spend-ledger proof, forwarded unchanged to runSociety. */
  readonly workerExecutorSpendLedgerId?: string;
  /** Decomposition provider (required) and optional roles passed to the society runtime. */
  readonly planner: {
    readonly decompositionProvider: NonNullable<SocietyRuntimeOptions["decompositionProvider"]>;
    readonly roles?: NonNullable<SocietyRuntimeOptions["roles"]>;
  };
  /** Cancels the run; a mid-run abort returns the partial result with status from the runtime. */
  readonly signal?: AbortSignal;
  /** Passed to runSociety's termination guards, without changing their defaults. */
  readonly limits?: NonNullable<SocietyRuntimeOptions["termination"]>;
  /** Host correlation id, not the society's execution identity. */
  readonly runId?: string;
  /** Optional trace sink; the trace is recorded under runId, including cancelled runs. */
  readonly recordTo?: NonNullable<SocietyRuntimeOptions["recordTo"]>; /** Hears every member model-stream event, with context `ns` `["member:<memberId>", ...inner]`; the context holds only `turn`, `model` and `ns`. */ readonly onModelStreamEvent?: NamedTeamModelStreamHandler;
}
/** A member tool call waiting for a person's decision. It carries no tool arguments, call ids or reasons. */
export interface NamedTeamPendingApproval {
  /** Assigned by the team; pass it to resumeNamedTeam. */
  readonly approvalId: string;
  /** Requested team id. */
  readonly teamId: string;
  /** The run's id, as in NamedTeamRunResult.runId. */
  readonly runId: string;
  /** Roster member whose tool call is waiting. */
  readonly memberId: string;
  /** Planned subtask id, or "$integration" for the integration step. */
  readonly subtaskId: string;
  /** 1-based attempt number for this member and subtask. */
  readonly attempt: number;
  /** Name of the tool the member called. */
  readonly toolName: string;
  /** The tool's risk annotation, when it is one of low, medium, high or critical. */
  readonly risk?: ToolRiskLevel;
}
/** One envelope per run: partial, failed and cancelled member outcomes are kept. */
export interface NamedTeamRunResult {
  /** Requested team id. */
  readonly teamId: string;
  /** The loaded snapshot's revision, when present. */
  readonly teamRevision?: string;
  /** options.runId, else recordTo.runId, else a generated id. */
  readonly runId: string;
  /** Society run status, or "waiting" while one member tool call needs a decision (see pendingApproval). */
  readonly status: SocietyRunResult["status"] | "waiting";
  /** The one approval the run waits on; present only when status is "waiting". */
  readonly pendingApproval?: NamedTeamPendingApproval;
  /** Integrated final answer, or the merged artifact when cancelled or no final answer exists.
   * While waiting, output, planSubstituted and trace are placeholders. */
  readonly output: string;
  /** True when the runtime replaced the planner's decomposition. */
  readonly planSubstituted: boolean;
  /** Keys are JSON.stringify([memberId, subtaskId, attempt]); attempts start at 1 per pair. */
  readonly memberResults: Readonly<Record<string, NamedTeamMemberResult>>;
  /** Society interaction trace. */
  readonly trace: SocietyRunResult["trace"];
  /** Message from a failed trace recording of a cancelled run; the run result is still returned. */
  readonly traceRecordError?: string;
}

interface ApprovalEntry {
  readonly pending: NamedTeamPendingApproval;
  readonly resolve: (decision: ToolApprovalDecision) => void;
  readonly release: () => void;
  surfaced: boolean;
  live: boolean;
}
interface ApprovalRun {
  readonly queue: ApprovalEntry[];
  readonly nextEnvelope: () => Promise<NamedTeamRunResult>;
}
const pendingApprovals = new Map<string, { readonly run: ApprovalRun; readonly entry: ApprovalEntry }>();
const riskLevels: readonly string[] = ["low", "medium", "high", "critical"];
const ABORT_REFUSAL: ToolApprovalDecision = { approved: false, reason: "The team run stopped before a decision." };
const EARLIER_REFUSAL: ToolApprovalDecision = { approved: false, reason: "An earlier tool call in this attempt was refused." };
const REFUSED_ERROR = "A tool call that needed approval was refused.";
/** How long a dropped approval stays resumable after its run has settled. */
const DROPPED_APPROVAL_RETENTION_MS = 10 * 60_000;

/** Run a named roster through the existing society runtime, with its chosen member integrating.
 * Cancellation returns the runtime's partial snapshot when available; earlier aborts still reject.
 * A member tool call that needs approval (through the member call's `approveTool`) returns the run with
 * status "waiting" and one pendingApproval; resumeNamedTeam continues it.
 */
export async function runNamedTeam(teamId: string, task: string, options: NamedTeamRunOptions): Promise<NamedTeamRunResult> {
  if (typeof task !== "string" || !task.trim()) throw new TypeError("A nonblank task is required.");
  if (!options.planner?.decompositionProvider) throw new TypeError("A decomposition planner is required.");
  const team = await options.loadTeam(teamId, options.signal === undefined ? {} : { signal: options.signal });
  if (!team || team.id !== teamId) throw new TypeError("The requested team was not found.");
  if (!Array.isArray(team.members) || team.members.length === 0) throw new TypeError("The team roster is empty.");
  const candidates = team.members.map(({ id, name, capabilities }) => ({ id, name, capabilities }));
  const roster = new Set(candidates.map((member) => member.id));
  if (roster.size !== candidates.length || candidates.some(({ id }) => typeof id !== "string" || !id.trim())) {
    throw new TypeError("Team member ids must be nonblank and unique.");
  }
  const integrator = options.integrator, teamRevision = team.revision;
  if (integrator !== undefined && !roster.has(integrator)) throw new TypeError("The integrator must be a roster member.");
  const societyId = createId("named_team");
  const runId = options.runId ?? options.recordTo?.runId ?? societyId;
  const recordTo = options.recordTo === undefined ? undefined : { ...options.recordTo, runId };
  const startedAt = new Date().toISOString();
  const attempts = new Map<string, number>();
  const refusedAttempts = new Set<string>();
  const memberResults: Record<string, NamedTeamMemberResult> = {};
  const queue: ApprovalEntry[] = [];
  let wake: (() => void) | undefined;
  const changed = (): void => { const notify = wake; wake = undefined; notify?.(); };
  // Surfaced approvals that an abort or deadline dropped; released DROPPED_APPROVAL_RETENTION_MS after the run settles.
  const dropped: ApprovalEntry[] = [];
  const releaseDropped = (): void => {
    for (const entry of dropped.splice(0)) {
      const id = entry.pending.approvalId;
      setTimeout(() => { if (pendingApprovals.get(id)?.entry === entry) pendingApprovals.delete(id); }, DROPPED_APPROVAL_RETENTION_MS).unref?.();
    }
  };
  const approvalHandler = (memberId: string, subtaskId: string, attempt: number, key: string, signal: AbortSignal | undefined): ToolApprovalHandler =>
    (request) => {
      if (signal?.aborted === true) return { ...ABORT_REFUSAL };
      if (refusedAttempts.has(key)) return { ...EARLIER_REFUSAL };
      const risk = Object.hasOwn(request, "risk") && riskLevels.includes(request.risk as string) ? { risk: request.risk as ToolRiskLevel } : {};
      const toolName = Object.hasOwn(request, "toolName") && typeof request.toolName === "string" ? request.toolName : "";
      const pending: NamedTeamPendingApproval = {
        approvalId: createId("team_approval"), teamId, runId, memberId, subtaskId, attempt, toolName, ...risk,
      };
      return new Promise<ToolApprovalDecision>((resolve) => {
        const drop = (): void => {
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
          if (entry.live) { entry.live = false; resolve({ ...ABORT_REFUSAL }); }
          if (entry.surfaced) { dropped.push(entry); if (outcome.settled) releaseDropped(); }
          changed();
        };
        const entry: ApprovalEntry = {
          pending, surfaced: false, live: true,
          resolve: (decision) => {
            entry.live = false;
            signal?.removeEventListener("abort", drop);
            // A refusal counts as answered only when the runtime will accept its reviewer response or result
            // (a non-blank response string of at most 16 KiB, sent without arguments; approval-arguments.ts).
            const response = Object.hasOwn(decision, "response") ? decision.response : undefined;
            const answered = (typeof response === "string" && response.trim().length > 0
              && Buffer.byteLength(response, "utf8") <= 16 * 1024 && !Object.hasOwn(decision, "arguments"))
              || (Object.hasOwn(decision, "result") && decision.result !== undefined);
            if (decision.approved === false && !answered) refusedAttempts.add(key);
            resolve(decision);
          },
          release: () => signal?.removeEventListener("abort", drop),
        };
        signal?.addEventListener("abort", drop, { once: true });
        queue.push(entry);
        changed();
      });
    };
  const execute = async (memberId: string, input: MemberCall): Promise<string> => {
    if (!roster.has(memberId)) throw new TypeError("Executor assignee is outside the team roster.");
    const pair = JSON.stringify([memberId, input.subtaskId]);
    const attempt = (attempts.get(pair) ?? 0) + 1;
    attempts.set(pair, attempt);
    const key = JSON.stringify([memberId, input.subtaskId, attempt]);
    const row = { memberId, subtaskId: input.subtaskId, attempt, kind: input.kind };
    const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
    const onAbort = () => { memberResults[key] = { ...row, status: "cancelled", error: errorText(input.signal?.reason ?? "aborted") }; };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      input.signal?.throwIfAborted();
      const approveTool = approvalHandler(memberId, input.subtaskId, attempt, key, input.signal);
      const outcome = await options.executeMember(memberId, { ...input, attempt, approveTool, ...integrationStream(options.onModelStreamEvent, memberId, input) });
      const { output, status } = typeof outcome === "string" ? { output: outcome, status: "completed" as const } : outcome;
      if (status !== "completed") {
        const error = new Error(`Member returned ${status} status.`);
        memberResults[key] = { ...row, status, output, error: error.message };
        throw error;
      }
      if (refusedAttempts.has(key) && !input.signal?.aborted) {
        const error = new Error(REFUSED_ERROR);
        memberResults[key] = { ...row, status: "failed", output, error: error.message };
        throw error;
      }
      if (!input.signal?.aborted) memberResults[key] = { ...row, status, output };
      return output;
    } catch (error) {
      memberResults[key] ??= { ...row, status: input.signal?.aborted ? "cancelled" : "error", error: errorText(error) };
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  };
  const settle = async (): Promise<NamedTeamRunResult> => {
    let result: SocietyRunResult;
    let canceled = false;
    let traceRecordError: string | undefined;
    if (outcome.error !== undefined) {
      const snapshot = getAbortedSocietyRunResult(outcome.error.value, societyId);
      if (snapshot === undefined) throw outcome.error.value;
      result = snapshot;
      canceled = true;
      // runSociety's recordTo wrapper records only fulfilled runs, not abort snapshots.
      if (recordTo !== undefined) {
        try {
          await recordInteractionTraceToTraceSink(result.trace, recordTo.sink, recordTo);
        } catch (recordError) {
          traceRecordError = recordError instanceof Error ? recordError.message : String(recordError);
        }
      }
    } else {
      result = outcome.result as SocietyRunResult;
    }
    return {
      teamId, ...(teamRevision !== undefined ? { teamRevision } : {}), runId,
      status: result.status, output: canceled ? result.mergedArtifact : result.finalAnswer ?? result.mergedArtifact,
      planSubstituted: result.planSubstituted === true, memberResults: { ...memberResults }, trace: result.trace,
      ...(traceRecordError !== undefined ? { traceRecordError } : {}),
    };
  };
  const outcome: { settled: boolean; result?: SocietyRunResult; error?: { readonly value: unknown } } = { settled: false };
  const society = withTeamStreamForward(options.onModelStreamEvent, () => runSociety(task, candidates, { societyId }, {
    decompositionProvider: options.planner.decompositionProvider,
    // A named roster already describes the work each member can do. Derive its
    // roles locally instead of paying for a serial role-proposal call.
    roles: options.planner.roles ?? deriveRosterRolesFromCandidates(candidates),
    ...(options.maxConcurrentSubtasks !== undefined ? { maxConcurrentSubtasks: options.maxConcurrentSubtasks } : {}),
    ...(options.limits !== undefined ? { termination: options.limits } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(recordTo !== undefined ? { recordTo } : {}),
    workerExecutor: (input) => execute(input.assignee, { ...input, kind: "subtask" }),
    ...(options.workerExecutorSpendLedgerId !== undefined ? { workerExecutorSpendLedgerId: options.workerExecutorSpendLedgerId } : {}),
    // A named team's integration is a roster member's own call (`executeMember` with `kind: "integration"`), so its
    // integrating step rewrites the parts whatever the society default (SOCIETY_INTEGRATOR_MODE_DEFAULT) is.
    integratorMode: "rewrite",
    integrate: (input) => {
      if (integrator !== undefined && integrator !== input.memberId) {
        throw new Error(`Requested integrator "${integrator}" differs from runtime integrator "${input.memberId}".`);
      }
      return execute(input.memberId, {
        kind: "integration", subtaskId: "$integration", societyId: input.societyId,
        objective: `Integrate the members' artifacts into one answer to: ${input.goal}`,
        integration: input, signal: input.signal,
      });
    },
  }));
  let settledEnvelope: Promise<NamedTeamRunResult> | undefined;
  // Settle as soon as the society ends, so a cancelled run's trace is recorded even when no one resumes it.
  const onSettled = (): void => {
    outcome.settled = true;
    settledEnvelope ??= settle();
    settledEnvelope.catch(() => undefined);
    releaseDropped();
    changed();
  };
  society.then(
    (result) => { outcome.result = result; onSettled(); },
    (error: unknown) => { outcome.error = { value: error }; onSettled(); },
  );
  const run: ApprovalRun = {
    queue,
    nextEnvelope: async () => {
      for (;;) {
        const head = queue[0];
        if (head !== undefined && !head.surfaced) {
          head.surfaced = true;
          pendingApprovals.set(head.pending.approvalId, { run, entry: head });
          return {
            teamId, ...(teamRevision !== undefined ? { teamRevision } : {}), runId, status: "waiting", output: "", planSubstituted: false,
            memberResults: { ...memberResults }, trace: { id: societyId, endpoints: [], events: [], startedAt },
            pendingApproval: head.pending,
          };
        }
        if (outcome.settled && queue.length === 0 && settledEnvelope !== undefined) return settledEnvelope;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
  };
  return run.nextEnvelope();
}

/** Continue a run that runNamedTeam or an earlier resumeNamedTeam returned as "waiting".
 * Call it once per surfaced approval: it applies `decision` to that member tool call (passed to the member
 * runtime unchanged, which validates edits, `response` and `result`) and returns the next envelope, which is
 * another "waiting" envelope or the settled run. `approved: false` without a `response` or `result` refuses the
 * call and fails only that member's subtask. Rejects with TypeError for an unknown or used id, or for a decision
 * without an own boolean `approved` (the approval stays pending then).
 * The wait lives in this process: a restart loses it. `limits.perSubtaskMs` and `limits.maxWallClockMs` keep
 * counting while a decision is pending, and a deadline or abort drops the approval without applying a later
 * decision. A pending approval's registration stays in memory until it is resumed; one that an abort or deadline
 * dropped stays resumable for 10 minutes after the run settles, then its id is unknown.
 */
export function resumeNamedTeam(approvalId: string, decision: ToolApprovalDecision): Promise<NamedTeamRunResult> {
  const registered = typeof approvalId === "string" ? pendingApprovals.get(approvalId) : undefined;
  if (registered === undefined) return Promise.reject(new TypeError("No pending team approval has this id."));
  if (typeof decision !== "object" || decision === null || Array.isArray(decision) || !Object.hasOwn(decision, "approved")
    || typeof (decision as { approved?: unknown }).approved !== "boolean") {
    return Promise.reject(new TypeError("A decision needs an own boolean approved field."));
  }
  pendingApprovals.delete(approvalId);
  const { run, entry } = registered;
  if (entry.live) {
    const index = run.queue.indexOf(entry);
    if (index >= 0) run.queue.splice(index, 1);
    entry.release();
    entry.resolve(decision);
  }
  return run.nextEnvelope();
}

import { forwardedModelStreamNamespace, withModelStreamForward } from "./model-stream-forward.js";
import type { ModelStreamEvent } from "./types.js";

/** What a team run's `onModelStreamEvent` hears: a member's event with its model turn, model and namespace (`["member:<memberId>", ...inner]`). */
export type NamedTeamModelStreamHandler = (event: ModelStreamEvent, context: { readonly turn: number; readonly model: string; readonly ns: readonly string[] }) => void | Promise<void>;

/** Runs the society with the team's listener as the target for its members' forwarded events (ns `["member:<id>", ...inner]`). */
function withTeamStreamForward<T>(handler: NamedTeamModelStreamHandler | undefined, run: () => T): T {
  if (handler === undefined) return withModelStreamForward(undefined, run);
  return withModelStreamForward((event, from) => hearTeamEvent(handler, event, { turn: from.turn, model: from.model, ns: forwardedModelStreamNamespace(from) }), run);
}

/** A listener that throws must not fail the member run that produced the event. */
function hearTeamEvent(handler: NamedTeamModelStreamHandler, event: ModelStreamEvent, context: Parameters<NamedTeamModelStreamHandler>[1]): void | Promise<void> {
  try {
    return Promise.resolve(handler(event, context)).catch(() => undefined);
  } catch { return; }
}

/** The integrating member's stream sink: the society hands a subtask member its own, but not the host's `integrate` step. Only the team's own listener is consulted. */
function integrationStream(handler: NamedTeamModelStreamHandler | undefined, memberId: string, input: { readonly kind: string }): { readonly onModelStreamEvent?: RuntimeModelStreamEventHandler } {
  if (input.kind !== "integration" || handler === undefined) return {};
  return {
    onModelStreamEvent: (event, context) => {
      const inner = context.ns !== undefined && context.ns.length > 0;
      if (context.streaming === false || (event as { metadata?: { synthetic?: unknown } }).metadata?.synthetic === true) return undefined;
      return hearTeamEvent(handler, event, { turn: context.turn, model: context.model, ns: [`member:${memberId}`, ...(inner ? context.ns! : [])] });
    },
  };
}
