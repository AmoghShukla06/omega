import { setTimeout as sleep } from "node:timers/promises";
import {
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type AgentMailboxSnapshot,
  type AgentMessageIntent,
  type CreateAgentMailboxDeliveryInput,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import { agentMailboxReference } from "./agent-mailbox-command.js";
import {
  delegatedWorkInteractiveTurnDefaultIntent,
  type DelegatedWorkInteractiveTurnKind,
  type DelegatedWorkMailboxWorkerEvent
} from "./delegated-work-mailbox-events.js";
import {
  OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
  delegatedWorkMailboxAppendWorkerControlRecord,
  delegatedWorkMailboxHostedWorkerControlPollMs,
  delegatedWorkMailboxHostedWorkerControlTimeoutMs,
  delegatedWorkMailboxShouldPollHostedWorkerControl,
  delegatedWorkMailboxShouldStreamHostedWorkerControl,
  delegatedWorkMailboxWorkerControlAnswer,
  type DelegatedWorkMailboxWorkerControlResponderProfile
} from "./delegated-work-mailbox-control.js";
import { SseDecoder, type SseEvent } from "./permission-watch.js";
import { createIdentifierSuffix } from "./identifiers.js";
import { omegaServerSignal } from "./omega-server-unreachable.js";
import { pathSegment } from "./path-segment.js";

interface DelegatedWorkMailboxInteractionServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkMailboxLoopConfig {
  readonly watch: boolean;
  readonly pollMs: number;
  readonly maxDeliveries?: number;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePolls?: number;
}

export interface DelegatedWorkMailboxInteractionDeps {
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly optionalInt: (args: string[], flag: string) => number | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly sanitizeCliId: (value: string) => string;
  readonly getRemoteAgentMailboxSnapshot: (
    serverUrl: string,
    auth: DelegatedWorkMailboxInteractionServerAuth,
    sessionId: string
  ) => Promise<AgentMailboxSnapshot>;
  readonly acknowledgeRemoteAgentMailboxDelivery: (
    serverUrl: string,
    auth: DelegatedWorkMailboxInteractionServerAuth,
    deliveryId: string,
    input: JsonObject
  ) => Promise<AgentMailboxDelivery>;
}

export function delegatedWorkMailboxLoopConfig(
  args: string[],
  deps: DelegatedWorkMailboxInteractionDeps
): DelegatedWorkMailboxLoopConfig {
  const watch = deps.hasFlag(args, "--watch") || deps.hasFlag(args, "--daemon") || deps.hasFlag(args, "--loop");
  const explicitMaxDeliveries = deps.optionalInt(args, "--max-deliveries") ?? deps.optionalInt(args, "--limit");
  const maxDeliveries = explicitMaxDeliveries ?? (watch ? undefined : 1);
  const idleTimeoutMs = deps.optionalInt(args, "--idle-timeout-ms");
  const maxIdlePolls = deps.optionalInt(args, "--max-idle-polls");
  return {
    watch,
    pollMs: Math.max(0, deps.optionalInt(args, "--poll-ms") ?? 1000),
    ...(maxDeliveries !== undefined ? { maxDeliveries: Math.max(1, maxDeliveries) } : {}),
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(maxIdlePolls !== undefined ? { maxIdlePolls: Math.max(1, maxIdlePolls) } : {})
  };
}

export function delegatedWorkMailboxShouldEmitInteractiveTurns(
  args: string[],
  deps: DelegatedWorkMailboxInteractionDeps
): boolean {
  return deps.hasFlag(args, "--emit-interactive-turns") ||
    deps.hasFlag(args, "--interactive-turns") ||
    deps.hasFlag(args, "--worker-session-turns");
}

export function delegatedWorkMailboxShouldParseWorkerEvents(
  args: string[],
  deps: DelegatedWorkMailboxInteractionDeps
): boolean {
  return deps.hasFlag(args, "--parse-worker-events") ||
    deps.hasFlag(args, "--worker-events") ||
    deps.hasFlag(args, "--worker-event-lines");
}

export function delegatedWorkMailboxInteractiveTurnDeliveryInput(
  input: {
    readonly args: string[];
    readonly session: AgentMailboxSession;
    readonly delivery: AgentMailboxDelivery;
    readonly claimerId: string;
    readonly claimerKind: string;
    readonly kind: DelegatedWorkInteractiveTurnKind;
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
  },
  deps: DelegatedWorkMailboxInteractionDeps
): CreateAgentMailboxDeliveryInput {
  const supervisorId = deps.valueAfter(input.args, "--interactive-supervisor") ??
    deps.valueAfter(input.args, "--interactive-supervisor-id") ??
    input.delivery.message.from.id;
  const supervisorKind = deps.valueAfter(input.args, "--interactive-supervisor-kind") ?? input.delivery.message.from.kind;
  const fromId = input.fromId ?? input.claimerId;
  const fromKind = input.fromKind ?? input.claimerKind;
  const toId = input.toId ?? supervisorId;
  const toKind = input.toKind ?? supervisorKind;
  const contentOverride = input.allowContentOverride === false
    ? undefined
    : input.kind === "progress"
      ? deps.valueAfter(input.args, "--interactive-progress-content")
      : input.kind === "result"
        ? deps.valueAfter(input.args, "--interactive-result-content")
        : undefined;
  const createdAt = new Date().toISOString();
  const messageIdSuffix = deps.sanitizeCliId(input.messageIdSuffix ?? createIdentifierSuffix());
  return deps.cleanCliJson({
    sessionId: input.session.id,
    status: "acknowledged",
    createdAt,
    updatedAt: createdAt,
    parentDeliveryId: input.parentDeliveryId ?? input.delivery.id,
    threadId: input.delivery.threadId,
    requiresAck: false,
    message: {
      id: `msg_${deps.sanitizeCliId(input.delivery.id)}_${input.kind}_${messageIdSuffix}`,
      conversationId: input.delivery.message.conversationId ?? input.session.conversationId,
      taskId: input.delivery.message.taskId ?? input.session.taskId,
      from: agentMailboxReference(fromId, fromKind),
      to: agentMailboxReference(toId, toKind),
      intent: input.intent ?? delegatedWorkInteractiveTurnDefaultIntent(input.kind),
      content: contentOverride ?? input.content,
      contextRefs: deps.uniqueCliStrings(input.contextRefs ?? []),
      memoryRefs: deps.uniqueCliStrings(input.memoryRefs ?? []),
      artifactRefs: deps.uniqueCliStrings(input.artifactRefs ?? []),
      traceRefs: deps.uniqueCliStrings([...(input.delivery.message.traceRefs ?? []), ...(input.traceRefs ?? [])]),
      timestamp: createdAt,
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-mailbox-run",
        workerTurnKind: input.kind,
        parentMailboxDeliveryId: input.delivery.id,
        mailboxSessionId: input.session.id,
        mailboxDeliveryId: input.delivery.id,
        mailboxMessageId: input.delivery.message.id,
        ...(input.metadata ?? {})
      }
    },
    evidenceRefs: deps.uniqueCliStrings(input.evidenceRefs ?? []),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-mailbox-run",
      workerTurnKind: input.kind,
      parentMailboxDeliveryId: input.delivery.id,
      ...(input.metadata ?? {})
    }
  }) as unknown as CreateAgentMailboxDeliveryInput;
}

export async function delegatedWorkMailboxMaybeAnswerWorkerQuestion(
  input: {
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
  },
  deps: DelegatedWorkMailboxInteractionDeps
): Promise<AgentMailboxDelivery | undefined> {
  if (input.workerEvent.kind !== "question") {
    return undefined;
  }
  const answer = await delegatedWorkMailboxWorkerControlAnswer(input);
  if (answer === undefined) {
    return undefined;
  }
  const supervisorId = deps.valueAfter(input.args, "--interactive-supervisor") ??
    deps.valueAfter(input.args, "--interactive-supervisor-id") ??
    input.delivery.message.from.id;
  const supervisorKind = deps.valueAfter(input.args, "--interactive-supervisor-kind") ?? input.delivery.message.from.kind;
  const answerDelivery = await input.appendDelivery(delegatedWorkMailboxInteractiveTurnDeliveryInput({
    args: input.args,
    session: input.session,
    delivery: input.delivery,
    claimerId: input.claimerId,
    claimerKind: input.claimerKind,
    kind: "answer",
    content: answer.content,
    fromId: supervisorId,
    ...(supervisorKind !== undefined ? { fromKind: supervisorKind } : {}),
    toId: input.claimerId,
    toKind: input.claimerKind,
    parentDeliveryId: input.workerEventDelivery.id,
    messageIdSuffix: `worker-answer-${input.workerEvent.index}`,
    allowContentOverride: false,
    evidenceRefs: deps.uniqueCliStrings([
      `omega://agent-mailbox-deliveries/${input.workerEventDelivery.id}`,
      `omega://agent-mailbox-deliveries/${input.delivery.id}`,
      ...(input.recordId !== undefined ? [`omega://delegated-work-artifact-records/${input.recordId}`] : []),
      ...answer.evidenceRefs
    ]),
    artifactRefs: deps.uniqueCliStrings([
      ...(input.liveSubagentSessionId !== undefined ? [`omega://subagent-sessions/${input.liveSubagentSessionId}/replay`] : []),
      ...answer.artifactRefs
    ]),
    contextRefs: answer.contextRefs,
    memoryRefs: answer.memoryRefs,
    traceRefs: answer.traceRefs,
    metadata: {
      ...answer.metadata,
      workerControlProtocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
      workerQuestionEventIndex: input.workerEvent.index,
      workerQuestionDeliveryId: input.workerEventDelivery.id,
      stage: "worker_control_answer",
      live: true,
      workerControlAnswerSource: answer.source,
      ...(input.transport !== undefined ? { transport: input.transport } : {}),
      ...(input.controlFilePath !== undefined ? { workerControlFile: input.controlFilePath } : {}),
      ...(input.liveSubagentSessionId !== undefined ? { subagentSessionId: input.liveSubagentSessionId } : {}),
      ...(input.recordId !== undefined ? { delegatedWorkRecordId: input.recordId } : {})
    }
  }, deps));
  if (input.controlFilePath !== undefined) {
    await delegatedWorkMailboxAppendWorkerControlRecord({
      path: input.controlFilePath,
      session: input.session,
      delivery: input.delivery,
      workerEvent: input.workerEvent,
      workerEventDelivery: input.workerEventDelivery,
      answerDelivery,
      answer: answer.content,
      supervisorId,
      ...(supervisorKind !== undefined ? { supervisorKind } : {}),
      workerId: input.claimerId,
      workerKind: input.claimerKind,
      ...(input.recordId !== undefined ? { recordId: input.recordId } : {}),
      ...(input.liveSubagentSessionId !== undefined ? { subagentSessionId: input.liveSubagentSessionId } : {}),
      ...(input.transport !== undefined ? { transport: input.transport } : {})
    });
  }
  return answerDelivery;
}

export async function delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer(
  input: {
    readonly args: string[];
    readonly serverUrl: string;
    readonly auth: DelegatedWorkMailboxInteractionServerAuth;
    readonly session: AgentMailboxSession;
    readonly delivery: AgentMailboxDelivery;
    readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
    readonly workerEventDelivery: AgentMailboxDelivery;
    readonly claimerId: string;
    readonly claimerKind: string;
    readonly controlFilePath?: string;
    readonly recordId?: string;
    readonly liveSubagentSessionId?: string;
  },
  deps: DelegatedWorkMailboxInteractionDeps
): Promise<AgentMailboxDelivery | undefined> {
  if (input.workerEvent.kind !== "question" || !delegatedWorkMailboxShouldStreamHostedWorkerControl(input.args)) {
    return undefined;
  }
  if (input.controlFilePath === undefined) {
    throw new Error("Hosted worker-control streaming requires a worker control file. Pass --worker-control-file or use the default generated file.");
  }
  const answerDelivery = await delegatedWorkMailboxStreamHostedWorkerControlAnswer(input);
  if (answerDelivery === undefined) {
    return undefined;
  }
  return delegatedWorkMailboxConsumeHostedWorkerControlAnswer({
    ...input,
    answerDelivery,
    controlFilePath: input.controlFilePath,
    acknowledgementDisabled: deps.hasFlag(input.args, "--no-worker-control-stream-ack") ||
      deps.hasFlag(input.args, "--no-worker-control-poll-ack")
  }, deps);
}

export async function delegatedWorkMailboxMaybePollHostedWorkerControlAnswer(
  input: {
    readonly args: string[];
    readonly serverUrl: string;
    readonly auth: DelegatedWorkMailboxInteractionServerAuth;
    readonly session: AgentMailboxSession;
    readonly delivery: AgentMailboxDelivery;
    readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
    readonly workerEventDelivery: AgentMailboxDelivery;
    readonly claimerId: string;
    readonly claimerKind: string;
    readonly controlFilePath?: string;
    readonly recordId?: string;
    readonly liveSubagentSessionId?: string;
  },
  deps: DelegatedWorkMailboxInteractionDeps
): Promise<AgentMailboxDelivery | undefined> {
  if (input.workerEvent.kind !== "question" || !delegatedWorkMailboxShouldPollHostedWorkerControl(input.args)) {
    return undefined;
  }
  if (input.controlFilePath === undefined) {
    throw new Error("Hosted worker-control polling requires a worker control file. Pass --worker-control-file or use the default generated file.");
  }
  const pollMs = delegatedWorkMailboxHostedWorkerControlPollMs(input.args);
  const timeoutMs = delegatedWorkMailboxHostedWorkerControlTimeoutMs(input.args);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const snapshot = await deps.getRemoteAgentMailboxSnapshot(input.serverUrl, input.auth, input.session.id);
    const answerDelivery = snapshot.deliveries.find((delivery) =>
      delegatedWorkMailboxHostedWorkerControlAnswerMatches(delivery, input.workerEventDelivery, input.claimerId)
    );
    if (answerDelivery !== undefined) {
      return delegatedWorkMailboxConsumeHostedWorkerControlAnswer({
        ...input,
        answerDelivery,
        controlFilePath: input.controlFilePath,
        acknowledgementDisabled: deps.hasFlag(input.args, "--no-worker-control-poll-ack")
      }, deps);
    }
    if (pollMs === 0) {
      await sleep(0);
    } else {
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }
  }
  return undefined;
}

export function delegatedWorkMailboxRecordId(
  args: string[],
  delivery: AgentMailboxDelivery,
  index: number,
  maxDeliveries: number | undefined,
  deps: DelegatedWorkMailboxInteractionDeps
): string | undefined {
  const explicit = deps.valueAfter(args, "--record-id") ?? deps.valueAfter(args, "--id");
  if (explicit !== undefined) {
    return maxDeliveries === 1 ? explicit : `${explicit}-${index + 1}`;
  }
  if (deps.hasFlag(args, "--deterministic-record-id")) {
    return `mailbox-worker-${deps.sanitizeCliId(delivery.id)}`;
  }
  return undefined;
}

async function delegatedWorkMailboxStreamHostedWorkerControlAnswer(input: {
  readonly args: string[];
  readonly serverUrl: string;
  readonly auth: DelegatedWorkMailboxInteractionServerAuth;
  readonly session: AgentMailboxSession;
  readonly workerEventDelivery: AgentMailboxDelivery;
  readonly claimerId: string;
}): Promise<AgentMailboxDelivery | undefined> {
  const url = new URL(`${input.serverUrl}/agent-mailboxes/${pathSegment(input.session.id)}/events`);
  url.searchParams.set("afterSequence", String(input.workerEventDelivery.sequence));
  url.searchParams.set("parentDeliveryId", input.workerEventDelivery.id);
  url.searchParams.set("toId", input.claimerId);
  url.searchParams.set("workerTurnKind", "answer");
  url.searchParams.set("limit", "1");
  url.searchParams.set("timeoutMs", String(delegatedWorkMailboxHostedWorkerControlTimeoutMs(input.args)));
  url.searchParams.set("pollMs", String(delegatedWorkMailboxHostedWorkerControlPollMs(input.args)));

  const signal = omegaServerSignal();
  const response = await fetch(url, {
    headers: {
      accept: "text/event-stream",
      ...input.auth.headers
    },
    ...(signal !== undefined ? { signal } : {})
  });
  if (!response.ok || !response.body) {
    throw new Error(`Omega server ${url.pathname} stream failed with ${response.status}: ${await response.text()}`);
  }

  const decoder = new SseDecoder();
  const reader = response.body.getReader();
  const textDecoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      const decoded = chunk.done ? textDecoder.decode() : textDecoder.decode(chunk.value, { stream: true });
      const events = decoded ? decoder.push(decoded) : [];
      for (const event of events) {
        const data = parseSseJsonObject(event);
        if (event.event === "agent-mailbox.error" || event.event === "error") {
          const message = data !== undefined && typeof data.message === "string"
            ? data.message
            : "Hosted worker-control stream failed.";
          throw new Error(message);
        }
        if (event.event !== "agent-mailbox.delivery" && event.event !== "delivery") {
          continue;
        }
        if (data === undefined) {
          continue;
        }
        const delivery = readJsonObjectField(data, "delivery") as unknown as AgentMailboxDelivery;
        if (delegatedWorkMailboxHostedWorkerControlAnswerMatches(delivery, input.workerEventDelivery, input.claimerId)) {
          return delivery;
        }
      }
      if (chunk.done) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return undefined;
}

async function delegatedWorkMailboxConsumeHostedWorkerControlAnswer(
  input: {
    readonly args: string[];
    readonly serverUrl: string;
    readonly auth: DelegatedWorkMailboxInteractionServerAuth;
    readonly session: AgentMailboxSession;
    readonly delivery: AgentMailboxDelivery;
    readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
    readonly workerEventDelivery: AgentMailboxDelivery;
    readonly claimerId: string;
    readonly claimerKind: string;
    readonly controlFilePath: string;
    readonly recordId?: string;
    readonly liveSubagentSessionId?: string;
    readonly answerDelivery: AgentMailboxDelivery;
    readonly acknowledgementDisabled: boolean;
  },
  deps: DelegatedWorkMailboxInteractionDeps
): Promise<AgentMailboxDelivery> {
  await delegatedWorkMailboxAppendWorkerControlRecord({
    path: input.controlFilePath,
    session: input.session,
    delivery: input.delivery,
    workerEvent: input.workerEvent,
    workerEventDelivery: input.workerEventDelivery,
    answerDelivery: input.answerDelivery,
    answer: input.answerDelivery.message.content as JsonValue,
    supervisorId: input.answerDelivery.message.from.id,
    ...(input.answerDelivery.message.from.kind !== undefined ? { supervisorKind: input.answerDelivery.message.from.kind } : {}),
    workerId: input.claimerId,
    workerKind: input.claimerKind,
    ...(input.recordId !== undefined ? { recordId: input.recordId } : {}),
    ...(input.liveSubagentSessionId !== undefined ? { subagentSessionId: input.liveSubagentSessionId } : {}),
    transport: "server"
  });
  if (input.answerDelivery.requiresAck && input.answerDelivery.status !== "acknowledged" && !input.acknowledgementDisabled) {
    const acknowledged = deps.acknowledgeRemoteAgentMailboxDelivery(input.serverUrl, input.auth, input.answerDelivery.id, deps.cleanCliJson({
      by: agentMailboxReference(input.claimerId, input.claimerKind),
      status: "handled",
      summary: `Hosted worker-control answer consumed for question delivery ${input.workerEventDelivery.id}.`,
      evidenceRefs: [
        `omega://agent-mailbox-deliveries/${input.workerEventDelivery.id}`,
        `omega://agent-mailbox-deliveries/${input.delivery.id}`
      ],
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-mailbox-run",
        transport: "server",
        workerControlProtocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
        workerQuestionDeliveryId: input.workerEventDelivery.id,
        workerControlFile: input.controlFilePath,
        ...(input.recordId !== undefined ? { delegatedWorkRecordId: input.recordId } : {}),
        ...(input.liveSubagentSessionId !== undefined ? { subagentSessionId: input.liveSubagentSessionId } : {})
      }
    }));
    return acknowledged.catch((error: unknown) => {
      throw new Error(`the worker has the answer, but acknowledging it on the server failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
  }
  return input.answerDelivery;
}

function delegatedWorkMailboxHostedWorkerControlAnswerMatches(
  delivery: AgentMailboxDelivery,
  questionDelivery: AgentMailboxDelivery,
  workerId: string
): boolean {
  return delivery.sessionId === questionDelivery.sessionId
    && delivery.parentDeliveryId === questionDelivery.id
    && delivery.message.to.id === workerId
    && delivery.message.metadata?.workerTurnKind === "answer";
}

function parseSseJsonObject(event: SseEvent): JsonObject | undefined {
  if (event.data === "[DONE]") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(event.data) as unknown;
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readJsonObjectField(input: JsonObject, key: string): JsonObject {
  const value = input[key];
  if (!isJsonObject(value)) {
    throw new Error(`Expected object response field: ${key}`);
  }
  return value;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
