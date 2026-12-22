import path from "node:path";
import {
  FileAgentMailboxStore,
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  createId,
  defineTool,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type AgentReference,
  type CreateAgentMailboxAcknowledgementInput,
  type CreateAgentMailboxDeliveryInput,
  type CreateAgentMailboxSessionInput,
  type JsonObject,
  type JsonValue,
  type ToolRegistry
} from "@omega/core";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import { acknowledgeMailboxWithLockRetry } from "./agent-mailbox-ack-retry.js";
import {
  acknowledgeRemoteAgentMailboxDelivery,
} from "./omega-server-client.js";
import {
  appendRemoteAgentMailboxDelivery,
  codeWorkerServerAuthFromArgs,
  codeWorkerServerUrlFromArgs,
  ensureRemoteAgentMailboxSession,
  type CodeWorkerServerAuth
} from "./code-worker-server-access.js";
import {
  OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
  delegatedWorkMailboxWorkerControlAnswer,
  delegatedWorkMailboxWorkerControlResponderProfile,
  type DelegatedWorkMailboxWorkerControlResponderProfile
} from "./delegated-work-mailbox-control.js";
import type { DelegatedWorkMailboxWorkerEvent } from "./delegated-work-mailbox-events.js";

export interface CodeWorkerMailboxBridgeIo {
  readonly env?: NodeJS.ProcessEnv;
}

export interface PreparedCodeWorkerMailboxBridge {
  readonly transport: "file" | "server";
  readonly storePath?: string;
  readonly serverUrl?: string;
  readonly auth?: CodeWorkerServerAuth;
  readonly session: AgentMailboxSession;
  readonly taskDelivery: AgentMailboxDelivery;
  readonly worker: AgentReference;
  readonly main: AgentReference;
  readonly threadId: string;
  readonly deliveryRefs: string[];
  readonly supervisorTurns: CodeWorkerSupervisorTurn[];
}

export interface CodeWorkerSupervisorTurn {
  readonly questionDelivery: AgentMailboxDelivery;
  readonly answerDelivery?: AgentMailboxDelivery;
  readonly answerSource?: string;
  readonly unresolved: boolean;
}

export interface CodeWorkerMailboxBridgeResult {
  readonly transport: "file" | "server";
  readonly storePath?: string;
  readonly serverUrl?: string;
  readonly session: AgentMailboxSession;
  readonly taskDelivery: AgentMailboxDelivery;
  readonly resultDelivery: AgentMailboxDelivery;
  readonly deliveryRefs: readonly string[];
  readonly supervisorTurns: readonly CodeWorkerSupervisorTurn[];
}

export interface PrepareCodeWorkerMailboxBridgeInput {
  readonly now: string;
  readonly task: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly sandboxRoot: string;
  readonly runtimeSessionId?: string;
  readonly profile?: OmegaTerminalWorkerProfile;
}

export interface FinalizeCodeWorkerMailboxBridgeInput {
  readonly now: string;
  readonly task: string;
  readonly sandboxRoot: string;
  readonly providerId: string;
  readonly output: {
    readonly id: string;
    readonly traceId: string;
    readonly content: unknown;
    readonly toolResults: readonly unknown[];
  };
  readonly profile?: OmegaTerminalWorkerProfile;
  readonly outPath?: string;
  readonly traceOut?: string;
  readonly patchRefs?: readonly string[];
  readonly patchOut?: string;
}

export function codeWorkerMailboxRuntimeSessionIdFromArgs(args: readonly string[]): string | undefined {
  const explicit = valueAfter(args, "--session-id");
  if (explicit !== undefined) {
    return explicit;
  }
  if (codeWorkerServerUrlFromArgs(args) === undefined && valueAfter(args, "--mailbox-store") === undefined && valueAfter(args, "--agent-mailbox-store") === undefined) {
    return undefined;
  }
  const mailboxSessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id");
  return mailboxSessionId !== undefined ? `code-worker-${sanitizeCliId(mailboxSessionId)}` : createId("code_worker_session");
}

export async function prepareCodeWorkerMailboxBridge(
  args: readonly string[],
  input: PrepareCodeWorkerMailboxBridgeInput,
  io?: CodeWorkerMailboxBridgeIo
): Promise<PreparedCodeWorkerMailboxBridge | undefined> {
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const storePath = valueAfter(args, "--mailbox-store") ?? valueAfter(args, "--agent-mailbox-store");
  if (serverUrl !== undefined && storePath !== undefined) {
    throw new Error("Use either --server or --mailbox-store for code-worker mailbox evidence, not both.");
  }
  if (serverUrl === undefined && storePath === undefined) {
    return undefined;
  }
  const auth = serverUrl !== undefined ? codeWorkerServerAuthFromArgs(args, io) : undefined;
  const store = storePath !== undefined ? new FileAgentMailboxStore(storePath) : undefined;
  const sessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? `mailbox-code-worker-${input.runtimeSessionId ?? input.agentId}`;
  const worker = agentRefFromArg(args, "--worker", { id: input.agentId, kind: "agent", agentId: input.agentId, name: "Omega Code Worker" });
  const main = agentRefFromArg(args, "--integrator", { id: "agent:main", kind: "agent", agentId: "main", name: "Main Agent" });
  const evidenceRefs = uniqueText(valuesAfter(args, "--evidence-ref"));
  const conversationId = valueAfter(args, "--conversation-id") ?? input.runtimeSessionId ?? sessionId;
  const taskId = valueAfter(args, "--work-item-id") ?? valueAfter(args, "--task-id");
  const sessionInput: CreateAgentMailboxSessionInput = {
    id: sessionId,
    objective: valueAfter(args, "--mailbox-objective") ?? preview(input.task, 500),
    createdAt: input.now,
    updatedAt: input.now,
    conversationId,
    ...(taskId !== undefined ? { taskId } : {}),
    participants: [
      {
        endpoint: main,
        role: "main",
        required: true
      },
      {
        endpoint: worker,
        role: "worker",
        required: true,
        capabilities: ["terminal-code-worker", "code-editing", "patch-handoff"]
      }
    ],
    policy: {
      requireAcknowledgement: true,
      maxDeliveryAttempts: 1,
      allowedIntentKinds: ["delegation", "response", "status", "request", "negotiation", "approval", "context", "event"],
      metadata: {
        source: "omega-cli",
        surface: "code-worker-chat"
      }
    },
    evidenceRefs,
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat",
      noUiPrototype: true,
      providerId: input.providerId,
      sandboxRoot: input.sandboxRoot,
      ...(input.profile !== undefined ? { terminalWorkerProfileId: input.profile.profileId } : {})
    })
  };
  const session = serverUrl !== undefined && auth !== undefined
    ? await ensureRemoteAgentMailboxSession(serverUrl, auth, sessionId, sessionInput)
    : (await store!.getSession(sessionId)) ?? await store!.saveSession(sessionInput);
  const threadId = valueAfter(args, "--mailbox-thread-id") ?? `thread-code-worker-${sanitizeCliId(input.runtimeSessionId ?? session.id)}`;
  const taskDeliveryInput: CreateAgentMailboxDeliveryInput = {
    ...(valueAfter(args, "--mailbox-task-delivery-id") !== undefined ? { id: valueAfter(args, "--mailbox-task-delivery-id")! } : {}),
    sessionId: session.id,
    status: "queued",
    createdAt: input.now,
    updatedAt: input.now,
    ...(valueAfter(args, "--mailbox-parent-delivery-id") !== undefined ? { parentDeliveryId: valueAfter(args, "--mailbox-parent-delivery-id")! } : {}),
    threadId,
    requiresAck: true,
    message: {
      ...(session.conversationId !== undefined ? { conversationId: session.conversationId } : {}),
      ...(session.taskId !== undefined ? { taskId: session.taskId } : {}),
      from: main,
      to: worker,
      intent: "delegation",
      content: input.task,
      contentSummary: preview(input.task, 240),
      timestamp: input.now,
      metadata: cleanJsonObject({
        source: "omega-cli",
        surface: "code-worker-chat"
      })
    },
    evidenceRefs,
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat",
      direction: "main-to-worker"
    })
  };
  const taskDelivery = serverUrl !== undefined && auth !== undefined
    ? await appendRemoteAgentMailboxDelivery(serverUrl, auth, session.id, taskDeliveryInput)
    : await store!.appendDelivery(taskDeliveryInput);
  return cleanJsonObject({
    transport: serverUrl !== undefined ? "server" : "file",
    storePath,
    serverUrl,
    auth,
    session,
    taskDelivery,
    worker,
    main,
    threadId,
    deliveryRefs: [`omega://agent-mailbox-deliveries/${taskDelivery.id}`],
    supervisorTurns: []
  }) as unknown as PreparedCodeWorkerMailboxBridge;
}

export async function codeWorkerMailboxBridgeResponderProfileFromArgs(
  args: readonly string[],
  sandboxRoot: string
): Promise<DelegatedWorkMailboxWorkerControlResponderProfile | undefined> {
  return delegatedWorkMailboxWorkerControlResponderProfile([...args], sandboxRoot);
}

export async function finalizeCodeWorkerMailboxBridge(
  args: readonly string[],
  prepared: PreparedCodeWorkerMailboxBridge | undefined,
  input: FinalizeCodeWorkerMailboxBridgeInput
): Promise<CodeWorkerMailboxBridgeResult | undefined> {
  if (prepared === undefined) {
    return undefined;
  }
  const evidenceRefs = codeWorkerRunEvidenceRefs(args, input);
  const artifactRefs = codeWorkerRunArtifactRefs(input);
  const taskDelivery = await acknowledgePreparedCodeWorkerMailboxDelivery(prepared, prepared.taskDelivery.id, {
    status: "handled",
    by: prepared.worker,
    at: input.now,
    summary: `Handled by code-worker run ${input.output.id}.`,
    evidenceRefs,
    artifactRefs,
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat",
      runId: input.output.id,
      traceId: input.output.traceId
    })
  });
  const resultContent = typeof input.output.content === "string" ? input.output.content : JSON.stringify(input.output.content);
  const resultDeliveryInput: CreateAgentMailboxDeliveryInput = {
    ...(valueAfter(args, "--mailbox-result-delivery-id") !== undefined ? { id: valueAfter(args, "--mailbox-result-delivery-id")! } : {}),
    sessionId: prepared.session.id,
    status: "acknowledged",
    createdAt: input.now,
    updatedAt: input.now,
    parentDeliveryId: taskDelivery.id,
    threadId: prepared.threadId,
    requiresAck: true,
    message: {
      ...(prepared.session.conversationId !== undefined ? { conversationId: prepared.session.conversationId } : {}),
      ...(prepared.session.taskId !== undefined ? { taskId: prepared.session.taskId } : {}),
      from: prepared.worker,
      to: prepared.main,
      intent: "response",
      content: resultContent,
      contentSummary: preview(resultContent, 240),
      artifactRefs,
      traceRefs: [`omega://traces/${input.output.traceId}`],
      timestamp: input.now,
      metadata: cleanJsonObject({
        source: "omega-cli",
        surface: "code-worker-chat",
        runId: input.output.id,
        traceId: input.output.traceId,
        toolResults: input.output.toolResults.length
      })
    },
    acknowledgement: {
      status: "received",
      by: prepared.main,
      at: input.now,
      summary: `Recorded code-worker result ${input.output.id}.`,
      evidenceRefs,
      artifactRefs,
      metadata: cleanJsonObject({
        source: "omega-cli",
        surface: "code-worker-chat",
        runId: input.output.id
      })
    },
    evidenceRefs,
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat",
      direction: "worker-to-main",
      runId: input.output.id
    })
  };
  const resultDelivery = await appendPreparedCodeWorkerMailboxDelivery(prepared, resultDeliveryInput);
  const deliveryRefs = uniqueText([
    `omega://agent-mailbox-deliveries/${taskDelivery.id}`,
    ...prepared.deliveryRefs,
    `omega://agent-mailbox-deliveries/${resultDelivery.id}`
  ]);
  return cleanJsonObject({
    transport: prepared.transport,
    storePath: prepared.storePath,
    serverUrl: prepared.serverUrl,
    session: prepared.session,
    taskDelivery,
    resultDelivery,
    deliveryRefs,
    supervisorTurns: prepared.supervisorTurns
  }) as unknown as CodeWorkerMailboxBridgeResult;
}

export function registerCodeWorkerSupervisorTool(
  tools: ToolRegistry,
  input: {
    readonly args: readonly string[];
    readonly bridge: PreparedCodeWorkerMailboxBridge;
    readonly sandboxRoot: string;
    readonly responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile;
  }
): void {
  tools.register(defineTool({
    name: "code_worker.ask_supervisor",
    description: "Ask the supervising/integrator agent a task-scoped question and return the supervisor answer when a worker-control responder is configured.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Specific question the code worker needs answered before continuing." },
        reason: { type: "string", description: "Why the answer is needed for the current task." },
        evidenceRefs: { type: "array", items: { type: "string" }, description: "Evidence refs that justify the question." },
        contextRefs: { type: "array", items: { type: "string" }, description: "Context refs relevant to the question." }
      },
      required: ["question"]
    },
    annotations: {
      title: "Ask supervisor",
      openWorld: false,
      approval: {
        mode: "never",
        reason: "Supervisor handoff writes only to the configured Omega agent mailbox transcript."
      }
    },
    async execute(rawInput) {
      const question = requiredToolString(rawInput, "question");
      const reason = optionalToolString(rawInput, "reason");
      const evidenceRefs = stringArrayFromToolInput(rawInput.evidenceRefs);
      const contextRefs = stringArrayFromToolInput(rawInput.contextRefs);
      const turnIndex = input.bridge.supervisorTurns.length + 1;
      const now = new Date().toISOString();
      const questionDelivery = await appendPreparedCodeWorkerMailboxDelivery(input.bridge, {
        sessionId: input.bridge.session.id,
        status: "acknowledged",
        createdAt: now,
        updatedAt: now,
        parentDeliveryId: input.bridge.taskDelivery.id,
        threadId: input.bridge.threadId,
        requiresAck: true,
        message: {
          ...(input.bridge.session.conversationId !== undefined ? { conversationId: input.bridge.session.conversationId } : {}),
          ...(input.bridge.session.taskId !== undefined ? { taskId: input.bridge.session.taskId } : {}),
          from: input.bridge.worker,
          to: input.bridge.main,
          intent: "request",
          content: question,
          contentSummary: preview(question, 240),
          contextRefs,
          timestamp: now,
          metadata: cleanJsonObject({
            source: "omega-cli",
            surface: "code-worker-chat",
            workerTurnKind: "question",
            stage: "code_worker_ask_supervisor",
            reason,
            turnIndex
          })
        },
        acknowledgement: {
          status: "received",
          by: input.bridge.main,
          at: now,
          summary: `Supervisor received code-worker question ${turnIndex}.`,
          evidenceRefs,
          metadata: cleanJsonObject({
            source: "omega-cli",
            surface: "code-worker-chat",
            stage: "code_worker_ask_supervisor"
          })
        },
        evidenceRefs: uniqueText([
          `omega://agent-mailbox-deliveries/${input.bridge.taskDelivery.id}`,
          ...evidenceRefs
        ]),
        metadata: cleanJsonObject({
          source: "omega-cli",
          surface: "code-worker-chat",
          direction: "worker-to-main",
          workerTurnKind: "question",
          stage: "code_worker_ask_supervisor",
          reason,
          turnIndex
        })
      });
      const questionRef = `omega://agent-mailbox-deliveries/${questionDelivery.id}`;
      input.bridge.deliveryRefs.push(questionRef);
      const workerEvent: DelegatedWorkMailboxWorkerEvent = {
        kind: "question",
        content: question,
        intent: "request",
        contextRefs,
        memoryRefs: [],
        artifactRefs: [],
        evidenceRefs: uniqueText([questionRef, ...evidenceRefs]),
        traceRefs: [],
        metadata: cleanJsonObject({
          workerEmitted: true,
          workerEventProtocol: "omega-code-worker-native-ask-supervisor/v0",
          workerQuestionDeliveryId: questionDelivery.id,
          reason
        }),
        source: "stdout",
        lineNumber: 0,
        index: turnIndex,
        prefix: "code_worker.ask_supervisor"
      };
      const answer = await delegatedWorkMailboxWorkerControlAnswer({
        args: [...input.args],
        session: input.bridge.session,
        delivery: input.bridge.taskDelivery,
        workerEvent,
        workerEventDelivery: questionDelivery,
        claimerId: input.bridge.worker.id,
        claimerKind: input.bridge.worker.kind ?? "agent",
        ...(input.responderProfile !== undefined ? { responderProfile: input.responderProfile } : {}),
        ...(input.bridge.transport === "server" ? { transport: "server" as const } : {}),
        cwd: input.sandboxRoot
      });
      if (answer === undefined) {
        input.bridge.supervisorTurns.push({ questionDelivery, unresolved: true });
        return cleanJsonObject({
          protocol: "omega-code-worker-supervisor-handoff/v0",
          status: "unanswered",
          questionDeliveryId: questionDelivery.id,
          questionRef,
          message: "No worker-control answer source configured for code_worker.ask_supervisor.",
          configure: "--worker-control-answer, --worker-control-answer-json, --worker-control-answer-file, or --worker-control-answer-command"
        });
      }
      const answerContent = answer.content;
      const answerDelivery = await appendPreparedCodeWorkerMailboxDelivery(input.bridge, {
        sessionId: input.bridge.session.id,
        status: "acknowledged",
        createdAt: now,
        updatedAt: now,
        parentDeliveryId: questionDelivery.id,
        threadId: input.bridge.threadId,
        requiresAck: true,
        message: {
          ...(input.bridge.session.conversationId !== undefined ? { conversationId: input.bridge.session.conversationId } : {}),
          ...(input.bridge.session.taskId !== undefined ? { taskId: input.bridge.session.taskId } : {}),
          from: input.bridge.main,
          to: input.bridge.worker,
          intent: "response",
          content: answerContent,
          contentSummary: preview(typeof answerContent === "string" ? answerContent : JSON.stringify(answerContent), 240),
          contextRefs: answer.contextRefs,
          memoryRefs: answer.memoryRefs,
          artifactRefs: answer.artifactRefs,
          traceRefs: answer.traceRefs,
          timestamp: now,
          metadata: cleanJsonObject({
            ...answer.metadata,
            source: "omega-cli",
            surface: "code-worker-chat",
            workerTurnKind: "answer",
            stage: "code_worker_supervisor_answer",
            workerControlProtocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
            workerControlAnswerSource: answer.source,
            workerQuestionDeliveryId: questionDelivery.id,
            turnIndex
          })
        },
        acknowledgement: {
          status: "handled",
          by: input.bridge.worker,
          at: now,
          summary: `Code worker consumed supervisor answer ${turnIndex}.`,
          evidenceRefs: uniqueText([questionRef, ...answer.evidenceRefs]),
          artifactRefs: answer.artifactRefs,
          metadata: cleanJsonObject({
            source: "omega-cli",
            surface: "code-worker-chat",
            workerControlProtocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
            workerControlAnswerSource: answer.source,
            workerQuestionDeliveryId: questionDelivery.id
          })
        },
        evidenceRefs: uniqueText([questionRef, ...answer.evidenceRefs]),
        metadata: cleanJsonObject({
          ...answer.metadata,
          source: "omega-cli",
          surface: "code-worker-chat",
          direction: "main-to-worker",
          workerTurnKind: "answer",
          stage: "code_worker_supervisor_answer",
          workerControlProtocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
          workerControlAnswerSource: answer.source,
          workerQuestionDeliveryId: questionDelivery.id,
          turnIndex
        })
      });
      const answerRef = `omega://agent-mailbox-deliveries/${answerDelivery.id}`;
      input.bridge.deliveryRefs.push(answerRef);
      input.bridge.supervisorTurns.push({
        questionDelivery,
        answerDelivery,
        answerSource: answer.source,
        unresolved: false
      });
      return cleanJsonObject({
        protocol: "omega-code-worker-supervisor-handoff/v0",
        status: "answered",
        questionDeliveryId: questionDelivery.id,
        answerDeliveryId: answerDelivery.id,
        questionRef,
        answerRef,
        answer: answerContent,
        answerSource: answer.source,
        evidenceRefs: uniqueText([questionRef, answerRef, ...answer.evidenceRefs])
      });
    }
  }));
}

export function codeWorkerMailboxBridgeToJson(bridge: CodeWorkerMailboxBridgeResult): JsonObject {
  return cleanJsonObject({
    transport: bridge.transport,
    storePath: bridge.storePath,
    serverUrl: bridge.serverUrl,
    session: agentMailboxSessionToJson(bridge.session),
    taskDelivery: agentMailboxDeliveryToJson(bridge.taskDelivery),
    resultDelivery: agentMailboxDeliveryToJson(bridge.resultDelivery),
    deliveryRefs: bridge.deliveryRefs,
    supervisorTurns: bridge.supervisorTurns.map(codeWorkerSupervisorTurnToJson)
  });
}

function codeWorkerSupervisorTurnToJson(turn: CodeWorkerSupervisorTurn): JsonObject {
  return cleanJsonObject({
    questionDelivery: agentMailboxDeliveryToJson(turn.questionDelivery),
    answerDelivery: turn.answerDelivery !== undefined ? agentMailboxDeliveryToJson(turn.answerDelivery) : undefined,
    answerSource: turn.answerSource,
    unresolved: turn.unresolved
  });
}

async function appendPreparedCodeWorkerMailboxDelivery(
  bridge: PreparedCodeWorkerMailboxBridge,
  input: CreateAgentMailboxDeliveryInput
): Promise<AgentMailboxDelivery> {
  if (bridge.transport === "server") {
    if (bridge.serverUrl === undefined || bridge.auth === undefined) {
      throw new Error("Prepared server mailbox bridge is missing server auth.");
    }
    return appendRemoteAgentMailboxDelivery(bridge.serverUrl, bridge.auth, bridge.session.id, input);
  }
  return new FileAgentMailboxStore(bridge.storePath!).appendDelivery(input);
}

async function acknowledgePreparedCodeWorkerMailboxDelivery(
  bridge: PreparedCodeWorkerMailboxBridge,
  deliveryId: string,
  acknowledgement: CreateAgentMailboxAcknowledgementInput
): Promise<AgentMailboxDelivery> {
  if (bridge.transport === "server") {
    if (bridge.serverUrl === undefined || bridge.auth === undefined) {
      throw new Error("Prepared server mailbox bridge is missing server auth.");
    }
    return acknowledgeRemoteAgentMailboxDelivery(bridge.serverUrl, bridge.auth, deliveryId, toJsonObject(acknowledgement));
  }
  return acknowledgeMailboxWithLockRetry(() =>
    new FileAgentMailboxStore(bridge.storePath!).acknowledgeDelivery(deliveryId, acknowledgement)
  );
}

function codeWorkerRunEvidenceRefs(args: readonly string[], input: FinalizeCodeWorkerMailboxBridgeInput): string[] {
  return uniqueText([
    `omega://traces/${input.output.traceId}`,
    `omega://code-worker-runs/${input.output.id}`,
    ...(input.patchRefs ?? []),
    ...(input.outPath !== undefined ? [`file:${path.resolve(input.outPath)}`] : []),
    ...(input.traceOut !== undefined ? [`file:${path.resolve(input.traceOut)}`] : []),
    ...(input.patchOut !== undefined ? [`file:${path.resolve(input.patchOut)}`] : []),
    ...valuesAfter(args, "--evidence-ref")
  ]);
}

function codeWorkerRunArtifactRefs(input: FinalizeCodeWorkerMailboxBridgeInput): string[] {
  return uniqueText([
    `omega://code-worker-runs/${input.output.id}`,
    ...(input.outPath !== undefined ? [`file:${path.resolve(input.outPath)}`] : []),
    ...(input.patchOut !== undefined ? [`file:${path.resolve(input.patchOut)}`] : [])
  ]);
}

function toJsonObject(value: unknown): JsonObject {
  const parsed = JSON.parse(JSON.stringify(value)) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function agentRefFromArg(args: readonly string[], flag: string, fallback: AgentReference): AgentReference {
  const id = valueAfter(args, flag);
  if (id === undefined) {
    return fallback;
  }
  const kind = valueAfter(args, `${flag}-kind`) ?? fallback.kind;
  const agentId = id.includes(":") ? id.split(":").at(-1) ?? id : id;
  return cleanJsonObject({
    id,
    kind,
    agentId,
    name: valueAfter(args, `${flag}-name`)
  }) as unknown as AgentReference;
}

function requiredToolString(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Expected non-empty string field: ${key}`);
  }
  return value.trim();
}

function optionalToolString(input: JsonObject, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function stringArrayFromToolInput(value: JsonValue | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function sanitizeCliId(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "id";
}

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== flag) {
      continue;
    }
    const value = args[index + 1];
    if (value !== undefined && !value.startsWith("--")) {
      values.push(value);
      index += 1;
    }
  }
  return values;
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
