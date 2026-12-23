import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FileAgentMailboxStore,
  FileSubagentSessionStore,
  InMemoryTraceSink,
  SubagentSupervisor,
  agentMailboxDeliveryToJson,
  createDelegatedWorkSessionFromSubagentSession,
  delegatedWorkerAdapterManifestToJson,
  omegaDelegatedWorkArtifactRecordToJson,
  type AgentMailboxAcknowledgementStatus,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type AgentMessageIntent,
  type CreateAgentMailboxDeliveryInput,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkerAdapterManifest,
  type OmegaDelegatedWorkerAdapterRecord,
  type SubagentSessionRecord,
  teeWithDefaultTraceEgress
} from "@omega/core";
import {
  agentMailboxAcknowledgementStatusFromCli,
  agentMailboxDeliveryTask,
  agentMailboxReference,
  agentMailboxSessionIdFromArgs,
  agentMessageIntentFromCli
} from "./agent-mailbox-command.js";
import { acknowledgeMailboxWithLockRetry } from "./agent-mailbox-ack-retry.js";
import {
  createDelegatedWorkMailboxWorkerEventStreamParser,
  type DelegatedWorkMailboxWorkerEvent, type DelegatedWorkMailboxWorkerEventProgress, type DelegatedWorkMailboxWorkerEventStreamParser
} from "./delegated-work-mailbox-events.js";
import {
  delegatedWorkMailboxWorkerControlAnswerCommandMs, delegatedWorkMailboxWorkerControlEnv,
  delegatedWorkMailboxWorkerControlFilePath,
  delegatedWorkMailboxWorkerControlResponderProfile,
  delegatedWorkMailboxWorkerEventSettleMs,
  type DelegatedWorkMailboxWorkerControlResponderProfile
} from "./delegated-work-mailbox-control.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import type { DelegatedWorkMailboxWorkerResolution } from "./delegated-work-mailbox-worker-helpers.js";
import { redactingSubagentSessionStore, subagentRedactionSecrets, subagentSandboxFromArgs } from "./subagent-env-policy.js";

interface ServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

interface DelegatedWorkMailboxLoopConfig {
  readonly watch: boolean;
  readonly pollMs: number;
  readonly maxDeliveries?: number;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePolls?: number;
}

type DelegatedWorkMailboxStopReason = "max-deliveries" | "idle" | "idle-timeout" | "max-idle-polls" | "failure";

export interface DelegatedWorkMailboxRunCommandDeps {
  readonly mailboxRunValueFlags: readonly string[];
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly optionalInt: (args: string[], flag: string) => number | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly jsonObjectArg: (args: string[], flag: string) => JsonObject | undefined;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly sanitizeCliId: (value: string) => string;
  readonly writeJson: (value: unknown) => void;
  readonly delegatedWorkStorePath: (args: string[]) => string;
  readonly delegatedWorkMailboxStorePath: (args: string[]) => string;
  readonly delegatedWorkMailboxLoopConfig: (args: string[]) => DelegatedWorkMailboxLoopConfig;
  readonly delegatedWorkMailboxWorkerFromArgs: (
    args: string[],
    task: string,
    delivery?: AgentMailboxDelivery,
    remote?: { readonly serverUrl: string; readonly auth: ServerAuth }
  ) => Promise<DelegatedWorkMailboxWorkerResolution>;
  readonly delegatedWorkMailboxRecordId: (args: string[], delivery: AgentMailboxDelivery, index: number, maxDeliveries: number | undefined) => string | undefined;
  readonly delegatedWorkMailboxInteractiveTurnDeliveryInput: (input: {
    readonly args: string[];
    readonly session: AgentMailboxSession;
    readonly delivery: AgentMailboxDelivery;
    readonly claimerId: string;
    readonly claimerKind: string;
    readonly kind: "delegation" | "progress" | "question" | "answer" | "result" | "review" | "control" | "event";
    readonly content: JsonValue;
    readonly intent?: AgentMessageIntent;
    readonly contextRefs?: readonly string[];
    readonly memoryRefs?: readonly string[];
    readonly evidenceRefs?: readonly string[];
    readonly artifactRefs?: readonly string[];
    readonly traceRefs?: readonly string[];
    readonly messageIdSuffix?: string;
    readonly allowContentOverride?: boolean;
    readonly fromId?: string;
    readonly fromKind?: string;
    readonly toId?: string;
    readonly toKind?: string;
    readonly parentDeliveryId?: string;
    readonly metadata?: JsonObject;
  }) => CreateAgentMailboxDeliveryInput;
  readonly delegatedWorkMailboxMaybeAnswerWorkerQuestion: (input: {
    readonly args: string[];
    readonly session: AgentMailboxSession;
    readonly delivery: AgentMailboxDelivery;
    readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
    readonly workerEventDelivery: AgentMailboxDelivery;
    readonly claimerId: string;
    readonly claimerKind: string;
    readonly controlFilePath?: string;
    readonly responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile;
    readonly recordId?: string;
    readonly liveSubagentSessionId?: string;
    readonly transport?: "server";
    readonly cwd: string;
    readonly appendDelivery: (delivery: CreateAgentMailboxDeliveryInput) => Promise<AgentMailboxDelivery>;
  }) => Promise<AgentMailboxDelivery | undefined>;
  readonly delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer: (input: {
    readonly args: string[];
    readonly serverUrl: string;
    readonly auth: ServerAuth;
    readonly session: AgentMailboxSession;
    readonly delivery: AgentMailboxDelivery;
    readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
    readonly workerEventDelivery: AgentMailboxDelivery;
    readonly claimerId: string;
    readonly claimerKind: string;
    readonly controlFilePath?: string;
    readonly recordId?: string;
    readonly liveSubagentSessionId?: string;
  }) => Promise<AgentMailboxDelivery | undefined>;
  readonly delegatedWorkMailboxMaybePollHostedWorkerControlAnswer: DelegatedWorkMailboxRunCommandDeps["delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer"];
  readonly delegatedWorkMailboxShouldEmitInteractiveTurns: (args: string[]) => boolean;
  readonly delegatedWorkMailboxShouldParseWorkerEvents: (args: string[]) => boolean;
  readonly delegatedWorkMailboxLoweringOptions: (
    args: string[],
    session: AgentMailboxSession,
    delivery: AgentMailboxDelivery,
    manifest: OmegaDelegatedWorkerAdapterManifest | undefined,
    adapterRecord?: OmegaDelegatedWorkerAdapterRecord
  ) => NonNullable<Parameters<typeof createDelegatedWorkSessionFromSubagentSession>[1]>;
  readonly delegatedWorkSubagentSessionSummary: (record: SubagentSessionRecord) => JsonObject;
  readonly normalizeServerUrl: (input: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => ServerAuth;
  readonly getRemoteAgentMailboxSession: (serverUrl: string, auth: ServerAuth, sessionId: string) => Promise<AgentMailboxSession>;
  readonly claimRemoteAgentMailboxDelivery: (serverUrl: string, auth: ServerAuth, sessionId: string, input: JsonObject) => Promise<AgentMailboxDelivery | undefined>;
  readonly appendRemoteAgentMailboxDelivery: (serverUrl: string, auth: ServerAuth, sessionId: string, input: JsonObject) => Promise<AgentMailboxDelivery>;
  readonly acknowledgeRemoteAgentMailboxDelivery: (serverUrl: string, auth: ServerAuth, deliveryId: string, input: JsonObject) => Promise<AgentMailboxDelivery>;
  readonly saveRemoteDelegatedWorkArtifactRecord: (serverUrl: string, auth: ServerAuth, input: JsonObject) => Promise<OmegaDelegatedWorkArtifactRecord>; /** Called for each delivery that failed. `stops`: a failure so far may meet the next delivery too. `lasts`: the delivery is finished, so no retry makes up for it. */ readonly onDeliveryFailed?: (failure: { readonly stops: boolean; readonly lasts: boolean }) => void;
}

export async function delegatedWorkMailboxRunCommand(
  args: string[],
  deps: DelegatedWorkMailboxRunCommandDeps
): Promise<number> {
  const {
    valueAfter,
    valuesAfter,
    optionalInt,
    hasFlag,
    jsonObjectArg,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    delegatedWorkMailboxLoopConfig,
    delegatedWorkMailboxWorkerFromArgs,
    delegatedWorkMailboxRecordId,
    delegatedWorkMailboxInteractiveTurnDeliveryInput,
    delegatedWorkMailboxMaybeAnswerWorkerQuestion,
    delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer,
    delegatedWorkMailboxMaybePollHostedWorkerControlAnswer,
    delegatedWorkMailboxShouldEmitInteractiveTurns,
    delegatedWorkMailboxShouldParseWorkerEvents,
    delegatedWorkMailboxLoweringOptions,
    delegatedWorkSubagentSessionSummary,
    normalizeServerUrl,
    serverAuthFromArgs,
    getRemoteAgentMailboxSession,
    claimRemoteAgentMailboxDelivery,
    appendRemoteAgentMailboxDelivery,
    acknowledgeRemoteAgentMailboxDelivery,
    saveRemoteDelegatedWorkArtifactRecord
  } = deps;
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkMailboxRunRemote(args, remoteServerUrl, deps);
  }

  const mailboxStorePath = delegatedWorkMailboxStorePath(args);
  const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
  const sessionId = agentMailboxSessionIdFromArgs(args, deps.mailboxRunValueFlags);
  const toId = valueAfter(args, "--to") ?? valueAfter(args, "--to-id") ?? valueAfter(args, "--worker") ?? valueAfter(args, "--worker-id") ?? "agent:worker";
  const claimerId = valueAfter(args, "--claimer") ?? valueAfter(args, "--claimer-id") ?? toId;
  const claimerKind = valueAfter(args, "--claimer-kind") ?? "subagent";
  const loop = delegatedWorkMailboxLoopConfig(args);
  const workerEventSettleMs = delegatedWorkMailboxWorkerEventSettleMs(args);
  const traceOut = valueAfter(args, "--trace-out");
  const workStorePath = delegatedWorkStorePath(args);
  const subagentSessionStorePath = valueAfter(args, "--subagent-session-store") ??
    valueAfter(args, "--session-store") ??
    ".omega/subagent-sessions.json";
  const results: JsonObject[] = [];
  const trace = new InMemoryTraceSink();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  let idlePolls = 0;
  let stopReason: DelegatedWorkMailboxStopReason = "idle";
  let failure = false, stops = false; // stops: a failure that may meet the next delivery too

  while (loop.maxDeliveries === undefined || results.length < loop.maxDeliveries) {
    const session = await mailboxStore.getSession(sessionId);
    if (session === undefined) {
      throw new Error(`Agent mailbox session not found: ${sessionId}`);
    }
    const delivery = await mailboxStore.claimNextDelivery({
      sessionId,
      toId,
      ...(valueAfter(args, "--intent") !== undefined ? { intent: agentMessageIntentFromCli(valueAfter(args, "--intent")!) } : {}),
      ...(valueAfter(args, "--thread-id") !== undefined ? { threadId: valueAfter(args, "--thread-id")! } : {}),
      ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {})
    }, agentMailboxReference(claimerId, claimerKind), {
      ...(optionalInt(args, "--lease-ms") !== undefined ? { leaseMs: optionalInt(args, "--lease-ms")! } : {}),
      ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-mailbox-run"
      }
    });
    if (delivery === undefined) {
      idlePolls += 1;
      if (!loop.watch) {
        stopReason = "idle";
        break;
      }
      if (loop.idleTimeoutMs !== undefined && Date.now() - startedAtMs >= loop.idleTimeoutMs) {
        stopReason = "idle-timeout";
        break;
      }
      if (loop.maxIdlePolls !== undefined && idlePolls >= loop.maxIdlePolls) {
        stopReason = "max-idle-polls";
        break;
      }
      await sleep(loop.pollMs);
      continue;
    }
    idlePolls = 0;

    const worker = await delegatedWorkMailboxWorkerFromArgs(args, agentMailboxDeliveryTask(delivery, session, args), delivery);
    const cwd = path.resolve(valueAfter(args, "--cwd") ?? worker.cwd ?? process.cwd());
    const recordId = delegatedWorkMailboxRecordId(args, delivery, results.length, loop.maxDeliveries);
    const workerControlResponder = await delegatedWorkMailboxWorkerControlResponderProfile(args, cwd);
    const workerControlFilePath = delegatedWorkMailboxWorkerControlFilePath(args, cwd, delivery, workerControlResponder);
    const workerControlEnv = delegatedWorkMailboxWorkerControlEnv(workerControlFilePath);
    let liveSubagentSessionId: string | undefined; const workerControlAnswerMs = delegatedWorkMailboxWorkerControlAnswerCommandMs(args, workerControlResponder);
    const interactiveWorkerEventDeliveries: AgentMailboxDelivery[] = [];
    const workerEventParser = delegatedWorkMailboxShouldParseWorkerEvents(args)
      ? createDelegatedWorkMailboxWorkerEventStreamParser(args, async (workerEvent, signal, reached) => {
          const workerEventDelivery = await mailboxStore.appendDelivery(delegatedWorkMailboxInteractiveTurnDeliveryInput({
            args,
            session,
            delivery,
            claimerId,
            claimerKind,
            kind: workerEvent.kind,
            content: workerEvent.content,
            ...(workerEvent.intent !== undefined ? { intent: workerEvent.intent } : {}),
            contextRefs: workerEvent.contextRefs,
            memoryRefs: workerEvent.memoryRefs,
            traceRefs: workerEvent.traceRefs,
            evidenceRefs: [
              ...workerEvent.evidenceRefs,
              ...(recordId !== undefined ? [`omega://delegated-work-artifact-records/${recordId}`] : []),
              `omega://agent-mailbox-deliveries/${delivery.id}`
            ],
            artifactRefs: [
              ...workerEvent.artifactRefs,
              ...(liveSubagentSessionId !== undefined ? [`omega://subagent-sessions/${liveSubagentSessionId}/replay`] : [])
            ],
            messageIdSuffix: `worker-event-${workerEvent.index}`,
            allowContentOverride: false,
            metadata: {
              ...workerEvent.metadata,
              stage: "worker_event",
              live: true,
              ...(liveSubagentSessionId !== undefined ? { subagentSessionId: liveSubagentSessionId } : {}),
              ...(recordId !== undefined ? { delegatedWorkRecordId: recordId } : {})
            }
          }));
          interactiveWorkerEventDeliveries.push(workerEventDelivery); reached("stored", workerControlAnswerMs);
          const answerDelivery = await delegatedWorkMailboxMaybeAnswerWorkerQuestion({
            args,
            session,
            delivery,
            workerEvent,
            workerEventDelivery,
            claimerId,
            claimerKind,
            ...(workerControlFilePath !== undefined ? { controlFilePath: workerControlFilePath } : {}),
            ...(workerControlResponder !== undefined ? { responderProfile: workerControlResponder } : {}),
            ...(recordId !== undefined ? { recordId } : {}),
            ...(liveSubagentSessionId !== undefined ? { liveSubagentSessionId } : {}),
            cwd,
            appendDelivery: reachingAnswer(reached, (input) => { signal.throwIfAborted(); return mailboxStore.appendDelivery(input); })
          });
          if (answerDelivery !== undefined) {
            interactiveWorkerEventDeliveries.push(answerDelivery);
          }
        }, workerEventSettleMs, (seconds) => { warnOfEndlessAnswerCommand(delivery, seconds); }, (event, reason) => { warnOfUnfinishedAnswer(delivery, event.content, reason, subagentRedactionSecrets(args, worker.profile.env)); })
      : undefined;
    const interactiveProgressDelivery = delegatedWorkMailboxShouldEmitInteractiveTurns(args)
      ? await mailboxStore.appendDelivery(delegatedWorkMailboxInteractiveTurnDeliveryInput({
          args,
          session,
          delivery,
          claimerId,
          claimerKind,
          kind: "progress",
          content: `Mailbox worker ${claimerId} started delivery ${delivery.id}.`,
          evidenceRefs: [`omega://agent-mailbox-deliveries/${delivery.id}`],
          metadata: {
            stage: "started"
          }
        }))
      : undefined;
    const supervisor = new SubagentSupervisor({
      store: redactingSubagentSessionStore(new FileSubagentSessionStore(subagentSessionStorePath), subagentRedactionSecrets(args, worker.profile.env))
    });
    const sandbox = subagentSandboxFromArgs(args, cwd);
    let subagentSession: SubagentSessionRecord;
    try {
      const started = await supervisor.start({
        task: worker.task,
        profile: worker.profile,
        sandbox,
        trace: teeWithDefaultTraceEgress(trace),
        parent: {
          traceId: valueAfter(args, "--trace-id") ?? `trace_mailbox_${sanitizeCliId(sessionId)}`,
          runId: valueAfter(args, "--run-id") ?? `run_mailbox_${sanitizeCliId(delivery.id)}`,
          sessionId
        },
        ...(worker.stdin !== undefined ? { stdin: worker.stdin } : {}),
        ...(worker.timeoutMs !== undefined ? { timeoutMs: worker.timeoutMs } : {}),
        ...(workerControlEnv !== undefined ? { env: workerControlEnv } : {}),
        ...(workerEventParser !== undefined ? {
          onStdoutChunk: (chunk: string) => { void workerEventParser.onChunk("stdout", chunk); },
          onStderrChunk: (chunk: string) => { void workerEventParser.onChunk("stderr", chunk); }
        } : {}),
        metadata: {
          source: "omega-cli",
          surface: "delegated-work-mailbox-run",
          workspace: cwd,
          mailboxSessionId: session.id,
          mailboxDeliveryId: delivery.id,
          mailboxMessageId: delivery.message.id,
          mailboxThreadId: delivery.threadId ?? "",
          mailboxFromId: delivery.message.from.id,
          mailboxToId: delivery.message.to.id,
          ...(worker.manifest !== undefined ? { workerAdapterId: worker.manifest.adapterId } : {}),
          ...(worker.workerAdapterRouteSource !== undefined ? { workerAdapterRouteSource: worker.workerAdapterRouteSource } : {})
        }
      });
      liveSubagentSessionId = started.id;
      subagentSession = await supervisor.wait(started.id);
      if (workerEventParser !== undefined) {
        await workerEventParser.close();
        warnOfUndeliveredWorkerEvents(workerEventParser, subagentSession.id, subagentSessionStorePath);
      }
    } finally {
      supervisor.dispose();
    }
    const undeliveredWorkerEvents = workerEventParser?.undelivered.length ?? 0, undeliveredNote = undeliveredWorkerEventsNote(workerEventParser);

    const loweringOptions = delegatedWorkMailboxLoweringOptions(args, session, delivery, worker.manifest, worker.adapterRecord);
    const artifact = createDelegatedWorkSessionFromSubagentSession(subagentSession, loweringOptions);
    const createdAt = valueAfter(args, "--created-at");
    const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
    const record = await withDelegatedWorkArtifactStore(workStorePath, (store) => store.save({
      ...(recordId !== undefined ? { id: recordId } : {}),
      artifact,
      source: valueAfter(args, "--source") ?? (worker.manifest !== undefined ? "mailbox-worker-adapter" : "mailbox-worker"),
      tags: uniqueCliStrings([
        "mailbox-worker",
        session.id,
        delivery.id,
        ...(worker.manifest !== undefined ? [worker.manifest.adapterId] : []),
        ...valuesAfter(args, "--tag")
      ]),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
    }));

    const defaultAckStatus: AgentMailboxAcknowledgementStatus = subagentSession.status === "succeeded" ? "handled" : "failed";
    const ackStatus = valueAfter(args, "--ack-status") !== undefined
      ? agentMailboxAcknowledgementStatusFromCli(valueAfter(args, "--ack-status")!)
      : defaultAckStatus;
    const acknowledged = await acknowledgeMailboxWithLockRetry(() =>
      mailboxStore.acknowledgeDelivery(delivery.id, {
        by: agentMailboxReference(claimerId, claimerKind),
        status: ackStatus,
        ...(valueAfter(args, "--ack-at") !== undefined ? { at: valueAfter(args, "--ack-at")! } : {}),
        summary: withNote(valueAfter(args, "--ack-summary") ??
          `Mailbox worker ${subagentSession.status}; delegated-work record ${record.id}.`, undeliveredNote),
        evidenceRefs: uniqueCliStrings([
          `omega://delegated-work-artifact-records/${record.id}`,
          ...valuesAfter(args, "--ack-evidence-ref")
        ]),
        artifactRefs: uniqueCliStrings([
          `omega://subagent-sessions/${subagentSession.id}/replay`,
          ...valuesAfter(args, "--ack-artifact-ref")
        ]),
        metadata: {
          subagentSessionId: subagentSession.id,
          delegatedWorkRecordId: record.id,
          mailboxSessionId: session.id,
          mailboxDeliveryId: delivery.id,
          ...(worker.manifest !== undefined ? { workerAdapterId: worker.manifest.adapterId } : {}),
          ...(worker.workerAdapterRouteSource !== undefined ? { workerAdapterRouteSource: worker.workerAdapterRouteSource } : {})
        }
      })
    );
    const workerEventParseResult = workerEventParser !== undefined
      ? { events: workerEventParser.events, errors: workerEventParser.errors }
      : { events: [], errors: [] };
    const interactiveResultDelivery = delegatedWorkMailboxShouldEmitInteractiveTurns(args)
      ? await mailboxStore.appendDelivery(delegatedWorkMailboxInteractiveTurnDeliveryInput({
          args,
          session,
          delivery,
          claimerId,
          claimerKind,
          kind: "result",
          content: `Mailbox worker ${subagentSession.status}; delegated-work record ${record.id}.`,
          evidenceRefs: [
            `omega://delegated-work-artifact-records/${record.id}`,
            `omega://agent-mailbox-deliveries/${delivery.id}`,
            ...valuesAfter(args, "--ack-evidence-ref")
          ],
          artifactRefs: [
            `omega://subagent-sessions/${subagentSession.id}/replay`,
            ...valuesAfter(args, "--ack-artifact-ref")
          ],
          metadata: {
            stage: "finished",
            subagentSessionId: subagentSession.id,
            subagentStatus: subagentSession.status,
            delegatedWorkRecordId: record.id,
            acknowledgementStatus: acknowledged.status
          }
        }))
      : undefined;

    const result = cleanCliJson({
      claimed: true,
      mailboxStorePath,
      delegatedWorkStorePath: workStorePath,
      subagentSessionStorePath,
      workerAdapter: worker.manifest !== undefined ? delegatedWorkerAdapterManifestToJson(worker.manifest) : undefined,
      workerAdapterRouteSource: worker.workerAdapterRouteSource,
      delivery: agentMailboxDeliveryToJson(delivery),
      subagentSession: delegatedWorkSubagentSessionSummary(subagentSession),
      record: omegaDelegatedWorkArtifactRecordToJson(record),
      acknowledgement: agentMailboxDeliveryToJson(acknowledged),
      interactiveTurns: [interactiveProgressDelivery, ...interactiveWorkerEventDeliveries, interactiveResultDelivery]
        .filter((turn): turn is AgentMailboxDelivery => turn !== undefined)
        .map(agentMailboxDeliveryToJson),
      ...(workerEventParseResult.errors.length > 0 ? { workerEventParseErrors: workerEventParseResult.errors } : {}),
      ...(workerEventParseResult.events.length > 0 ? { workerEvents: workerEventParseResult.events.length } : {}),
      ...(undeliveredWorkerEvents > 0 ? { workerEventsUndelivered: undeliveredWorkerEvents } : {}),
      ...(workerEventParser !== undefined && workerEventParser.undeliveredAnswers.length > 0 ? { workerAnswersUndelivered: workerEventParser.undeliveredAnswers.length } : {}),
      ...(workerEventParser !== undefined && workerEventParser.unfinishedAnswers.length > 0 ? { workerAnswersIncomplete: workerEventParser.unfinishedAnswers.length } : {})
    });
    results.push(result);
    if (subagentSession.status !== "succeeded" || undeliveredNote !== "") {
      failure = true; const stopsHere = subagentSession.status !== "succeeded" || mailboxRefused(workerEventParser) || workerEventParser?.gaveUp === true; stops ||= stopsHere; deps.onDeliveryFailed?.({ stops, lasts: ackStatus !== "failed" && ackStatus !== "blocked" });
      // A watcher goes on when the worker succeeded and only its events were not confirmed: the
      // delivery is acknowledged, so its paid work does not run again. A failed worker stops it.
      const watchesOn = loop.watch && subagentSession.status === "succeeded" && mailboxRefused(workerEventParser);
      if (stopsHere && !watchesOn && !hasFlag(args, "--continue-on-failure")) {
        stopReason = "failure";
        break;
      }
    }
  }
  if (!stops && loop.maxDeliveries !== undefined && results.length >= loop.maxDeliveries) {
    stopReason = "max-deliveries";
  }

  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  const endedAtMs = Date.now();
  const loopSummary = {
    processed: results.length,
    idlePolls,
    stoppedReason: stopReason,
    startedAt,
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: endedAtMs - startedAtMs,
    watch: loop.watch
  };
  if (!hasFlag(args, "--quiet") && hasFlag(args, "--json")) {
    writeJson({
      mailboxStorePath,
      delegatedWorkStorePath: workStorePath,
      subagentSessionStorePath,
      ...loopSummary,
      ...(results.length === 0 ? { claimed: false, sessionId, toId } : {}),
      results,
      traceEvents: trace.events.length,
      ...(traceOut !== undefined ? { traceOut } : {})
    });
  } else if (!hasFlag(args, "--quiet")) {
    if (results.length === 0) {
      process.stdout.write(`No claimable mailbox delivery for ${toId} in ${sessionId}.\n`);
    }
    for (const result of results) {
      const record = result.record as { readonly id?: string; readonly status?: string };
      const subagentSession = result.subagentSession as { readonly id?: string; readonly status?: string };
      process.stdout.write(`Mailbox delivery processed: record=${record.id ?? "unknown"} session=${subagentSession.id ?? "unknown"} status=${subagentSession.status ?? record.status ?? "unknown"}\n`);
    }
  }
  return failure ? 1 : 0;
}

async function delegatedWorkMailboxRunRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkMailboxRunCommandDeps
): Promise<number> {
  const {
    valueAfter,
    valuesAfter,
    optionalInt,
    hasFlag,
    jsonObjectArg,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    delegatedWorkMailboxLoopConfig,
    delegatedWorkMailboxWorkerFromArgs,
    delegatedWorkMailboxRecordId,
    delegatedWorkMailboxInteractiveTurnDeliveryInput,
    delegatedWorkMailboxMaybeAnswerWorkerQuestion,
    delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer,
    delegatedWorkMailboxMaybePollHostedWorkerControlAnswer,
    delegatedWorkMailboxShouldEmitInteractiveTurns,
    delegatedWorkMailboxShouldParseWorkerEvents,
    delegatedWorkMailboxLoweringOptions,
    delegatedWorkSubagentSessionSummary,
    normalizeServerUrl,
    serverAuthFromArgs,
    getRemoteAgentMailboxSession,
    claimRemoteAgentMailboxDelivery,
    appendRemoteAgentMailboxDelivery,
    acknowledgeRemoteAgentMailboxDelivery,
    saveRemoteDelegatedWorkArtifactRecord
  } = deps;
  const serverUrl = normalizeServerUrl(serverUrlInput);
  const auth = serverAuthFromArgs(args);
  const sessionId = agentMailboxSessionIdFromArgs(args, deps.mailboxRunValueFlags);
  const toId = valueAfter(args, "--to") ?? valueAfter(args, "--to-id") ?? valueAfter(args, "--worker") ?? valueAfter(args, "--worker-id") ?? "agent:worker";
  const claimerId = valueAfter(args, "--claimer") ?? valueAfter(args, "--claimer-id") ?? toId;
  const claimerKind = valueAfter(args, "--claimer-kind") ?? "subagent";
  const loop = delegatedWorkMailboxLoopConfig(args);
  const workerEventSettleMs = delegatedWorkMailboxWorkerEventSettleMs(args);
  const traceOut = valueAfter(args, "--trace-out");
  const subagentSessionStorePath = valueAfter(args, "--subagent-session-store") ??
    valueAfter(args, "--session-store") ??
    ".omega/subagent-sessions.json";
  const results: JsonObject[] = [];
  const trace = new InMemoryTraceSink();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  let idlePolls = 0;
  let stopReason: DelegatedWorkMailboxStopReason = "idle";
  let failure = false, stops = false; // stops: a failure that may meet the next delivery too

  while (loop.maxDeliveries === undefined || results.length < loop.maxDeliveries) {
    const session = await getRemoteAgentMailboxSession(serverUrl, auth, sessionId);
    const delivery = await claimRemoteAgentMailboxDelivery(serverUrl, auth, sessionId, cleanCliJson({
      to: toId,
      claimer: agentMailboxReference(claimerId, claimerKind),
      ...(valueAfter(args, "--intent") !== undefined ? { intent: agentMessageIntentFromCli(valueAfter(args, "--intent")!) } : {}),
      ...(valueAfter(args, "--thread-id") !== undefined ? { threadId: valueAfter(args, "--thread-id")! } : {}),
      ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
      ...(optionalInt(args, "--lease-ms") !== undefined ? { leaseMs: optionalInt(args, "--lease-ms")! } : {}),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-mailbox-run",
        transport: "server"
      }
    }));
    if (delivery === undefined) {
      idlePolls += 1;
      if (!loop.watch) {
        stopReason = "idle";
        break;
      }
      if (loop.idleTimeoutMs !== undefined && Date.now() - startedAtMs >= loop.idleTimeoutMs) {
        stopReason = "idle-timeout";
        break;
      }
      if (loop.maxIdlePolls !== undefined && idlePolls >= loop.maxIdlePolls) {
        stopReason = "max-idle-polls";
        break;
      }
      await sleep(loop.pollMs);
      continue;
    }
    idlePolls = 0;

    const worker = await delegatedWorkMailboxWorkerFromArgs(args, agentMailboxDeliveryTask(delivery, session, args), delivery, { serverUrl, auth });
    const cwd = path.resolve(valueAfter(args, "--cwd") ?? worker.cwd ?? process.cwd());
    const recordId = delegatedWorkMailboxRecordId(args, delivery, results.length, loop.maxDeliveries);
    const workerControlResponder = await delegatedWorkMailboxWorkerControlResponderProfile(args, cwd);
    const workerControlFilePath = delegatedWorkMailboxWorkerControlFilePath(args, cwd, delivery, workerControlResponder);
    const workerControlEnv = delegatedWorkMailboxWorkerControlEnv(workerControlFilePath);
    let liveSubagentSessionId: string | undefined; const workerControlAnswerMs = delegatedWorkMailboxWorkerControlAnswerCommandMs(args, workerControlResponder);
    const interactiveWorkerEventDeliveries: AgentMailboxDelivery[] = [];
    const workerEventParser = delegatedWorkMailboxShouldParseWorkerEvents(args)
      ? createDelegatedWorkMailboxWorkerEventStreamParser(args, underOmegaServerSignal(async (workerEvent, reached) => {
          const workerEventDelivery = await appendRemoteAgentMailboxDelivery(serverUrl, auth, session.id, delegatedWorkMailboxInteractiveTurnDeliveryInput({
            args,
            session,
            delivery,
            claimerId,
            claimerKind,
            kind: workerEvent.kind,
            content: workerEvent.content,
            ...(workerEvent.intent !== undefined ? { intent: workerEvent.intent } : {}),
            contextRefs: workerEvent.contextRefs,
            memoryRefs: workerEvent.memoryRefs,
            traceRefs: workerEvent.traceRefs,
            evidenceRefs: [
              ...workerEvent.evidenceRefs,
              ...(recordId !== undefined ? [`omega://delegated-work-artifact-records/${recordId}`] : []),
              `omega://agent-mailbox-deliveries/${delivery.id}`
            ],
            artifactRefs: [
              ...workerEvent.artifactRefs,
              ...(liveSubagentSessionId !== undefined ? [`omega://subagent-sessions/${liveSubagentSessionId}/replay`] : [])
            ],
            messageIdSuffix: `worker-event-${workerEvent.index}`,
            allowContentOverride: false,
            metadata: {
              ...workerEvent.metadata,
              stage: "worker_event",
              transport: "server",
              live: true,
              ...(liveSubagentSessionId !== undefined ? { subagentSessionId: liveSubagentSessionId } : {}),
              ...(recordId !== undefined ? { delegatedWorkRecordId: recordId } : {})
            }
          }) as unknown as JsonObject);
          interactiveWorkerEventDeliveries.push(workerEventDelivery); reached("stored", workerControlAnswerMs);
          const answerDelivery = await delegatedWorkMailboxMaybeAnswerWorkerQuestion({
            args,
            session,
            delivery,
            workerEvent,
            workerEventDelivery,
            claimerId,
            claimerKind,
            ...(workerControlFilePath !== undefined ? { controlFilePath: workerControlFilePath } : {}),
            ...(workerControlResponder !== undefined ? { responderProfile: workerControlResponder } : {}),
            ...(recordId !== undefined ? { recordId } : {}),
            ...(liveSubagentSessionId !== undefined ? { liveSubagentSessionId } : {}),
            transport: "server",
            cwd,
            appendDelivery: reachingAnswer(reached, (input) => appendRemoteAgentMailboxDelivery(serverUrl, auth, session.id, input as unknown as JsonObject))
          });
          if (answerDelivery !== undefined) {
            interactiveWorkerEventDeliveries.push(answerDelivery);
          } else {
            let hostedAnswerDelivery = await delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer({
              args,
              serverUrl,
              auth,
              session,
              delivery,
              workerEvent,
              workerEventDelivery,
              claimerId,
              claimerKind,
              ...(workerControlFilePath !== undefined ? { controlFilePath: workerControlFilePath } : {}),
              ...(recordId !== undefined ? { recordId } : {}),
              ...(liveSubagentSessionId !== undefined ? { liveSubagentSessionId } : {})
            });
            if (hostedAnswerDelivery === undefined) {
              hostedAnswerDelivery = await delegatedWorkMailboxMaybePollHostedWorkerControlAnswer({
                args,
                serverUrl,
                auth,
                session,
                delivery,
                workerEvent,
                workerEventDelivery,
                claimerId,
                claimerKind,
                ...(workerControlFilePath !== undefined ? { controlFilePath: workerControlFilePath } : {}),
                ...(recordId !== undefined ? { recordId } : {}),
                ...(liveSubagentSessionId !== undefined ? { liveSubagentSessionId } : {})
              });
            }
            if (hostedAnswerDelivery !== undefined) {
              interactiveWorkerEventDeliveries.push(hostedAnswerDelivery);
            }
          }
        }), workerEventSettleMs, (seconds) => { warnOfEndlessAnswerCommand(delivery, seconds); }, (event, reason) => { warnOfUnfinishedAnswer(delivery, event.content, reason, subagentRedactionSecrets(args, worker.profile.env)); })
      : undefined;
    const interactiveProgressDelivery = delegatedWorkMailboxShouldEmitInteractiveTurns(args)
      ? await appendRemoteAgentMailboxDelivery(serverUrl, auth, session.id, delegatedWorkMailboxInteractiveTurnDeliveryInput({
          args,
          session,
          delivery,
          claimerId,
          claimerKind,
          kind: "progress",
          content: `Mailbox worker ${claimerId} started delivery ${delivery.id}.`,
          evidenceRefs: [`omega://agent-mailbox-deliveries/${delivery.id}`],
          metadata: {
            stage: "started",
            transport: "server"
          }
        }) as unknown as JsonObject)
      : undefined;
    const supervisor = new SubagentSupervisor({
      store: redactingSubagentSessionStore(new FileSubagentSessionStore(subagentSessionStorePath), subagentRedactionSecrets(args, worker.profile.env))
    });
    const sandbox = subagentSandboxFromArgs(args, cwd);
    let subagentSession: SubagentSessionRecord;
    try {
      const started = await supervisor.start({
        task: worker.task,
        profile: worker.profile,
        sandbox,
        trace: teeWithDefaultTraceEgress(trace),
        parent: {
          traceId: valueAfter(args, "--trace-id") ?? `trace_mailbox_${sanitizeCliId(sessionId)}`,
          runId: valueAfter(args, "--run-id") ?? `run_mailbox_${sanitizeCliId(delivery.id)}`,
          sessionId
        },
        ...(worker.stdin !== undefined ? { stdin: worker.stdin } : {}),
        ...(worker.timeoutMs !== undefined ? { timeoutMs: worker.timeoutMs } : {}),
        ...(workerControlEnv !== undefined ? { env: workerControlEnv } : {}),
        ...(workerEventParser !== undefined ? {
          onStdoutChunk: (chunk: string) => { void workerEventParser.onChunk("stdout", chunk); },
          onStderrChunk: (chunk: string) => { void workerEventParser.onChunk("stderr", chunk); }
        } : {}),
        metadata: {
          source: "omega-cli",
          surface: "delegated-work-mailbox-run",
          transport: "server",
          workspace: cwd,
          mailboxSessionId: session.id,
          mailboxDeliveryId: delivery.id,
          mailboxMessageId: delivery.message.id,
          mailboxThreadId: delivery.threadId ?? "",
          mailboxFromId: delivery.message.from.id,
          mailboxToId: delivery.message.to.id,
          ...(worker.manifest !== undefined ? { workerAdapterId: worker.manifest.adapterId } : {}),
          ...(worker.workerAdapterRouteSource !== undefined ? { workerAdapterRouteSource: worker.workerAdapterRouteSource } : {})
        }
      });
      liveSubagentSessionId = started.id;
      subagentSession = await supervisor.wait(started.id);
      if (workerEventParser !== undefined) {
        await workerEventParser.close();
        warnOfUndeliveredWorkerEvents(workerEventParser, subagentSession.id, subagentSessionStorePath);
      }
    } finally {
      supervisor.dispose();
    }
    const undeliveredWorkerEvents = workerEventParser?.undelivered.length ?? 0, undeliveredNote = undeliveredWorkerEventsNote(workerEventParser);

    const loweringOptions = delegatedWorkMailboxLoweringOptions(args, session, delivery, worker.manifest, worker.adapterRecord);
    const artifact = createDelegatedWorkSessionFromSubagentSession(subagentSession, loweringOptions);
    const createdAt = valueAfter(args, "--created-at");
    const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
    // Once the server has gone silent over the worker's events, the requests that close the delivery get the same limit.
    const afterWorker = <T>(request: () => Promise<T>): Promise<T> =>
      workerEventParser?.gaveUp === true ? withOmegaServerLimit(workerEventSettleMs, request) : request();
    const record = await afterWorker(() => saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, cleanCliJson({
      ...(recordId !== undefined ? { id: recordId } : {}),
      artifact,
      source: valueAfter(args, "--source") ?? (worker.manifest !== undefined ? "mailbox-worker-adapter" : "mailbox-worker"),
      tags: uniqueCliStrings([
        "mailbox-worker",
        session.id,
        delivery.id,
        "server",
        ...(worker.manifest !== undefined ? [worker.manifest.adapterId] : []),
        ...valuesAfter(args, "--tag")
      ]),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
    })));

    const defaultAckStatus: AgentMailboxAcknowledgementStatus = subagentSession.status === "succeeded" ? "handled" : "failed";
    const ackStatus = valueAfter(args, "--ack-status") !== undefined
      ? agentMailboxAcknowledgementStatusFromCli(valueAfter(args, "--ack-status")!)
      : defaultAckStatus;
    const acknowledged = await afterWorker(() => acknowledgeRemoteAgentMailboxDelivery(serverUrl, auth, delivery.id, cleanCliJson({
      by: agentMailboxReference(claimerId, claimerKind),
      status: ackStatus,
      ...(valueAfter(args, "--ack-at") !== undefined ? { at: valueAfter(args, "--ack-at")! } : {}),
      summary: withNote(valueAfter(args, "--ack-summary") ??
        `Mailbox worker ${subagentSession.status}; delegated-work record ${record.id}.`, undeliveredNote),
      evidenceRefs: uniqueCliStrings([
        `omega://delegated-work-artifact-records/${record.id}`,
        ...valuesAfter(args, "--ack-evidence-ref")
      ]),
      artifactRefs: uniqueCliStrings([
        `omega://subagent-sessions/${subagentSession.id}/replay`,
        ...valuesAfter(args, "--ack-artifact-ref")
      ]),
      metadata: {
        subagentSessionId: subagentSession.id,
        delegatedWorkRecordId: record.id,
        mailboxSessionId: session.id,
        mailboxDeliveryId: delivery.id,
        transport: "server",
        ...(worker.manifest !== undefined ? { workerAdapterId: worker.manifest.adapterId } : {}),
        ...(worker.workerAdapterRouteSource !== undefined ? { workerAdapterRouteSource: worker.workerAdapterRouteSource } : {})
      }
    })));
    const workerEventParseResult = workerEventParser !== undefined
      ? { events: workerEventParser.events, errors: workerEventParser.errors }
      : { events: [], errors: [] };
    const interactiveResultDelivery = delegatedWorkMailboxShouldEmitInteractiveTurns(args)
      ? await afterWorker(() => appendRemoteAgentMailboxDelivery(serverUrl, auth, session.id, delegatedWorkMailboxInteractiveTurnDeliveryInput({
          args,
          session,
          delivery,
          claimerId,
          claimerKind,
          kind: "result",
          content: `Mailbox worker ${subagentSession.status}; delegated-work record ${record.id}.`,
          evidenceRefs: [
            `omega://delegated-work-artifact-records/${record.id}`,
            `omega://agent-mailbox-deliveries/${delivery.id}`,
            ...valuesAfter(args, "--ack-evidence-ref")
          ],
          artifactRefs: [
            `omega://subagent-sessions/${subagentSession.id}/replay`,
            ...valuesAfter(args, "--ack-artifact-ref")
          ],
          metadata: {
            stage: "finished",
            transport: "server",
            subagentSessionId: subagentSession.id,
            subagentStatus: subagentSession.status,
            delegatedWorkRecordId: record.id,
            acknowledgementStatus: acknowledged.status
          }
        }) as unknown as JsonObject))
      : undefined;

    const result = cleanCliJson({
      claimed: true,
      serverUrl,
      subagentSessionStorePath,
      workerAdapter: worker.manifest !== undefined ? delegatedWorkerAdapterManifestToJson(worker.manifest) : undefined,
      workerAdapterRouteSource: worker.workerAdapterRouteSource,
      delivery: agentMailboxDeliveryToJson(delivery),
      subagentSession: delegatedWorkSubagentSessionSummary(subagentSession),
      record: omegaDelegatedWorkArtifactRecordToJson(record),
      acknowledgement: agentMailboxDeliveryToJson(acknowledged),
      interactiveTurns: [interactiveProgressDelivery, ...interactiveWorkerEventDeliveries, interactiveResultDelivery]
        .filter((turn): turn is AgentMailboxDelivery => turn !== undefined)
        .map(agentMailboxDeliveryToJson),
      ...(workerEventParseResult.errors.length > 0 ? { workerEventParseErrors: workerEventParseResult.errors } : {}),
      ...(workerEventParseResult.events.length > 0 ? { workerEvents: workerEventParseResult.events.length } : {}),
      ...(undeliveredWorkerEvents > 0 ? { workerEventsUndelivered: undeliveredWorkerEvents } : {}),
      ...(workerEventParser !== undefined && workerEventParser.undeliveredAnswers.length > 0 ? { workerAnswersUndelivered: workerEventParser.undeliveredAnswers.length } : {}),
      ...(workerEventParser !== undefined && workerEventParser.unfinishedAnswers.length > 0 ? { workerAnswersIncomplete: workerEventParser.unfinishedAnswers.length } : {})
    });
    results.push(result);
    if (subagentSession.status !== "succeeded" || undeliveredNote !== "") {
      failure = true; const stopsHere = subagentSession.status !== "succeeded" || mailboxRefused(workerEventParser) || workerEventParser?.gaveUp === true; stops ||= stopsHere; deps.onDeliveryFailed?.({ stops, lasts: ackStatus !== "failed" && ackStatus !== "blocked" });
      // A watcher goes on when the worker succeeded and only its events were not confirmed: the
      // delivery is acknowledged, so its paid work does not run again. A failed worker stops it.
      const watchesOn = loop.watch && subagentSession.status === "succeeded" && mailboxRefused(workerEventParser);
      if (stopsHere && !watchesOn && !hasFlag(args, "--continue-on-failure")) {
        stopReason = "failure";
        break;
      }
    }
  }
  if (!stops && loop.maxDeliveries !== undefined && results.length >= loop.maxDeliveries) {
    stopReason = "max-deliveries";
  }

  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  const endedAtMs = Date.now();
  const loopSummary = {
    processed: results.length,
    idlePolls,
    stoppedReason: stopReason,
    startedAt,
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: endedAtMs - startedAtMs,
    watch: loop.watch
  };
  if (!hasFlag(args, "--quiet") && hasFlag(args, "--json")) {
    writeJson({
      serverUrl,
      subagentSessionStorePath,
      ...loopSummary,
      ...(results.length === 0 ? { claimed: false, sessionId, toId } : {}),
      results,
      traceEvents: trace.events.length,
      ...(traceOut !== undefined ? { traceOut } : {})
    });
  } else if (!hasFlag(args, "--quiet")) {
    if (results.length === 0) {
      process.stdout.write(`No claimable hosted mailbox delivery for ${toId} in ${sessionId}.\n`);
    }
    for (const result of results) {
      const record = result.record as { readonly id?: string; readonly status?: string };
      const subagentSession = result.subagentSession as { readonly id?: string; readonly status?: string };
      process.stdout.write(`Hosted mailbox delivery processed: record=${record.id ?? "unknown"} session=${subagentSession.id ?? "unknown"} status=${subagentSession.status ?? record.status ?? "unknown"}\n`);
    }
  }
  return failure ? 1 : 0;
}

/** Binds the server requests made while one event is delivered to the parser's signal, so that giving up on the event stops them. */
function underOmegaServerSignal(
  deliver: (event: DelegatedWorkMailboxWorkerEvent, reached: DelegatedWorkMailboxWorkerEventProgress) => Promise<void>
): (event: DelegatedWorkMailboxWorkerEvent, signal: AbortSignal, reached: DelegatedWorkMailboxWorkerEventProgress) => Promise<void> {
  return (event, signal, reached) => withOmegaServerSignal(signal, () => deliver(event, reached));
}

/** Reports when the answer to a worker's question is sent and when it is stored: the command that made it has then finished. */
function reachingAnswer(
  reached: DelegatedWorkMailboxWorkerEventProgress,
  append: (input: CreateAgentMailboxDeliveryInput) => Promise<AgentMailboxDelivery>
): (input: CreateAgentMailboxDeliveryInput) => Promise<AgentMailboxDelivery> {
  return async (input) => {
    reached("answering");
    const answer = await append(input);
    reached("stored");
    return answer;
  };
}

type UndeliveredWorkerEvents = Pick<DelegatedWorkMailboxWorkerEventStreamParser, "errors" | "undelivered" | "undeliveredAnswers" | "unfinishedAnswers">;

/** "" when everything was confirmed. */
function undeliveredWorkerEventsNote(parser: UndeliveredWorkerEvents | undefined): string {
  const say = (count: number, one: string, many: string, what = "confirmed as delivered"): string =>
    count === 0 ? "" : ` ${count} ${count === 1 ? `${one} was` : `${many} were`} not ${what}.`;
  return say(parser?.undelivered.length ?? 0, "worker event", "worker events") +
    say(parser?.undeliveredAnswers.length ?? 0, "answer to the worker", "answers to the worker") +
    say(parser?.unfinishedAnswers.length ?? 0, "answer to the worker", "answers to the worker", "completed");
}

/** Adds the note as a sentence of its own, also after a text of the user's that has no full stop. */
function withNote(text: string, note: string): string {
  return note === "" ? text : `${text}${/[.!?]\s*$/u.test(text) ? "" : "."}${note}`;
}

/** Whether the mailbox refused or did not confirm an event or an answer. A question without an answer is no such case: it says nothing about the next delivery. */
function mailboxRefused(parser: UndeliveredWorkerEvents | undefined): boolean {
  return parser !== undefined && (parser.undelivered.length > 0 || parser.undeliveredAnswers.length > 0);
}

/** Said when it happens: the worker may still run for a long time, and the run goes on with the next delivery. */
function warnOfUnfinishedAnswer(delivery: AgentMailboxDelivery, question: JsonValue, reason: string, remembered: readonly string[]): void {
  const show = (text: string, max?: number): string => displayText(text.trim(), { ...(max !== undefined ? { max } : {}), suffix: "...", remembered, keepTab: true, keepNewline: true });
  // On one line, and masked again then: a value broken over two lines is whole only now.
  const asked = show(show(typeof question === "string" ? question : JSON.stringify(question)).replace(/\s+/gu, " "), 200);
  process.stderr.write(
    `omega delegated-work mailbox-run: the question "${asked}" of delivery ${delivery.id} was not completely answered, so this run will end with exit code 1. ` +
    `${show(reason, 1_000)}\n`
  );
}

/** Says once per unconfirmed event or answer, on stderr, without adding anything to JSON output. */
function warnOfUndeliveredWorkerEvents(parser: UndeliveredWorkerEvents, subagentSessionId: string, storePath: string): void {
  const events = new Set(parser.undelivered);
  const answers = new Set(parser.undeliveredAnswers);
  for (const error of parser.errors) {
    const kind = events.has(error) ? "worker event" : answers.has(error) ? "answer to the worker" : undefined;
    if (kind === undefined) continue; // unfinished answers are reported when they happen
    process.stderr.write(
      `omega delegated-work mailbox-run: ${kind} on line ${error.lineNumber} was not confirmed as delivered. ` +
      `${displayText(error.reason.trim(), { max: 1_000, suffix: "...", keepTab: true, keepNewline: true })}\n`
    );
  }
  if (events.size === 0 && answers.size === 0) return;
  process.stderr.write(`The worker's output is kept in subagent session ${subagentSessionId} (${storePath}).\n`);
}

/** Without a time limit nothing else would ever say why the run does not end. */
function warnOfEndlessAnswerCommand(delivery: AgentMailboxDelivery, seconds: number): void {
  process.stderr.write(
    `omega delegated-work mailbox-run: the command that answers the worker's question is still running after ${seconds} s and has no time limit (its timeout is 0). ` +
    `The claim on delivery ${delivery.id} ${delivery.claimExpiresAt === undefined ? "can run out" : `runs out at ${delivery.claimExpiresAt}`}; after that another worker may run the same work. ` +
    "Give the command a limit with --worker-control-answer-timeout-ms, or the claim more time with --lease-ms.\n"
  );
}

// At the end so that no line above moves.
import { displayText } from "./display-cut.js";
import { withOmegaServerLimit, withOmegaServerSignal } from "./omega-server-unreachable.js";
