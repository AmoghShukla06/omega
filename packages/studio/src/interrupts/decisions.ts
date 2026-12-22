// Deciding an interrupt: one concern. A decision first takes the row (one conditional UPDATE under the receipt
// id it reserves, so of two concurrent decisions exactly one wins, and the other answers 409 with the winner's
// receipt id once that receipt exists). The run then takes the decision: decisions on one run apply one after
// another, each at the checkpoint the run waits at by then (a resume with the control bag, or a Continue).
// Only when the run has taken it is the receipt written and the row resolved; if the run cannot take it, the
// row waits again and no receipt exists. A `tool` interrupt is a call still waiting inside a running attempt: the
// decision goes to that call (tool-approvals/), and the run carries on in the same attempt.

import { createId, type AgentWorkflow } from "@omega/core";
import { bridgeReplayCheckpointId, isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import {
  STUDIO_LOCAL_ACTOR, StudioProtocolError, type StudioInterrupt, type StudioInterruptResolveRequest, type StudioReceipt,
  type StudioInterruptsResolveRequest
} from "@omega/studio-protocol";
import type { StudioExecution, StudioExecutionRequest } from "../run-execution.js";
import { admitRunAction, startAdmittedExecution } from "../routes/run-actions.js";
import { studioServerAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import type { StudioReceiptLog } from "../receipts/receipt-log.js";
import { studioRunOwnerAlive, studioRunOwnerLease } from "../runs/interrupted-recovery.js";
import { assertNativeHeadForResume } from "../runs/continue.js";
import { joinStudioRun } from "../threads/run-join.js";
import { toolAnswer, toolDecisionSummary, toolResponseOf } from "../tool-approvals/decide.js";
import { editedArguments, type StudioToolApprovals } from "../tool-approvals/registry.js";
import { callDecisionVerdict, checkDecision, decisionEffect, decisionSummary } from "./decision.js";
import type { StudioNativeGoto } from "./decision-goto.js";
import { startDecisionUpdate, type StudioDecisionPairs, type StudioDecisionUpdate } from "./decision-update.js";
import type { StudioInterruptRow } from "./interrupt-store.js";
import type { StudioInterruptRowOps, StudioInterrupts } from "./interrupts.js";
import { ownField } from "../own-fields.js";
import { interruptsOfRecord } from "./projection.js";
import { nativeQuestionState, newestNativeHead, type BridgePendingInterruptsApp } from "./native-question.js";
import { approvalPathOf, checkStepApprovers } from "../approvals/approvers.js";

/** A dispatch decision's receipt detail: its canonical body hash and, for a deployment-scoped credential (DI-7), that scope. */
export interface StudioDispatchDecision {
  readonly bodyHash: string;
  readonly scope?: "deployment";
}

export interface StudioDecisionOutcome {
  readonly interrupt: StudioInterrupt;
  readonly receipt: StudioReceipt;
  /** The attempt that took the decision (a resume, a Continue for a breakpoint, or the attempt a tool call waits in). */
  readonly execution: Pick<StudioExecution, "completed">;
  /** The run that carries on: the interrupt's own, or the new run a decision with a state `update` started. */
  readonly runId: string;
}

type Taking = Extract<StudioExecutionRequest, { readonly kind: "resume" | "continue" }>;
type Taken = Pick<StudioExecution, "completed"> & { readonly update?: StudioDecisionUpdate };

const NEVER = new AbortController().signal;
/** How many decisions' actor displays a server keeps in memory (the oldest goes first). */
const ACTOR_DISPLAYS_KEPT = 10_000;

/** A decision as a run command carries it: `updatePairs` is the update's ordered pairs when a reducer channel is named twice. */
export type StudioInterruptDecisionRequest = StudioInterruptResolveRequest & { readonly updatePairs?: StudioDecisionPairs };
/** A batch of such decisions. */
export type StudioInterruptDecisionsRequest = { readonly resolutions: ReadonlyArray<StudioInterruptDecisionRequest & { readonly interruptId: string }> };

export class StudioDecisions {
  /** Decisions being taken now, by interrupt id: a losing request waits for the winner's receipt. */
  private readonly deciding = new Map<string, Promise<StudioDecisionOutcome>>();
  /** Per run, the last decision's attempt: the next one waits until it has finished. */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Receipt ids to the serve user's display of the decision they record (actorDisplayOf). */
  private readonly displays = new Map<string, string>();

  /** The rows decisions are made on: the shared ones on a run store URL, else the SQLite ones. */
  private get rows(): StudioInterruptRowOps { return this.interrupts.external ?? this.interrupts.store; }

  constructor(
    private readonly interrupts: StudioInterrupts, private readonly receipts: StudioReceiptLog, private readonly clock: () => Date,
    private readonly tools?: StudioToolApprovals
  ) {}

  /**
   * `goto` (a native thread run command's, already checked against the graph; not part of the resolve body): the run that
   * carries on runs its targets next, as a decision with an update starts one new run.
   *
   * `allowUnfingerprintedCheckpoint` on the request carries a plain resume or Continue past a checkpoint written before graph
   * fingerprints. A decision with `update` or `goto` takes neither switch: it starts a state write, and the 409 stands.
   */
  async resolve(
    state: StudioServerState, interruptId: string, request: StudioInterruptDecisionRequest, actor: string = STUDIO_LOCAL_ACTOR, dispatch?: StudioDispatchDecision,
    route?: StudioRouteContext, goto?: StudioNativeGoto
  ): Promise<StudioDecisionOutcome> {
    const user = route === undefined ? undefined : studioServerAuthUser(route);
    for (;;) {
      state.controls.deploymentStop?.assertRunning();
      const found = this.rows.get(interruptId);
      const row = found instanceof Promise ? await found : found;
      if (row === undefined) throw new StudioProtocolError("interrupt_not_found", `No interrupt has the id ${JSON.stringify(interruptId)}`, 404);
      if (row.status === "resolving") {
        const winner = this.deciding.get(interruptId);
        if (winner === undefined) {
          throw new StudioProtocolError("idempotency_in_flight", "Another decision on this interrupt is being taken; retry shortly", 409,
            { interruptId, retryable: true });
        }
        await winner.catch(() => undefined);
        continue;
      }
      if (row.status === "resolved") throw alreadyResolved(row);
      if (row.status === "withdrawn") {
        throw new StudioProtocolError("invalid_run", `Run ${row.runId} no longer waits here: it went on without this decision`, 409,
          { interruptId, runId: row.runId });
      }
      // A step that names approvers takes a decision only from one of them (approvals/approvers.ts): refused before the claim.
      const record = row.kind === "approval" ? await state.devStore.runs.get(row.runId) : undefined;
      const workflow = record?.workflow ?? await workflowOfRun(state, row.runId);
      checkStepApprovers(state, row, workflow, actor, user, approvalPathOf(record, row));
      checkDecision(row, request, workflow, record);
      const receiptId = createId("receipt");
      // A tool call that waits in another server's attempt is handed its answer through the row, claimed with it (a run store URL).
      const remote = row.kind === "tool" && this.interrupts.external !== undefined && this.tools?.waiting(row.id) !== true;
      if (remote) await this.assertRemoteToolWaits(state, row);
      const delivery = remote ? { receiptId, answer: toolAnswer(row, request, reviewerOf(row, request, actor)) } : undefined;
      // On the SQLite rows the claim and the start of the decision are one synchronous step: no other request can see the claimed row first.
      const claimed = this.rows.claim(row.id, receiptId, this.now(), delivery);
      if (!(claimed instanceof Promise ? await claimed : claimed)) continue;
      const work = this.decide(state, row, request, receiptId, actor, undefined, dispatch, route, goto, remote);
      this.deciding.set(row.id, work);
      try { return await work; } finally { this.deciding.delete(row.id); }
    }
  }

  /**
   * Reserve every row together, validate one current checkpoint, and start exactly one attempt (`goto`: as for resolve).
   * The unfingerprinted-checkpoint switch is on only when every resolution says true; a batch with `update` or `goto` takes neither switch.
   */
  async resolveMany(state: StudioServerState, request: StudioInterruptDecisionsRequest, actor: string = STUDIO_LOCAL_ACTOR,
    route?: StudioRouteContext, goto?: StudioNativeGoto): Promise<StudioDecisionOutcome[]> {
    const user = route === undefined ? undefined : studioServerAuthUser(route);
    const refuse = (message: string, status = 409, details?: Record<string, unknown>): never => {
      throw new StudioProtocolError("invalid_interrupt_batch", message, status, details);
    };
    // A refusal names the interrupt it is about, so a page can say which of several answers needs work.
    const naming = <T,>(interruptId: string, check: () => T): T => {
      try { return check(); } catch (error) {
        if (!(error instanceof StudioProtocolError)) throw error;
        throw new StudioProtocolError(error.code, error.message, error.status, { ...(error.details ?? {}), interruptId });
      }
    };
    state.controls.deploymentStop?.assertRunning();
    const ids = request.resolutions.map((item) => item.interruptId);
    if (ids.length === 0 || new Set(ids).size !== ids.length) refuse("A batch needs distinct interrupt ids; nothing was decided", 422);
    const found = new Map<string, StudioInterruptRow | undefined>();
    for (const id of ids) found.set(id, await this.rows.get(id));
    const rows = ids.map((id) => {
      const row = found.get(id);
      if (row === undefined || !Object.hasOwn(row, "status") || row.status !== "pending") {
        const which = row === undefined ? id : row.label ?? row.nodeId;
        return refuse(`${which} is no longer open; nothing was decided`, 409, { interruptId: id });
      }
      if (row.kind !== "wait" && row.kind !== "approval") refuse("Only waits and approvals at a waiting checkpoint can be batched", 422, { interruptId: id });
      return row;
    });
    const first = rows[0]!;
    if (rows.some((row) => row.runId !== first.runId || row.checkpointId !== first.checkpointId)) refuse("Interrupts must share one run and waiting checkpoint");
    const record = rows.some((row) => row.kind === "approval") ? await state.devStore.runs.get(first.runId) : undefined;
    const workflow = record?.workflow ?? await workflowOfRun(state, first.runId);
    rows.forEach((row) => naming(row.id, () => checkStepApprovers(state, row, workflow, actor, user, approvalPathOf(record, row))));
    rows.forEach((row, i) => naming(row.id, () => checkDecision(row, request.resolutions[i]!, workflow, record)));
    const claims = rows.map((row) => ({ id: row.id, receiptId: createId("receipt"), checkpointId: row.checkpointId }));
    const release = this.interrupts.hold(first.runId);
    let taken = false;
    const started = (this.queues.get(first.runId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await joinStudioRun(state, first.runId, NEVER);
      const record = await state.devStore.runs.get(first.runId);
      const current = record === undefined ? [] : interruptsOfRecord(record);
      const batch = rows.map((row, i) => {
        const now = current.find((item) => samePendingDecision(row, item) && item.checkpointId === row.checkpointId);
        if (now === undefined) return refuse(`${row.label ?? row.nodeId} is not pending at the current waiting checkpoint; nothing was decided`, 409, { interruptId: row.id });
        naming(row.id, () => checkDecision(now, request.resolutions[i]!, record?.workflow, record));
        const effect = decisionEffect(row, request.resolutions[i]!, row.checkpointId, record?.workflow);
        return effect.kind === "resume" ? effect.request : refuse("A batch must resume a waiting checkpoint", 422);
      });
      // The switch is on only when every resolution says true; a decision with update or goto takes neither switch (the 409 stands).
      const unfingerprinted = request.resolutions.every((item) => ownField(item, "allowUnfingerprintedCheckpoint") === true);
      const sentBatch = unfingerprinted ? batch.map((item) => ({ ...item, allowUnfingerprintedCheckpoint: true })) : batch;
      // A stop that landed while the batch waited its turn refuses it before admission, and again once admission is held.
      state.controls.deploymentStop?.assertRunning();
      const admitted = await admitRunAction(state, first.runId, "resume", route);
      try {
        state.controls.deploymentStop?.assertRunning();
        if (isBridgeWorkflow(admitted.context.fixture.workflow) && admitted.threadId !== undefined && admitted.threadId !== null) {
          const expectedIds = rows
            .map((row) => (row.key.startsWith("langgraph:id:") && row.key.length > "langgraph:id:".length ? row.key.slice("langgraph:id:".length) : undefined))
            .filter((id): id is string => id !== undefined);
          await assertNativeHeadForResume(
            admitted.context.fixture.app as BridgePendingInterruptsApp | undefined,
            admitted.context.fixture.workflow,
            await state.devStore.runStore.index.get(first.runId),
            first.runId,
            admitted.threadId,
            first.checkpointId,
            expectedIds
          );
        }
        if (!await this.rows.claimMany(claims, this.now())) refuse("An interrupt changed before the batch could be taken; nothing was decided");
      } catch (error) { admitted.release?.(); throw error; }
      const updates = request.resolutions.flatMap((item) => (item.updatePairs ?? item.update) === undefined ? [] : [(item.updatePairs ?? item.update)!]);
      if ((updates.length > 0 || goto !== undefined) && rows.some(row => row.kind === "approval")) {
        admitted.release?.();
        return refuse("Choose the approval separately from a state write or goto", 422);
      }
      if (updates.length > 0 || goto !== undefined) {
        // A bridged run never takes an update (startDecisionUpdate refuses it), so a native run holds no admission here.
        admitted.release?.();
        const update = await startDecisionUpdate(state, first.runId, updates, batch, first.checkpointId, route, goto);
        return { ...update.execution, update };
      }
      const execution = startAdmittedExecution(admitted.context,
        { kind: "resume", runId: first.runId, request: sentBatch[0]!, batch: sentBatch }, admitted.release);
      await execution.started;
      return execution;
    });
    this.queues.set(first.runId, started.then((execution) => execution.completed).catch(() => undefined));
    try {
      const execution = await started;
      taken = true;
      const outcomes: StudioDecisionOutcome[] = [];
      for (const [i, row] of rows.entries()) outcomes.push(await this.decide(state, row, request.resolutions[i]!, claims[i]!.receiptId, actor, execution, undefined, route, i === 0 ? goto : undefined));
      return outcomes;
    } catch (error) {
      if (!taken) for (const claim of claims) await this.rows.release(claim.id, claim.receiptId, this.now());
      throw error;
    } finally { release(); }
  }

  private async decide(
    state: StudioServerState, row: StudioInterruptRow, request: StudioInterruptDecisionRequest, receiptId: string, actor: string,
    batchExecution?: Taken, dispatch?: StudioDispatchDecision, route?: StudioRouteContext, goto?: StudioNativeGoto, remoteTool = false
  ): Promise<StudioDecisionOutcome> {
    const release = this.interrupts.hold(row.runId);
    const releaseReview = row.kind === "tool" && state.calls.contentLane === "off" ? this.interrupts.holdToolReview(row, request) : undefined;
    let taken = batchExecution !== undefined;
    try {
      const execution: Taken = batchExecution ?? (row.kind === "tool" ? this.deliverTool(state, row, request, remoteTool, actor) : await this.apply(state, row, request, route, goto));
      const update = execution.update;
      taken = true;
      const reason = typeof request.reason === "string" && request.reason.trim() !== "" ? request.reason.trim() : null;
      const answer = request.answer ?? null;
      const edits = (row.kind === "tool" || row.kind === "approval") && request.decision === "approve" ? editedArguments(row, request.edits) : undefined;
      // A tool call or approval answered in words (`respond`, or approvals-route `reject` with `response`): kept on the receipt and the row.
      const response = request.decision === "respond" && typeof request.response === "string" ? request.response.trim()
        : row.kind === "tool" && request.decision === "reject" ? toolResponseOf(request) : undefined;
      const calls = Object.hasOwn(request, "calls") ? request.calls : undefined;
      const verdict = calls === undefined ? request.decision : callDecisionVerdict(calls);
      const callDecisions = calls === undefined ? {} : { calls: { ...calls } };
      const summary = row.kind === "tool" ? toolDecisionSummary(row, request) : decisionSummary(row, request);
      const receipt = await this.receipts.append({
        id: receiptId, actor, action: "interrupt.resolve", operationId: batchExecution === undefined ? "resolveInterrupt" : "resolveInterrupts", summary,
        runId: row.runId, threadId: (state.devStore.runStoreExternal ? await state.devStore.records.threads.linkOf(row.runId) : state.devStore.threads.linkOf(row.runId))?.threadId ?? null, interruptId: row.id,
        detail: dispatch === undefined ? {
          kind: row.kind, nodeId: row.nodeId, key: row.key, decision: verdict, reason, answer, checkpointId: row.checkpointId,
          ...callDecisions,
          ...(edits === undefined ? {} : { edits }),
          ...(response === undefined ? {} : request.decision === "respond"
            ? { response, responseWithheld: false, deliveredAs: row.kind === "tool" ? "tool_result" : "workflow_step_output" }
            : { response }),
          ...(update === undefined || request.update === undefined ? {} : {
            update: { keys: Object.keys(request.update), runId: update.runId, asNode: update.write.asNode ?? null, checkpointId: update.write.planned.plan.checkpointId }
          }),
          // A thread run command's goto: the nodes the run that carries on runs first.
          ...(update === undefined || goto === undefined ? {} : { goto: { nodeIds: goto.targets.map((target) => target.node), runId: update.runId } })
        } : {
          kind: row.kind, nodeId: row.nodeId, key: row.key, decision: verdict, checkpointId: row.checkpointId, ...callDecisions, ...dispatch,
          // For a state update, the dispatch receipt identifies the run that took it, not the written keys.
          ...(update === undefined || request.update === undefined ? {} : {
            update: { runId: update.runId, asNode: update.write.asNode ?? null, checkpointId: update.write.planned.plan.checkpointId }
          })
        }
      }, false, undefined, row.input);
      const change = await this.rows.resolve(row.id, {
        decision: request.decision, reason, answer, ...(edits === undefined ? {} : { edits }), ...(response === undefined ? {} : { response }),
        actor: receipt.actor, resolvedAt: receipt.at,
        receiptId: receipt.id
      });
      // The serve user's name (else email) for the decision's record, in memory only: serve stores no part of that user.
      const actorDisplay = actorDisplayOf(route === undefined ? undefined : studioServerAuthUser(route));
      if (actorDisplay !== undefined) this.rememberDisplay(receipt.id, actorDisplay);
      this.interrupts.publish([change]);
      // Once the run has gone on, its next pauses (if any) get their rows.
      const runId = update?.runId ?? row.runId;
      void execution.completed.catch(() => undefined).then(() => this.interrupts.syncRun(runId)).catch(() => undefined);
      const decided = (await this.rows.get(row.id))!;
      return { interrupt: this.interrupts.external === undefined ? this.interrupts.view(decided) : await this.interrupts.viewRow(decided), receipt, execution, runId };
    } catch (error) {
      if (!taken) await this.rows.release(row.id, receiptId, this.now());
      // A tool call nobody waits on any more (its attempt ended) never waits again: its row is withdrawn.
      if (!taken && row.kind === "tool" && this.tools?.waiting(row.id) !== true) this.tools?.forget(row.runId, row.id);
      throw error;
    } finally { releaseReview?.(); release(); }
  }

  // A tool call waits inside its run's attempt: the decision goes straight to it, and the run carries on there.
  private deliverTool(
    state: StudioServerState, row: StudioInterruptRow, request: StudioInterruptResolveRequest, remote = false, actor: string = STUDIO_LOCAL_ACTOR
  ): Pick<StudioExecution, "completed"> {
    state.controls.deploymentStop?.assertRunning();
    // A call waiting in another server's attempt (a run store URL) already has its answer on the claimed row; that server delivers it.
    if (!remote && (this.tools === undefined || !this.tools.answer(row.id, toolAnswer(row, request, reviewerOf(row, request, actor))))) {
      throw new StudioProtocolError("invalid_run",
        `Run ${row.runId} no longer waits for this ${row.label ?? "tool"} call: it stopped before a decision (Continue asks again)`, 409,
        { interruptId: row.id, runId: row.runId });
    }
    return { completed: joinStudioRun(state, row.runId, NEVER).then(async () => (await state.devStore.runs.get(row.runId))!) };
  }

  /** A tool call that waits in another server's attempt can only be decided while that attempt is alive: its owner runs the run and still holds its lease. */
  private async assertRemoteToolWaits(state: StudioServerState, row: StudioInterruptRow): Promise<void> {
    const index = state.devStore.runStore.index;
    const entry = await index.get(row.runId);
    const asked = entry?.status === "running" ? studioRunOwnerLease(index, Object.hasOwn(entry, "owner") ? entry.owner : undefined) : undefined;
    const lease = asked === undefined ? undefined : await asked;
    if (entry?.status === "running" && studioRunOwnerAlive(entry.owner, lease)) return;
    this.tools?.forget(row.runId, row.id);
    throw new StudioProtocolError("invalid_run",
      `Run ${row.runId} no longer waits for this ${row.label ?? "tool"} call: it stopped before a decision (Continue asks again)`, 409,
      { interruptId: row.id, runId: row.runId });
  }

  // The run takes the decision once any earlier decision's attempt on it has finished, at the checkpoint it waits
  // at then. Resolves when the attempt has started (the run's claim on its record succeeded).
  private apply(state: StudioServerState, row: StudioInterruptRow, request: StudioInterruptDecisionRequest, route?: StudioRouteContext, goto?: StudioNativeGoto): Promise<Taken> {
    const previous = this.queues.get(row.runId) ?? Promise.resolve();
    const started = previous.catch(() => undefined).then(async () => {
      await joinStudioRun(state, row.runId, NEVER);
      const record = await state.devStore.runs.get(row.runId);
      const now = record === undefined ? undefined : interruptsOfRecord(record).find((item) => samePendingDecision(row, item));
      if (now === undefined) {
        throw new StudioProtocolError("invalid_run", `Run ${row.runId} no longer waits for ${row.nodeId}; nothing was decided`, 409,
          { interruptId: row.id, runId: row.runId });
      }
      checkDecision(now, request, record!.workflow, record);
      const effect = decisionEffect(row, request, now.checkpointId, record!.workflow);
      // A stop that landed while the decision waited its turn refuses it before admission (an update's included).
      state.controls.deploymentStop?.assertRunning();
      if (goto !== undefined && effect.kind !== "resume") {
        throw new StudioProtocolError("invalid_decision", `This decision cannot carry a goto: it does not resume run ${row.runId}`, 422,
          { field: "goto", runId: row.runId });
      }
      if ((request.update !== undefined || goto !== undefined) && row.kind === "approval") {
        throw new StudioProtocolError("invalid_decision", "Choose the approval separately from a state write or goto", 422, { field: "update" });
      }
      if ((request.update !== undefined || goto !== undefined) && effect.kind === "resume") {
        const update = await startDecisionUpdate(state, row.runId, request.update === undefined ? [] : [request.updatePairs ?? request.update], [effect.request], now.checkpointId, route, goto);
        return { ...update.execution, update };
      }
      // A decision with update or goto (above) takes neither switch: the 409 stands.
      const unfingerprinted = ownField(request, "allowUnfingerprintedCheckpoint") === true ? { allowUnfingerprintedCheckpoint: true as const } : {};
      const what: StudioExecutionRequest = effect.kind === "continue"
        ? { kind: "continue", runId: row.runId, request: { checkpointId: effect.checkpointId, ...unfingerprinted } }
        : { kind: "resume", runId: row.runId, request: { ...effect.request, ...unfingerprinted } };
      const admitted = await admitRunAction(state, row.runId, what.kind, route);
      let sent = what;
      try {
        sent = await answerAfterInterrupt(state, row, request, what, admitted.context.fixture);
        if (sent.kind === "resume" && isBridgeWorkflow(admitted.context.fixture.workflow) && admitted.threadId !== undefined && admitted.threadId !== null) {
          const entry = await state.devStore.runStore.index.get(row.runId);
          if (entry?.status === "waiting") {
            const expectedIds = row.key.startsWith("langgraph:id:") && row.key.length > "langgraph:id:".length ? [row.key.slice("langgraph:id:".length)] : [];
            await assertNativeHeadForResume(
              admitted.context.fixture.app as BridgePendingInterruptsApp | undefined,
              admitted.context.fixture.workflow,
              entry,
              row.runId,
              admitted.threadId,
              sent.request.checkpointId,
              expectedIds
            );
          }
        }
      } catch (error) { admitted.release?.(); throw error; }
      const execution = startAdmittedExecution(admitted.context, sent, admitted.release);
      await execution.started;
      return execution;
    });
    this.queues.set(row.runId, started.then((execution) => execution.completed).catch(() => undefined));
    return started;
  }

  private now(): string { return this.clock().toISOString(); }

  /**
   * The display name (else email) of the serve user who took the decision with this receipt, while this server runs; undefined
   * for a decision by anyone else, on another server, or before a restart (approvals/records.ts then derives it from the actor).
   */
  actorDisplayOf(receiptId: string): string | undefined { return this.displays.get(receiptId); }

  private rememberDisplay(receiptId: string, display: string): void {
    this.displays.set(receiptId, display);
    if (this.displays.size > ACTOR_DISPLAYS_KEPT) this.displays.delete(this.displays.keys().next().value!);
  }
}

/** Approval decisions cannot be promoted to a different checkpoint or changed review input. */
function samePendingDecision(row: StudioInterruptRow, pending: ReturnType<typeof interruptsOfRecord>[number]): boolean {
  if (row.kind !== pending.kind || row.key !== pending.key) return false;
  return row.kind !== "approval" || (row.approvalBinding !== undefined && row.approvalBinding === pending.approvalBinding);
}

/**
 * An answer to a bridged question whose answer-resume was cut off (the run is interrupted, its claim kept): Studio cannot
 * tell from its own records whether the answer reached the graph, so it asks the native thread. The same interrupt id still
 * pending: the answer goes out as a Continue that carries it. Gone: the run moved on, and nothing changes. Unreadable (no
 * read, no capability, unsupported, invalid): the request goes on as before and is refused as before.
 */
async function answerAfterInterrupt(
  state: StudioServerState, row: StudioInterruptRow, request: StudioInterruptResolveRequest, what: Taking,
  fixture: { readonly workflow: AgentWorkflow; readonly app?: unknown }
): Promise<Taking> {
  if (what.kind !== "resume" || row.kind !== "wait" || request.answer === undefined || !isBridgeWorkflow(fixture.workflow)) return what;
  const entry = await state.devStore.runStore.index.get(row.runId);
  const threadId = (state.devStore.runStoreExternal ? await state.devStore.records.threads.linkOf(row.runId) : state.devStore.threads.linkOf(row.runId))?.threadId;
  if (entry?.status !== "interrupted" || entry.lastCheckpointId === undefined || typeof threadId !== "string") return what;
  const native = await nativeQuestionState(fixture.app as BridgePendingInterruptsApp | undefined, fixture.workflow.metadata, threadId, row.key,
    // The waiting checkpoint carries no native id of its own: the native head is the newest one that does (the superstep before it).
    newestNativeHead(entry.checkpoints, entry.lastCheckpointId, (item) => bridgeReplayCheckpointId(item, fixture.workflow.id, threadId)));
  if (native === "busy") throw new StudioProtocolError("thread_busy", "The agent is busy; try again in a moment", 409, { interruptId: row.id, runId: row.runId, retryable: true });
  if (native === "moved") {
    throw new StudioProtocolError("invalid_run",
      "This question is no longer waiting in the agent (it may have been answered, or the thread moved on). Open the thread to see where it is.", 409,
      { interruptId: row.id, runId: row.runId });
  }
  if (native === "failed") throw new StudioProtocolError("invalid_run", "Couldn't read the agent's pending questions; try again.", 409, { interruptId: row.id, runId: row.runId, retryable: true });
  if (native === "unreadable") return what;
  return { kind: "continue", runId: row.runId, request: {
    checkpointId: entry.lastCheckpointId, ...(ownField(request, "allowUnfingerprintedCheckpoint") === true ? { allowUnfingerprintedCheckpoint: true } : {})
  }, answer: { key: row.key, value: request.answer } };
}

/** The graph the run runs (its index row's, or its stored record's): which pauses are a bridged LangGraph run's own. */
export async function workflowOfRun(state: StudioServerState, runId: string): Promise<AgentWorkflow | undefined> {
  return (await state.devStore.runStore.index.get(runId))?.workflow ?? (await state.devStore.runs.get(runId))?.workflow;
}

/** The 409 a decision gets once another one won: it names the winning receipt. */
export function alreadyResolved(row: StudioInterruptRow): StudioProtocolError {
  const resolution = row.resolution;
  const when = resolution === null ? "" : ` at ${resolution.resolvedAt}`;
  return new StudioProtocolError("interrupt_already_resolved", `Already decided by ${resolution?.actor ?? "someone"}${when}`, 409, {
    interruptId: row.id,
    receiptId: resolution?.receiptId ?? row.claimId,
    decision: resolution?.decision ?? null,
    reason: resolution?.reason ?? null,
    actor: resolution?.actor ?? null,
    resolvedAt: resolution?.resolvedAt ?? null
  });
}

/** The serve user's display name, else email (actorDisplayOf). */
export function actorDisplayOf(user: ServeAuthUser | undefined): string | undefined {
  const display = user === undefined || !Object.hasOwn(user, "display") ? undefined : user.display;
  if (display === undefined) return undefined;
  const name = Object.hasOwn(display, "name") ? display.name : undefined;
  const email = Object.hasOwn(display, "email") ? display.email : undefined;
  return name !== undefined && name !== "" ? name : email !== undefined && email !== "" ? email : undefined;
}

/**
 * Who Core records as the reviewer of a tool call: the deciding actor for a respond or an approve with edited arguments,
 * and `local` for a plain approve or reject (as before).
 */
function reviewerOf(row: StudioInterruptRow, request: StudioInterruptResolveRequest, actor: string): string {
  if (request.decision === "respond") return actor;
  return request.decision === "approve" && editedArguments(row, Object.hasOwn(request, "edits") ? request.edits : undefined) !== undefined ? actor : "local";
}
