/**
 * First-class multi-user + multi-agent society collaboration hub:
 *  - Users join live societies as first-class participants (`role: "human" | "user" | "admin" | "observer"`).
 *  - Users assign/reassign tasks, post team blackboard messages & `@mentions`, approve/reject gated
 *    actions (fail-closed: agents cannot spoof human approvals!), inspect any agent's sandbox computer
 *    & live command logs, and pause/resume/steer/rewind individual agents or entire squads.
 *  - Live SSE-ready event stream with monotonic `seq`, `Last-Event-ID` replay, bounded memory ring,
 *    and zero Node EventEmitter listener caps or timer leaks.
 *
 * @module harness-os/society/collaboration
 */

import { createId, nowIso as defaultNowIso } from "../../id.js";
import type { JsonObject } from "../../types.js";
import type { AgentComputerInspection, AgentComputerPool } from "./agent-computer-pool.js";
import type { Assignment, SocietyWorkItemInput } from "./assignments.js";
import { SocietySchedulerError } from "./errors.js";
import type { HierarchicalSocietyTopology, SocietyParticipantKind, SocietyTopicRouter } from "./scale-router.js";
import type { SocietyScheduler } from "./types.js";

/** Human/user participant roles inside a live society. */
export type SocietyHumanRole = "human" | "user" | "admin" | "observer";

/** Fine-grained permissions granted to a human participant in a society. */
export interface SocietyHumanPermissions {
  readonly canMessage: boolean;
  readonly canAssignTasks: boolean;
  readonly canApproveGates: boolean;
  readonly canControlAgents: boolean;
  readonly canInspectComputers: boolean;
}

/** Input to {@link SocietyCollaborationHub.joinHuman}. */
export interface JoinSocietyHumanInput {
  readonly userId: string;
  readonly displayName: string;
  readonly role?: SocietyHumanRole;
  readonly squadIds?: readonly string[];
  readonly permissions?: Partial<SocietyHumanPermissions>;
  readonly metadata?: JsonObject;
}

/** A live human/user participant joined to the society. */
export interface SocietyHumanParticipant {
  readonly userId: string;
  readonly kind: "human";
  readonly displayName: string;
  readonly role: SocietyHumanRole;
  readonly squadIds: readonly string[];
  readonly permissions: SocietyHumanPermissions;
  readonly joinedAt: string;
  readonly metadata?: JsonObject;
}

/** Unified roster view combining human participants and AI agents. */
export interface SocietyUnifiedParticipant {
  readonly id: string;
  readonly kind: SocietyParticipantKind;
  readonly displayName: string;
  readonly role: string;
  readonly squadIds: readonly string[];
  readonly status: string;
  readonly computerId?: string;
}

/** One message posted on the shared team blackboard (human or agent). */
export interface SocietyBlackboardMessage {
  readonly id: string;
  readonly seq: number;
  readonly channel: string;
  readonly authorId: string;
  readonly authorKind: SocietyParticipantKind;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly replyTo?: string;
  readonly at: string;
  readonly metadata?: JsonObject;
}

/** Approval gate lifecycle state. */
export type SocietyApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";

/** Risk tier for an agent action requesting human approval. */
export type SocietyApprovalRisk = "low" | "medium" | "high" | "critical";

/** Control verbs shared by local collaboration and the remote swarm hub. */
export type SocietyControlVerb = "pause" | "resume" | "stop" | "steer" | "retry" | "reassign" | "hold" | "release";

/** A gated action request waiting on (or decided by) a human participant. */
export interface SocietyApprovalRecord {
  readonly id: string;
  readonly societyId: string;
  readonly agentId: string;
  readonly squadId?: string;
  readonly action: string;
  readonly summary: string;
  readonly riskLevel: SocietyApprovalRisk;
  readonly status: SocietyApprovalStatus;
  readonly requestedAt: string;
  readonly decidedAt?: string;
  readonly decidedByUserId?: string;
  readonly decisionNote?: string;
  readonly metadata?: JsonObject;
}

/** High-priority steering directive injected by a human into a live agent or squad. */
export interface AgentSteeringDirective {
  readonly id: string;
  readonly targetAgentId: string;
  readonly squadId?: string;
  readonly actorUserId: string;
  readonly directive: string;
  readonly priority: "normal" | "urgent";
  readonly at: string;
  readonly consumedAt?: string;
}

/** Logical agent checkpoint used for live human-triggered rewind. */
export interface AgentCheckpointRecord {
  readonly checkpointId: string;
  readonly agentId: string;
  readonly step: number;
  readonly label: string;
  readonly state: JsonObject;
  readonly recordedAt: string;
}

/** Result of a human-triggered agent rewind. */
export interface AgentRewindReceipt {
  readonly agentId: string;
  readonly actorUserId: string;
  readonly targetCheckpoint: AgentCheckpointRecord;
  readonly discardedCheckpoints: number;
  readonly reason: string;
  readonly rewoundAt: string;
}

/** Monotonic live collaboration event streamed to Console SSE, WebSocket, and TUI watch clients. */
export interface SocietyLiveEvent {
  readonly seq: number;
  readonly id: string;
  readonly societyId: string;
  readonly type:
    | "human_joined"
    | "human_left"
    | "blackboard_message"
    | "task_assigned"
    | "task_reassigned"
    | "approval_requested"
    | "approval_decided"
    | "agent_paused"
    | "agent_resumed"
    | "agent_steered"
    | "agent_rewound"
    | "squad_paused"
    | "squad_resumed"
    | "squad_steered"
    | "computer_activity";
  readonly actorKind: SocietyParticipantKind | "system";
  readonly actorId: string;
  readonly at: string;
  readonly payload: JsonObject;
}

/** Optional subscription filter for live society event streaming. */
export interface SocietyLiveEventFilter {
  readonly types?: readonly SocietyLiveEvent["type"][];
  readonly squadId?: string;
  readonly agentId?: string;
}

/** Options for {@link createSocietyCollaborationHub}. */
export interface SocietyCollaborationHubOptions {
  readonly societyId: string;
  readonly scheduler: SocietyScheduler;
  readonly topology: HierarchicalSocietyTopology;
  readonly router: SocietyTopicRouter;
  readonly computerPool?: AgentComputerPool;
  readonly maxRetainedEvents?: number;
  readonly maxRetainedMessages?: number;
  readonly nowIso?: () => string;
  readonly idGen?: () => string;
}

/** Clean teardown summary returned by {@link SocietyCollaborationHub.dispose}. */
export interface CollaborationDisposeReceipt {
  readonly clearedTimers: number;
  readonly clearedSubscribers: number;
  readonly cancelledApprovals: number;
}

/** First-class multi-user + multi-agent collaboration interface. */
export interface SocietyCollaborationHub {
  readonly societyId: string;
  joinHuman(input: JoinSocietyHumanInput): SocietyHumanParticipant;
  leaveHuman(userId: string): boolean;
  getHuman(userId: string): SocietyHumanParticipant | undefined;
  listHumans(): readonly SocietyHumanParticipant[];
  listParticipants(): readonly SocietyUnifiedParticipant[];

  postMessage(input: {
    readonly authorId: string;
    readonly authorKind: SocietyParticipantKind;
    readonly channel: string;
    readonly text: string;
    readonly mentions?: readonly string[];
    readonly replyTo?: string;
    readonly metadata?: JsonObject;
  }): SocietyBlackboardMessage;
  listMessages(filter?: { readonly channel?: string; readonly sinceSeq?: number; readonly limit?: number }): readonly SocietyBlackboardMessage[];

  assignTask(input: {
    readonly actorUserId: string;
    readonly workItem: SocietyWorkItemInput;
    readonly targetAgentId?: string;
    readonly dueBy?: string;
  }): Assignment;
  reassignTask(input: {
    readonly actorUserId: string;
    readonly workItemId: string;
    readonly fromAgentId: string;
    readonly toAgentId?: string;
    readonly reason: string;
  }): Assignment;

  requestApproval(input: {
    readonly agentId: string;
    readonly squadId?: string;
    readonly action: string;
    readonly summary: string;
    readonly riskLevel?: SocietyApprovalRisk;
    readonly metadata?: JsonObject;
    readonly timeoutMs?: number;
  }): { readonly record: SocietyApprovalRecord; readonly decision: Promise<SocietyApprovalRecord> };
  decideApproval(
    approvalId: string,
    input: { readonly actorUserId: string; readonly decision: "approved" | "rejected"; readonly note?: string }
  ): SocietyApprovalRecord;
  getApproval(approvalId: string): SocietyApprovalRecord | undefined;
  listApprovals(filter?: { readonly status?: SocietyApprovalStatus; readonly agentId?: string }): readonly SocietyApprovalRecord[];

  pauseAgent(actorUserId: string, agentId: string, reason?: string): void;
  resumeAgent(actorUserId: string, agentId: string): void;
  isAgentPaused(agentId: string): boolean;
  steerAgent(actorUserId: string, agentId: string, directive: string, priority?: "normal" | "urgent"): AgentSteeringDirective;
  consumeSteeringDirectives(agentId: string): readonly AgentSteeringDirective[];
  recordCheckpoint(input: { readonly agentId: string; readonly step: number; readonly label: string; readonly state: JsonObject }): AgentCheckpointRecord;
  listCheckpoints(agentId: string): readonly AgentCheckpointRecord[];
  rewindAgent(actorUserId: string, agentId: string, checkpointId: string, reason?: string): AgentRewindReceipt;

  pauseSquad(actorUserId: string, squadId: string, reason?: string): readonly string[];
  resumeSquad(actorUserId: string, squadId: string): readonly string[];
  steerSquad(actorUserId: string, squadId: string, directive: string, priority?: "normal" | "urgent"): readonly AgentSteeringDirective[];

  inspectAgentComputer(actorUserId: string, agentId: string): AgentComputerInspection | undefined;
  emitComputerActivity(agentId: string, summary: JsonObject): SocietyLiveEvent;

  subscribe(listener: (event: SocietyLiveEvent) => void, filter?: SocietyLiveEventFilter): () => void;
  replaySince(sinceSeq: number, limit?: number): readonly SocietyLiveEvent[];
  dispose(): CollaborationDisposeReceipt;
}

/** Format one {@link SocietyLiveEvent} as an RFC-compliant Server-Sent Event frame (`text/event-stream`). */
export function formatSocietySseEvent(event: SocietyLiveEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function defaultPermissionsForRole(role: SocietyHumanRole): SocietyHumanPermissions {
  if (role === "observer") {
    return {
      canMessage: false,
      canAssignTasks: false,
      canApproveGates: false,
      canControlAgents: false,
      canInspectComputers: true
    };
  }
  return {
    canMessage: true,
    canAssignTasks: true,
    canApproveGates: true,
    canControlAgents: true,
    canInspectComputers: true
  };
}

function extractInlineMentions(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s,(])@([A-Za-z0-9._:-]{1,64})/gu;
  for (const match of text.matchAll(re)) {
    const id = match[1];
    if (id !== undefined && id.length > 0) found.add(id);
  }
  return [...found];
}

/** Create a first-class multi-user + multi-agent collaboration hub for a live society. */
export function createSocietyCollaborationHub(options: SocietyCollaborationHubOptions): SocietyCollaborationHub {
  const societyId = options.societyId.trim();
  if (societyId.length === 0) {
    throw new SocietySchedulerError("MISSING_FIELD", "createSocietyCollaborationHub: societyId is required.");
  }
  const { scheduler, topology, router, computerPool } = options;
  const nowIso = options.nowIso ?? defaultNowIso;
  const idGen = options.idGen ?? (() => createId("collab"));
  const maxRetainedEvents = Math.max(64, Math.floor(options.maxRetainedEvents ?? 10_000));
  const maxRetainedMessages = Math.max(64, Math.floor(options.maxRetainedMessages ?? 5_000));

  const humans = new Map<string, SocietyHumanParticipant>();
  const messages: SocietyBlackboardMessage[] = [];
  const approvals = new Map<string, SocietyApprovalRecord>();
  const pendingApprovalResolvers = new Map<
    string,
    { readonly resolve: (record: SocietyApprovalRecord) => void; readonly timer?: ReturnType<typeof setTimeout> }
  >();
  const steeringQueues = new Map<string, AgentSteeringDirective[]>();
  const checkpointsByAgent = new Map<string, AgentCheckpointRecord[]>();
  const pausedAgents = new Set<string>();
  const liveEvents: SocietyLiveEvent[] = [];
  const subscribers = new Set<{ readonly listener: (event: SocietyLiveEvent) => void; readonly filter?: SocietyLiveEventFilter }>();

  let messageSeq = 0;
  let eventSeq = 0;

  const pushLiveEvent = (
    type: SocietyLiveEvent["type"],
    actorKind: SocietyLiveEvent["actorKind"],
    actorId: string,
    payload: JsonObject
  ): SocietyLiveEvent => {
    const event: SocietyLiveEvent = {
      seq: eventSeq,
      id: idGen(),
      societyId,
      type,
      actorKind,
      actorId,
      at: nowIso(),
      payload
    };
    eventSeq += 1;
    liveEvents.push(event);
    if (liveEvents.length > maxRetainedEvents) {
      liveEvents.splice(0, liveEvents.length - maxRetainedEvents);
    }
    for (const sub of [...subscribers]) {
      const f = sub.filter;
      if (f !== undefined) {
        if (f.types !== undefined && !f.types.includes(event.type)) continue;
        if (f.squadId !== undefined && payload["squadId"] !== f.squadId) continue;
        const filterAgentId = Object.hasOwn(f, "agentId") ? f.agentId : undefined;
        const payloadAgentId = Object.hasOwn(payload, "agentId") ? payload["agentId"] : undefined;
        const payloadTargetAgentId = Object.hasOwn(payload, "targetAgentId") ? payload["targetAgentId"] : undefined;
        if (filterAgentId !== undefined && payloadAgentId !== filterAgentId && payloadTargetAgentId !== filterAgentId) {
          continue;
        }
      }
      try {
        sub.listener(event);
      } catch {
        // Subscriber failure never breaks society coordination.
      }
    }
    return event;
  };

  /** Fail-closed human actor check: prevents agents from spoofing human approvals or controls. */
  const requireHuman = (userId: string, perm: keyof SocietyHumanPermissions): SocietyHumanParticipant => {
    const id = typeof userId === "string" ? userId.trim() : "";
    if (id.length === 0) {
      throw new SocietySchedulerError("UNAUTHORIZED_ACTOR", "Human actor userId is required.");
    }
    const human = humans.get(id);
    if (human === undefined) {
      throw new SocietySchedulerError(
        "UNAUTHORIZED_ACTOR",
        `Actor "${id}" is not a registered human participant in society ${societyId}; non-human or unknown actors are refused.`,
        { actorId: id, permission: perm }
      );
    }
    if (!human.permissions[perm]) {
      throw new SocietySchedulerError(
        "UNAUTHORIZED_ACTOR",
        `Human participant "${id}" (${human.role}) lacks permission "${perm}".`,
        { actorId: id, role: human.role, permission: perm }
      );
    }
    return human;
  };

  const settleApproval = (
    approvalId: string,
    status: Exclude<SocietyApprovalStatus, "pending">,
    actorId: string,
    actorKind: SocietyLiveEvent["actorKind"],
    decidedByUserId?: string,
    note?: string
  ): SocietyApprovalRecord => {
    const existing = approvals.get(approvalId);
    if (existing === undefined) {
      throw new SocietySchedulerError("UNKNOWN_APPROVAL", `Unknown approval request: ${approvalId}.`, { approvalId });
    }
    if (existing.status !== "pending") {
      throw new SocietySchedulerError(
        "APPROVAL_ALREADY_DECIDED",
        `Approval ${approvalId} is already ${existing.status}.`,
        { approvalId, status: existing.status }
      );
    }
    const decidedAt = nowIso();
    const settled: SocietyApprovalRecord = {
      ...existing,
      status,
      decidedAt,
      ...(decidedByUserId !== undefined ? { decidedByUserId } : {}),
      ...(note !== undefined ? { decisionNote: note } : {})
    };
    approvals.set(approvalId, settled);
    const pending = pendingApprovalResolvers.get(approvalId);
    if (pending !== undefined) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pendingApprovalResolvers.delete(approvalId);
      pending.resolve(settled);
    }
    scheduler.recordMessage({
      sender: { id: actorId, kind: actorKind === "human" ? "agent" : "society", societyId },
      recipients: [{ id: existing.agentId, kind: "agent", societyId }],
      summary: `Approval ${approvalId} (${existing.action}) ${status}${decidedByUserId ? ` by ${decidedByUserId}` : ""}.`,
      payload: {
        approvalId,
        agentId: existing.agentId,
        action: existing.action,
        status,
        ...(decidedByUserId !== undefined ? { decidedByUserId } : {}),
        ...(note !== undefined ? { note } : {})
      }
    });
    pushLiveEvent("approval_decided", actorKind, actorId, {
      approvalId,
      agentId: existing.agentId,
      ...(existing.squadId !== undefined ? { squadId: existing.squadId } : {}),
      action: existing.action,
      status,
      ...(decidedByUserId !== undefined ? { decidedByUserId } : {}),
      ...(note !== undefined ? { note } : {})
    });
    return settled;
  };

  return {
    societyId,

    joinHuman(input): SocietyHumanParticipant {
      const userId = input.userId.trim();
      const displayName = input.displayName.trim();
      if (userId.length === 0 || displayName.length === 0) {
        throw new SocietySchedulerError("MISSING_FIELD", "joinHuman: userId and displayName are required.");
      }
      const role: SocietyHumanRole = input.role ?? "user";
      const defaults = defaultPermissionsForRole(role);
      const customPerms = Object.hasOwn(input, "permissions") ? input.permissions : undefined;
      const permissions: SocietyHumanPermissions = {
        canMessage: customPerms !== undefined && Object.hasOwn(customPerms, "canMessage") && customPerms.canMessage !== undefined ? customPerms.canMessage : defaults.canMessage,
        canAssignTasks: customPerms !== undefined && Object.hasOwn(customPerms, "canAssignTasks") && customPerms.canAssignTasks !== undefined ? customPerms.canAssignTasks : defaults.canAssignTasks,
        canApproveGates: customPerms !== undefined && Object.hasOwn(customPerms, "canApproveGates") && customPerms.canApproveGates !== undefined ? customPerms.canApproveGates : defaults.canApproveGates,
        canControlAgents: customPerms !== undefined && Object.hasOwn(customPerms, "canControlAgents") && customPerms.canControlAgents !== undefined ? customPerms.canControlAgents : defaults.canControlAgents,
        canInspectComputers: customPerms !== undefined && Object.hasOwn(customPerms, "canInspectComputers") && customPerms.canInspectComputers !== undefined ? customPerms.canInspectComputers : defaults.canInspectComputers
      };
      const squadIds = [...new Set((input.squadIds ?? []).map((s) => s.trim()).filter((s) => s.length > 0))];
      const participant: SocietyHumanParticipant = {
        userId,
        kind: "human",
        displayName,
        role,
        squadIds,
        permissions,
        joinedAt: nowIso(),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      };
      humans.set(userId, participant);
      topology.registerMember({
        id: userId,
        kind: "human",
        displayName,
        role,
        squadId: squadIds[0] ?? "humans",
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      });
      pushLiveEvent("human_joined", "human", userId, {
        userId,
        displayName,
        role,
        squadIds: [...squadIds]
      });
      return participant;
    },

    leaveHuman(userId): boolean {
      const existing = humans.get(userId);
      if (existing === undefined) return false;
      humans.delete(userId);
      topology.unregisterMember(userId);
      router.unsubscribeAll(userId);
      pushLiveEvent("human_left", "human", userId, { userId, displayName: existing.displayName });
      return true;
    },

    getHuman(userId): SocietyHumanParticipant | undefined {
      return humans.get(userId);
    },

    listHumans(): readonly SocietyHumanParticipant[] {
      return [...humans.values()];
    },

    listParticipants(): readonly SocietyUnifiedParticipant[] {
      const out: SocietyUnifiedParticipant[] = [];
      for (const h of humans.values()) {
        out.push({
          id: h.userId,
          kind: "human",
          displayName: h.displayName,
          role: h.role,
          squadIds: h.squadIds,
          status: "active"
        });
      }
      for (const m of scheduler.listMembers()) {
        const topo = topology.getMember(m.process.id);
        const comp = computerPool?.inspectComputer(m.process.id);
        out.push({
          id: m.process.id,
          kind: "agent",
          displayName: topo?.displayName ?? m.process.id,
          role: m.role ?? topo?.role ?? "worker",
          squadIds: topo !== undefined ? [topo.squadId] : [],
          status: pausedAgents.has(m.process.id) ? "paused" : m.status,
          ...(comp !== undefined ? { computerId: comp.computerId } : {})
        });
      }
      return out;
    },

    postMessage(input): SocietyBlackboardMessage {
      const authorId = input.authorId.trim();
      const channel = input.channel.trim();
      const text = input.text.trim();
      if (authorId.length === 0 || channel.length === 0 || text.length === 0) {
        throw new SocietySchedulerError("MISSING_FIELD", "postMessage: authorId, channel, and text are required.");
      }
      if (input.authorKind === "human") {
        requireHuman(authorId, "canMessage");
      }
      const mentions = [...new Set([...(input.mentions ?? []), ...extractInlineMentions(text)])];
      const msg: SocietyBlackboardMessage = {
        id: idGen(),
        seq: messageSeq,
        channel,
        authorId,
        authorKind: input.authorKind,
        text,
        mentions,
        ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
        at: nowIso(),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      };
      messageSeq += 1;
      messages.push(msg);
      if (messages.length > maxRetainedMessages) {
        messages.splice(0, messages.length - maxRetainedMessages);
      }

      // Route ONLY over the targeted channel or explicit @mentions (zero O(N^2) global broadcast!).
      router.publish({
        topic: channel,
        senderId: authorId,
        senderKind: input.authorKind,
        ...(mentions.length > 0 ? { targetIds: mentions } : {}),
        summary: text.slice(0, 200),
        payload: { messageId: msg.id, channel, authorKind: input.authorKind, mentions: [...mentions] }
      });
      for (const mentionedId of mentions) {
        router.publish({
          topic: `mention:${mentionedId}`,
          senderId: authorId,
          senderKind: input.authorKind,
          targetIds: [mentionedId],
          summary: text.slice(0, 200),
          payload: { messageId: msg.id, channel, authorId, authorKind: input.authorKind }
        });
      }

      scheduler.recordMessage({
        sender: { id: authorId, kind: "agent", societyId },
        ...(mentions.length > 0 ? { recipients: mentions.map((id) => ({ id, kind: "agent" as const, societyId })) } : {}),
        summary: `[${input.authorKind}:${channel}] ${text.slice(0, 200)}`,
        payload: { messageId: msg.id, channel, authorKind: input.authorKind, mentions: [...mentions] }
      });

      pushLiveEvent("blackboard_message", input.authorKind, authorId, {
        messageId: msg.id,
        seq: msg.seq,
        channel,
        authorId,
        authorKind: input.authorKind,
        text,
        mentions: [...mentions]
      });
      return msg;
    },

    listMessages(filter): readonly SocietyBlackboardMessage[] {
      const sinceSeq = filter?.sinceSeq ?? -1;
      const limit = filter?.limit;
      const out: SocietyBlackboardMessage[] = [];
      for (const m of messages) {
        if (m.seq <= sinceSeq) continue;
        if (filter?.channel !== undefined && m.channel !== filter.channel) continue;
        out.push(m);
        if (limit !== undefined && out.length >= limit) break;
      }
      return out;
    },

    assignTask(input): Assignment {
      requireHuman(input.actorUserId, "canAssignTasks");
      const assignment = scheduler.assign(input.workItem, {
        ...(input.targetAgentId !== undefined ? { memberId: input.targetAgentId } : {}),
        ...(input.dueBy !== undefined ? { dueBy: input.dueBy } : {}),
        withinCapacity: false
      });
      pushLiveEvent("task_assigned", "human", input.actorUserId, {
        workItemId: assignment.workItem.id,
        assignmentId: assignment.id,
        targetAgentId: assignment.memberId,
        description: assignment.workItem.description
      });
      return assignment;
    },

    reassignTask(input): Assignment {
      requireHuman(input.actorUserId, "canAssignTasks");
      const reason = input.reason.trim();
      if (reason.length === 0) {
        throw new SocietySchedulerError("MISSING_FIELD", "reassignTask: reason is required.");
      }
      const successor = scheduler.reassignUnavailable(input.workItemId, {
        reason: `human(${input.actorUserId}): ${reason}`,
        unavailableMemberIds: [input.fromAgentId],
        withinCapacity: false,
        successorMetadata: {
          reassignedByUserId: input.actorUserId,
          ...(input.toAgentId !== undefined ? { requestedTargetAgentId: input.toAgentId } : {})
        }
      });
      pushLiveEvent("task_reassigned", "human", input.actorUserId, {
        workItemId: successor.workItem.id,
        fromAgentId: input.fromAgentId,
        targetAgentId: successor.memberId,
        assignmentId: successor.id,
        reason
      });
      return successor;
    },

    requestApproval(input) {
      const agentId = input.agentId.trim();
      const action = input.action.trim();
      const summary = input.summary.trim();
      if (agentId.length === 0 || action.length === 0 || summary.length === 0) {
        throw new SocietySchedulerError("MISSING_FIELD", "requestApproval: agentId, action, and summary are required.");
      }
      const id = createId("appr");
      const record: SocietyApprovalRecord = {
        id,
        societyId,
        agentId,
        ...(input.squadId !== undefined ? { squadId: input.squadId } : {}),
        action,
        summary,
        riskLevel: input.riskLevel ?? "high",
        status: "pending",
        requestedAt: nowIso(),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      };
      approvals.set(id, record);
      let resolveFn!: (rec: SocietyApprovalRecord) => void;
      const decision = new Promise<SocietyApprovalRecord>((resolve) => {
        resolveFn = resolve;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (approvals.get(id)?.status === "pending") {
            settleApproval(id, "expired", `scheduler:${societyId}`, "system", undefined, "approval_timeout");
          }
        }, input.timeoutMs);
        timer.unref?.();
      }
      pendingApprovalResolvers.set(id, { resolve: resolveFn, ...(timer !== undefined ? { timer } : {}) });
      router.publish({
        topic: "human:approvals",
        senderId: agentId,
        senderKind: "agent",
        summary: `Approval required (${record.riskLevel}): ${action} — ${summary}`,
        payload: { approvalId: id, agentId, action, riskLevel: record.riskLevel }
      });
      pushLiveEvent("approval_requested", "agent", agentId, {
        approvalId: id,
        agentId,
        ...(record.squadId !== undefined ? { squadId: record.squadId } : {}),
        action,
        summary,
        riskLevel: record.riskLevel
      });
      return { record, decision };
    },

    decideApproval(approvalId, input): SocietyApprovalRecord {
      const human = requireHuman(input.actorUserId, "canApproveGates");
      if (input.decision !== "approved" && input.decision !== "rejected") {
        throw new SocietySchedulerError("INVALID_ARGUMENT", `decideApproval: decision must be "approved" or "rejected".`);
      }
      return settleApproval(approvalId, input.decision, human.userId, "human", human.userId, input.note?.trim());
    },

    getApproval(approvalId): SocietyApprovalRecord | undefined {
      return approvals.get(approvalId);
    },

    listApprovals(filter): readonly SocietyApprovalRecord[] {
      const filterStatus = filter !== undefined && Object.hasOwn(filter, "status") ? filter.status : undefined;
      const filterAgentId = filter !== undefined && Object.hasOwn(filter, "agentId") ? filter.agentId : undefined;
      const out: SocietyApprovalRecord[] = [];
      for (const rec of approvals.values()) {
        if (filterStatus !== undefined && rec.status !== filterStatus) continue;
        if (filterAgentId !== undefined && rec.agentId !== filterAgentId) continue;
        out.push(rec);
      }
      return out;
    },

    pauseAgent(actorUserId, agentId, reason = "human_pause"): void {
      const human = requireHuman(actorUserId, "canControlAgents");
      pausedAgents.add(agentId);
      scheduler.pause(agentId);
      pushLiveEvent("agent_paused", "human", human.userId, { agentId, reason });
    },

    resumeAgent(actorUserId, agentId): void {
      const human = requireHuman(actorUserId, "canControlAgents");
      pausedAgents.delete(agentId);
      scheduler.resume(agentId);
      pushLiveEvent("agent_resumed", "human", human.userId, { agentId });
    },

    isAgentPaused(agentId): boolean {
      return pausedAgents.has(agentId);
    },

    steerAgent(actorUserId, agentId, directive, priority = "urgent"): AgentSteeringDirective {
      const human = requireHuman(actorUserId, "canControlAgents");
      const trimmed = directive.trim();
      if (trimmed.length === 0) {
        throw new SocietySchedulerError("MISSING_FIELD", "steerAgent: directive is required.");
      }
      const topo = topology.getMember(agentId);
      const entry: AgentSteeringDirective = {
        id: idGen(),
        targetAgentId: agentId,
        ...(topo !== undefined ? { squadId: topo.squadId } : {}),
        actorUserId: human.userId,
        directive: trimmed,
        priority,
        at: nowIso()
      };
      let q = steeringQueues.get(agentId);
      if (q === undefined) {
        q = [];
        steeringQueues.set(agentId, q);
      }
      q.push(entry);
      router.publish({
        topic: `steer:${agentId}`,
        senderId: human.userId,
        senderKind: "human",
        targetIds: [agentId],
        summary: trimmed.slice(0, 200),
        payload: { directiveId: entry.id, priority }
      });
      pushLiveEvent("agent_steered", "human", human.userId, {
        directiveId: entry.id,
        agentId,
        ...(entry.squadId !== undefined ? { squadId: entry.squadId } : {}),
        directive: trimmed,
        priority
      });
      return entry;
    },

    consumeSteeringDirectives(agentId): readonly AgentSteeringDirective[] {
      const q = steeringQueues.get(agentId);
      if (q === undefined || q.length === 0) return [];
      steeringQueues.delete(agentId);
      const consumedAt = nowIso();
      return q.map((d) => ({ ...d, consumedAt }));
    },

    recordCheckpoint(input): AgentCheckpointRecord {
      const record: AgentCheckpointRecord = {
        checkpointId: createId("ckpt"),
        agentId: input.agentId,
        step: input.step,
        label: input.label,
        state: input.state,
        recordedAt: nowIso()
      };
      let list = checkpointsByAgent.get(input.agentId);
      if (list === undefined) {
        list = [];
        checkpointsByAgent.set(input.agentId, list);
      }
      list.push(record);
      return record;
    },

    listCheckpoints(agentId): readonly AgentCheckpointRecord[] {
      return [...(checkpointsByAgent.get(agentId) ?? [])];
    },

    rewindAgent(actorUserId, agentId, checkpointId, reason = "human_rewind"): AgentRewindReceipt {
      const human = requireHuman(actorUserId, "canControlAgents");
      const list = checkpointsByAgent.get(agentId);
      const idx = list?.findIndex((c) => c.checkpointId === checkpointId) ?? -1;
      if (list === undefined || idx < 0) {
        throw new SocietySchedulerError("INVALID_ARGUMENT", `Unknown checkpoint ${checkpointId} for agent ${agentId}.`, {
          agentId,
          checkpointId
        });
      }
      const target = list[idx]!;
      const discarded = list.length - (idx + 1);
      list.splice(idx + 1);
      const rewoundAt = nowIso();
      pushLiveEvent("agent_rewound", "human", human.userId, {
        agentId,
        checkpointId: target.checkpointId,
        step: target.step,
        discardedCheckpoints: discarded,
        reason
      });
      return {
        agentId,
        actorUserId: human.userId,
        targetCheckpoint: target,
        discardedCheckpoints: discarded,
        reason,
        rewoundAt
      };
    },

    pauseSquad(actorUserId, squadId, reason = "human_squad_pause"): readonly string[] {
      const human = requireHuman(actorUserId, "canControlAgents");
      const affected: string[] = [];
      for (const m of topology.squadMembers(squadId)) {
        if (m.kind !== "agent") continue;
        pausedAgents.add(m.id);
        try {
          scheduler.pause(m.id);
        } catch {
          // Member may have already been removed.
        }
        affected.push(m.id);
      }
      pushLiveEvent("squad_paused", "human", human.userId, { squadId, reason, affectedCount: affected.length });
      return affected;
    },

    resumeSquad(actorUserId, squadId): readonly string[] {
      const human = requireHuman(actorUserId, "canControlAgents");
      const affected: string[] = [];
      for (const m of topology.squadMembers(squadId)) {
        if (m.kind !== "agent") continue;
        pausedAgents.delete(m.id);
        try {
          scheduler.resume(m.id);
        } catch {
          // Member may have already been removed.
        }
        affected.push(m.id);
      }
      pushLiveEvent("squad_resumed", "human", human.userId, { squadId, affectedCount: affected.length });
      return affected;
    },

    steerSquad(actorUserId, squadId, directive, priority = "urgent"): readonly AgentSteeringDirective[] {
      const human = requireHuman(actorUserId, "canControlAgents");
      const directives: AgentSteeringDirective[] = [];
      for (const m of topology.squadMembers(squadId)) {
        if (m.kind !== "agent") continue;
        directives.push(this.steerAgent(human.userId, m.id, directive, priority));
      }
      pushLiveEvent("squad_steered", "human", human.userId, {
        squadId,
        directive: directive.trim(),
        priority,
        affectedCount: directives.length
      });
      return directives;
    },

    inspectAgentComputer(actorUserId, agentId): AgentComputerInspection | undefined {
      requireHuman(actorUserId, "canInspectComputers");
      return computerPool?.inspectComputer(agentId);
    },

    emitComputerActivity(agentId, summary): SocietyLiveEvent {
      return pushLiveEvent("computer_activity", "agent", agentId, { agentId, ...summary });
    },

    subscribe(listener, filter): () => void {
      const entry = { listener, ...(filter !== undefined ? { filter } : {}) };
      subscribers.add(entry);
      return () => {
        subscribers.delete(entry);
      };
    },

    replaySince(sinceSeq, limit): readonly SocietyLiveEvent[] {
      const out: SocietyLiveEvent[] = [];
      for (const ev of liveEvents) {
        if (ev.seq <= sinceSeq) continue;
        out.push(ev);
        if (limit !== undefined && out.length >= limit) break;
      }
      return out;
    },

    dispose(): CollaborationDisposeReceipt {
      let clearedTimers = 0;
      let cancelledApprovals = 0;
      for (const [approvalId, pending] of [...pendingApprovalResolvers.entries()]) {
        if (pending.timer !== undefined) {
          clearTimeout(pending.timer);
          clearedTimers += 1;
        }
        const existing = approvals.get(approvalId);
        if (existing !== undefined && existing.status === "pending") {
          const cancelled: SocietyApprovalRecord = {
            ...existing,
            status: "cancelled",
            decidedAt: nowIso(),
            decisionNote: "society_disposed"
          };
          approvals.set(approvalId, cancelled);
          pending.resolve(cancelled);
          cancelledApprovals += 1;
        }
      }
      pendingApprovalResolvers.clear();
      const clearedSubscribers = subscribers.size;
      subscribers.clear();
      return { clearedTimers, clearedSubscribers, cancelledApprovals };
    }
  };
}
