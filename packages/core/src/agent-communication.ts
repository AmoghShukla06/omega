import { createId, nowIso } from "./id.js";
import type { AgentId, ContentPart, JsonObject, JsonValue, Modality, SandboxPolicy, ToolName } from "./types.js";

export type AgentEndpointKind = "agent" | "workflow_node" | "subagent" | "remote_agent" | "human" | "tool" | "system";
export type AgentMessageIntent =
  | "request"
  | "response"
  | "handoff"
  | "delegation"
  | "status"
  | "approval"
  | "context"
  | "negotiation"
  | "event";
export type AgentMessagePriority = "low" | "normal" | "high" | "urgent";
export type AgentConfidentiality = "public" | "internal" | "confidential" | "restricted";
export type AgentTaskStatus = "proposed" | "accepted" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "timed_out";
export type AgentCommitmentStatus = "proposed" | "accepted" | "active" | "fulfilled" | "revised" | "blocked" | "cancelled" | "failed";
export type ContextLeasePermission = "read" | "cite" | "write_back" | "delegate" | "retain";
export type AgentNegotiationMoveKind = "ask" | "offer" | "counter" | "accept" | "reject" | "clarify" | "escalate";
export type AgentSocietyDecisionRule = "advisory" | "owner_decides" | "majority" | "unanimous" | "quorum" | "consensus";
export type AgentDeliberationStance = "support" | "oppose" | "concern" | "block" | "abstain";
export type AgentSocietyDecisionStatus = "proposed" | "approved" | "rejected" | "deferred" | "escalated";

export interface AgentEndpoint {
  readonly id: string;
  readonly kind: AgentEndpointKind;
  readonly name?: string;
  readonly agentId?: AgentId;
  readonly trustDomain?: string;
  readonly modalities?: readonly Modality[];
  readonly capabilities?: readonly string[];
  readonly transports?: readonly string[];
  readonly authScopes?: readonly string[];
  readonly policyRefs?: readonly string[];
  readonly costHint?: JsonObject;
  readonly latencyHintMs?: number;
  readonly metadata?: JsonObject;
}

export interface AgentReference {
  readonly id: string;
  readonly kind?: AgentEndpointKind;
  readonly agentId?: AgentId;
  readonly name?: string;
}

export interface AgentMessage {
  readonly id: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly from: AgentReference;
  readonly to: AgentReference;
  readonly intent: AgentMessageIntent;
  readonly content: string | JsonValue | readonly ContentPart[];
  readonly contentSummary?: string;
  readonly priority?: AgentMessagePriority;
  readonly confidentiality?: AgentConfidentiality;
  readonly contextRefs?: readonly string[];
  readonly memoryRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly timestamp: string;
  readonly metadata?: JsonObject;
}

/**
 * Limits declared for an agent task. They travel with the task; validating a task checks that each
 * limit is a positive integer (`maxCostUsd` a non-negative number). Orchestration plans and receipts do not enforce them.
 */
export interface AgentTaskBudget {
  /** The most the task may spend, in US dollars. */
  readonly maxCostUsd?: number;
  /** The longest the task may take, in milliseconds. */
  readonly maxDurationMs?: number;
  /** The most model calls the task may make. */
  readonly maxModelCalls?: number;
  /** The most tool calls the task may make. */
  readonly maxToolCalls?: number;
  /** The most subtasks the task may delegate. */
  readonly maxSubtasks?: number;
  /** Free-form JSON kept with the budget. */
  readonly metadata?: JsonObject;
}

export interface AgentTask {
  readonly id: string;
  readonly parentTaskId?: string;
  readonly from: AgentReference;
  readonly to: AgentReference;
  readonly objective: string;
  readonly status: AgentTaskStatus;
  readonly successCriteria?: readonly string[];
  readonly allowedTools?: readonly ToolName[];
  readonly sandbox?: Pick<SandboxPolicy, "mode" | "network" | "root" | "commandAllowlist" | "trustedCommandLines" | "commandDenylist">;
  readonly budget?: AgentTaskBudget;
  readonly deadline?: string;
  readonly approvalRequirements?: readonly string[];
  readonly expectedEvidence?: readonly string[];
  readonly contextLeaseIds?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata?: JsonObject;
}

export interface AgentCommitment {
  readonly id: string;
  readonly taskId?: string;
  readonly from: AgentReference;
  readonly to?: AgentReference;
  readonly statement: string;
  readonly status: AgentCommitmentStatus;
  readonly confidence?: number;
  readonly dueAt?: string;
  readonly dependencies?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata?: JsonObject;
}

export interface ContextLeaseRef {
  readonly kind: "memory" | "context" | "artifact" | "trace" | "file" | "custom";
  readonly id: string;
  readonly uri?: string;
  readonly metadata?: JsonObject;
}

export interface ContextLease {
  readonly id: string;
  readonly issuer: AgentReference;
  readonly holder: AgentReference;
  readonly refs: readonly ContextLeaseRef[];
  readonly permissions: readonly ContextLeasePermission[];
  readonly scope?: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

export interface AgentNegotiationMove {
  readonly id: string;
  readonly taskId?: string;
  readonly from: AgentReference;
  readonly to: AgentReference;
  readonly kind: AgentNegotiationMoveKind;
  readonly terms?: JsonObject;
  readonly message?: string;
  readonly timestamp: string;
  readonly metadata?: JsonObject;
}

export interface AgentSocietyMember {
  readonly endpoint: AgentReference;
  readonly role: string;
  readonly duties?: readonly string[];
  readonly authority?: readonly string[];
  readonly required?: boolean;
  readonly weight?: number;
  readonly metadata?: JsonObject;
}

export interface AgentSocietyPolicy {
  readonly decisionRule?: AgentSocietyDecisionRule;
  readonly quorum?: number;
  readonly quorumPercent?: number;
  readonly requireDissentCapture?: boolean;
  readonly maxDeliberationTurns?: number;
  readonly reviewRequiredFor?: readonly string[];
  readonly escalationEndpoint?: AgentReference;
  readonly metadata?: JsonObject;
}

export interface AgentSociety {
  readonly id: string;
  readonly name?: string;
  readonly purpose: string;
  readonly members: readonly AgentSocietyMember[];
  readonly policy?: AgentSocietyPolicy;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

export interface AgentDeliberationContribution {
  readonly id: string;
  readonly societyId: string;
  readonly topicId: string;
  readonly from: AgentReference;
  readonly stance: AgentDeliberationStance;
  readonly statement: string;
  readonly evidenceRefs?: readonly string[];
  readonly contextRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly timestamp: string;
  readonly metadata?: JsonObject;
}

export interface AgentSocietyDecisionVote {
  readonly voter: AgentReference;
  readonly stance: AgentDeliberationStance;
  readonly weight?: number;
  readonly rationale?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface AgentSocietyDecision {
  readonly id: string;
  readonly societyId: string;
  readonly topicId: string;
  readonly question: string;
  readonly status: AgentSocietyDecisionStatus;
  readonly rule?: AgentSocietyDecisionRule;
  readonly outcome?: string;
  readonly rationale?: string;
  readonly decidedBy?: AgentReference;
  readonly quorum?: number;
  readonly participantCount?: number;
  readonly eligibleCount?: number;
  readonly votes?: readonly AgentSocietyDecisionVote[];
  readonly dissentRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly escalationRefs?: readonly string[];
  readonly timestamp: string;
  readonly metadata?: JsonObject;
}

export interface CommunicationPolicy {
  readonly id: string;
  readonly allowedPeerIds?: readonly string[];
  readonly deniedPeerIds?: readonly string[];
  readonly allowedDataClasses?: readonly string[];
  readonly maxFanout?: number;
  readonly maxDepth?: number;
  readonly privacyClass?: AgentConfidentiality;
  readonly retryLimit?: number;
  readonly requireHumanReviewFor?: readonly string[];
  readonly fallbackEndpointId?: string;
  readonly metadata?: JsonObject;
}

/** What a steer receipt keeps of the note: its length and hash, never its text. */
export interface AgentControlReceipt {
  /** The number of characters in the steer note; the note itself is never persisted. */
  readonly noteLength: number;
  /** SHA-256 of the steer note, for audit correlation without retaining its text. */
  readonly noteSha256: string;
}

/** A host control applied to one society member (a delivered steer), with its redacted receipt. */
export interface AgentControl {
  readonly action: "steered";
  readonly actor: string;
  readonly taskId?: string;
  readonly scope: "member";
  readonly receipt: AgentControlReceipt;
}

export type AgentInteractionEventKind =
  | "agent.message.sent"
  | "agent.control"
  | "agent.task.delegated"
  | "agent.task.completed"
  | "agent.commitment.updated"
  | "agent.context_lease.created"
  | "agent.negotiation.updated"
  | "agent.society.formed"
  | "agent.society.deliberation"
  | "agent.society.decision";

export interface AgentInteractionEvent {
  readonly id: string;
  readonly kind: AgentInteractionEventKind;
  readonly timestamp: string;
  readonly control?: AgentControl;
  readonly message?: AgentMessage;
  readonly task?: AgentTask;
  readonly commitment?: AgentCommitment;
  readonly contextLease?: ContextLease;
  readonly negotiation?: AgentNegotiationMove;
  readonly society?: AgentSociety;
  readonly deliberation?: AgentDeliberationContribution;
  readonly decision?: AgentSocietyDecision;
  readonly metadata?: JsonObject;
}

export interface InteractionTrace {
  readonly id: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly endpoints: readonly AgentEndpoint[];
  readonly events: readonly AgentInteractionEvent[];
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly metadata?: JsonObject;
}

export interface CreateAgentEndpointInput extends Omit<AgentEndpoint, "id"> {
  readonly id?: string;
}

export interface CreateAgentMessageInput extends Omit<AgentMessage, "id" | "timestamp"> {
  readonly id?: string;
  readonly timestamp?: string;
}

export interface CreateAgentTaskInput extends Omit<AgentTask, "id" | "createdAt" | "updatedAt"> {
  readonly id?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface CreateAgentCommitmentInput extends Omit<AgentCommitment, "id" | "createdAt" | "updatedAt"> {
  readonly id?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface CreateContextLeaseInput extends Omit<ContextLease, "id" | "createdAt"> {
  readonly id?: string;
  readonly createdAt?: string;
}

export interface CreateAgentNegotiationMoveInput extends Omit<AgentNegotiationMove, "id" | "timestamp"> {
  readonly id?: string;
  readonly timestamp?: string;
}

export interface CreateAgentSocietyInput extends Omit<AgentSociety, "id" | "createdAt"> {
  readonly id?: string;
  readonly createdAt?: string;
}

export interface CreateAgentDeliberationContributionInput extends Omit<AgentDeliberationContribution, "id" | "timestamp"> {
  readonly id?: string;
  readonly timestamp?: string;
}

export interface CreateAgentSocietyDecisionInput extends Omit<AgentSocietyDecision, "id" | "timestamp"> {
  readonly id?: string;
  readonly timestamp?: string;
}

export function createAgentEndpoint(input: CreateAgentEndpointInput): AgentEndpoint {
  return cleanObject({
    id: input.id ?? createId(`endpoint_${input.kind}`),
    kind: input.kind,
    name: input.name,
    agentId: input.agentId,
    trustDomain: input.trustDomain,
    modalities: input.modalities !== undefined ? [...input.modalities] : undefined,
    capabilities: input.capabilities !== undefined ? [...input.capabilities] : undefined,
    transports: input.transports !== undefined ? [...input.transports] : undefined,
    authScopes: input.authScopes !== undefined ? [...input.authScopes] : undefined,
    policyRefs: input.policyRefs !== undefined ? [...input.policyRefs] : undefined,
    costHint: input.costHint,
    latencyHintMs: input.latencyHintMs,
    metadata: input.metadata
  }) as AgentEndpoint;
}

export function createAgentMessage(input: CreateAgentMessageInput): AgentMessage {
  return cleanObject({
    id: input.id ?? createId("msg"),
    conversationId: input.conversationId,
    taskId: input.taskId,
    from: agentReference(input.from),
    to: agentReference(input.to),
    intent: input.intent,
    content: cloneJson(input.content),
    contentSummary: input.contentSummary ?? summarizeInteractionContent(input.content),
    priority: input.priority,
    confidentiality: input.confidentiality,
    contextRefs: input.contextRefs !== undefined ? [...input.contextRefs] : undefined,
    memoryRefs: input.memoryRefs !== undefined ? [...input.memoryRefs] : undefined,
    artifactRefs: input.artifactRefs !== undefined ? [...input.artifactRefs] : undefined,
    traceRefs: input.traceRefs !== undefined ? [...input.traceRefs] : undefined,
    timestamp: input.timestamp ?? nowIso(),
    metadata: input.metadata
  }) as AgentMessage;
}

export function createAgentTask(input: CreateAgentTaskInput): AgentTask {
  const timestamp = nowIso();
  return cleanObject({
    id: input.id ?? createId("task"),
    parentTaskId: input.parentTaskId,
    from: agentReference(input.from),
    to: agentReference(input.to),
    objective: input.objective,
    status: input.status,
    successCriteria: input.successCriteria !== undefined ? [...input.successCriteria] : undefined,
    allowedTools: input.allowedTools !== undefined ? [...input.allowedTools] : undefined,
    sandbox: input.sandbox !== undefined ? sandboxSummary(input.sandbox) : undefined,
    budget: input.budget,
    deadline: input.deadline,
    approvalRequirements: input.approvalRequirements !== undefined ? [...input.approvalRequirements] : undefined,
    expectedEvidence: input.expectedEvidence !== undefined ? [...input.expectedEvidence] : undefined,
    contextLeaseIds: input.contextLeaseIds !== undefined ? [...input.contextLeaseIds] : undefined,
    createdAt: input.createdAt ?? timestamp,
    updatedAt: input.updatedAt ?? input.createdAt ?? timestamp,
    metadata: input.metadata
  }) as AgentTask;
}

export function createAgentCommitment(input: CreateAgentCommitmentInput): AgentCommitment {
  const timestamp = nowIso();
  return cleanObject({
    id: input.id ?? createId("commitment"),
    taskId: input.taskId,
    from: agentReference(input.from),
    to: input.to !== undefined ? agentReference(input.to) : undefined,
    statement: input.statement,
    status: input.status,
    confidence: input.confidence,
    dueAt: input.dueAt,
    dependencies: input.dependencies !== undefined ? [...input.dependencies] : undefined,
    evidenceRefs: input.evidenceRefs !== undefined ? [...input.evidenceRefs] : undefined,
    createdAt: input.createdAt ?? timestamp,
    updatedAt: input.updatedAt ?? input.createdAt ?? timestamp,
    metadata: input.metadata
  }) as AgentCommitment;
}

export function createContextLease(input: CreateContextLeaseInput): ContextLease {
  return cleanObject({
    id: input.id ?? createId("lease"),
    issuer: agentReference(input.issuer),
    holder: agentReference(input.holder),
    refs: input.refs.map((ref) => ({ ...ref })),
    permissions: [...input.permissions],
    scope: input.scope,
    expiresAt: input.expiresAt,
    revokedAt: input.revokedAt,
    createdAt: input.createdAt ?? nowIso(),
    metadata: input.metadata
  }) as ContextLease;
}

export function createAgentNegotiationMove(input: CreateAgentNegotiationMoveInput): AgentNegotiationMove {
  return cleanObject({
    id: input.id ?? createId("negotiation"),
    taskId: input.taskId,
    from: agentReference(input.from),
    to: agentReference(input.to),
    kind: input.kind,
    terms: input.terms,
    message: input.message,
    timestamp: input.timestamp ?? nowIso(),
    metadata: input.metadata
  }) as AgentNegotiationMove;
}

export function createAgentSociety(input: CreateAgentSocietyInput): AgentSociety {
  return cleanObject({
    id: input.id ?? createId("society"),
    name: input.name,
    purpose: input.purpose,
    members: input.members.map((member) => cleanObject({
      endpoint: agentReference(member.endpoint),
      role: member.role,
      duties: member.duties !== undefined ? [...member.duties] : undefined,
      authority: member.authority !== undefined ? [...member.authority] : undefined,
      required: member.required,
      weight: member.weight,
      metadata: member.metadata
    }) as AgentSocietyMember),
    policy: input.policy !== undefined ? agentSocietyPolicy(input.policy) : undefined,
    createdAt: input.createdAt ?? nowIso(),
    metadata: input.metadata
  }) as AgentSociety;
}

export function createAgentDeliberationContribution(input: CreateAgentDeliberationContributionInput): AgentDeliberationContribution {
  return cleanObject({
    id: input.id ?? createId("deliberation"),
    societyId: input.societyId,
    topicId: input.topicId,
    from: agentReference(input.from),
    stance: input.stance,
    statement: input.statement,
    evidenceRefs: input.evidenceRefs !== undefined ? [...input.evidenceRefs] : undefined,
    contextRefs: input.contextRefs !== undefined ? [...input.contextRefs] : undefined,
    traceRefs: input.traceRefs !== undefined ? [...input.traceRefs] : undefined,
    timestamp: input.timestamp ?? nowIso(),
    metadata: input.metadata
  }) as AgentDeliberationContribution;
}

export function createAgentSocietyDecision(input: CreateAgentSocietyDecisionInput): AgentSocietyDecision {
  return cleanObject({
    id: input.id ?? createId("society_decision"),
    societyId: input.societyId,
    topicId: input.topicId,
    question: input.question,
    status: input.status,
    rule: input.rule,
    outcome: input.outcome,
    rationale: input.rationale,
    decidedBy: input.decidedBy !== undefined ? agentReference(input.decidedBy) : undefined,
    quorum: input.quorum,
    participantCount: input.participantCount,
    eligibleCount: input.eligibleCount,
    votes: input.votes !== undefined ? input.votes.map(agentSocietyDecisionVote) : undefined,
    dissentRefs: input.dissentRefs !== undefined ? [...input.dissentRefs] : undefined,
    evidenceRefs: input.evidenceRefs !== undefined ? [...input.evidenceRefs] : undefined,
    escalationRefs: input.escalationRefs !== undefined ? [...input.escalationRefs] : undefined,
    timestamp: input.timestamp ?? nowIso(),
    metadata: input.metadata
  }) as AgentSocietyDecision;
}

export function createAgentInteractionEvent(
  kind: AgentInteractionEventKind,
  input: Omit<AgentInteractionEvent, "id" | "kind" | "timestamp"> & { readonly id?: string; readonly timestamp?: string } = {}
): AgentInteractionEvent {
  return cleanObject({
    id: input.id ?? createId("interaction_evt"),
    kind,
    timestamp: input.timestamp ?? nowIso(),
    control: input.control,
    message: input.message,
    task: input.task,
    commitment: input.commitment,
    contextLease: input.contextLease,
    negotiation: input.negotiation,
    society: input.society,
    deliberation: input.deliberation,
    decision: input.decision,
    metadata: input.metadata
  }) as AgentInteractionEvent;
}

export function agentEndpointToJson(endpoint: AgentEndpoint): JsonObject {
  return cloneJson(endpoint) as unknown as JsonObject;
}

export function agentMessageToJson(message: AgentMessage): JsonObject {
  return cloneJson(message) as unknown as JsonObject;
}

export function agentTaskToJson(task: AgentTask): JsonObject {
  return cloneJson(task) as unknown as JsonObject;
}

export function agentCommitmentToJson(commitment: AgentCommitment): JsonObject {
  return cloneJson(commitment) as unknown as JsonObject;
}

export function contextLeaseToJson(lease: ContextLease): JsonObject {
  return cloneJson(lease) as unknown as JsonObject;
}

export function agentNegotiationMoveToJson(move: AgentNegotiationMove): JsonObject {
  return cloneJson(move) as unknown as JsonObject;
}

export function agentSocietyToJson(society: AgentSociety): JsonObject {
  return cloneJson(society) as unknown as JsonObject;
}

export function agentDeliberationContributionToJson(contribution: AgentDeliberationContribution): JsonObject {
  return cloneJson(contribution) as unknown as JsonObject;
}

export function agentSocietyDecisionToJson(decision: AgentSocietyDecision): JsonObject {
  return cloneJson(decision) as unknown as JsonObject;
}

export function agentInteractionEventToJson(event: AgentInteractionEvent): JsonObject {
  return cloneJson(event) as unknown as JsonObject;
}

export function summarizeInteractionContent(content: string | JsonValue | readonly ContentPart[], maxChars = 240): string {
  const text = contentToText(content);
  return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
}

export function agentReference(input: AgentReference | AgentEndpoint): AgentReference {
  return cleanObject({
    id: input.id,
    kind: input.kind,
    agentId: input.agentId,
    name: input.name
  }) as AgentReference;
}

function agentSocietyPolicy(input: AgentSocietyPolicy): AgentSocietyPolicy {
  return cleanObject({
    decisionRule: input.decisionRule,
    quorum: input.quorum,
    quorumPercent: input.quorumPercent,
    requireDissentCapture: input.requireDissentCapture,
    maxDeliberationTurns: input.maxDeliberationTurns,
    reviewRequiredFor: input.reviewRequiredFor !== undefined ? [...input.reviewRequiredFor] : undefined,
    escalationEndpoint: input.escalationEndpoint !== undefined ? agentReference(input.escalationEndpoint) : undefined,
    metadata: input.metadata
  }) as AgentSocietyPolicy;
}

function agentSocietyDecisionVote(input: AgentSocietyDecisionVote): AgentSocietyDecisionVote {
  return cleanObject({
    voter: agentReference(input.voter),
    stance: input.stance,
    weight: input.weight,
    rationale: input.rationale,
    evidenceRefs: input.evidenceRefs !== undefined ? [...input.evidenceRefs] : undefined,
    metadata: input.metadata
  }) as AgentSocietyDecisionVote;
}

function sandboxSummary(
  sandbox: Pick<SandboxPolicy, "mode" | "network" | "root" | "commandAllowlist" | "trustedCommandLines" | "commandDenylist">
): Pick<SandboxPolicy, "mode" | "network" | "root" | "commandAllowlist" | "trustedCommandLines" | "commandDenylist"> {
  return cleanObject({
    mode: sandbox.mode,
    network: sandbox.network,
    root: sandbox.root,
    commandAllowlist: sandbox.commandAllowlist !== undefined ? [...sandbox.commandAllowlist] : undefined,
    trustedCommandLines: sandbox.trustedCommandLines !== undefined ? [...sandbox.trustedCommandLines] : undefined,
    commandDenylist: sandbox.commandDenylist !== undefined ? [...sandbox.commandDenylist] : undefined
  }) as Pick<SandboxPolicy, "mode" | "network" | "root" | "commandAllowlist" | "trustedCommandLines" | "commandDenylist">;
}

function contentToText(content: string | JsonValue | readonly ContentPart[]): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts = content as readonly unknown[];
    if (parts.every(isContentPart)) {
      return (parts as readonly ContentPart[]).map(contentPartToText).join(" ");
    }
  }
  return JSON.stringify(content);
}

function contentPartToText(part: ContentPart): string {
  if (part.type === "text") {
    return part.text;
  }
  if (part.type === "event") {
    return `[event:${part.name}]`;
  }
  return `[${part.type}:${part.mimeType ?? "binary"}]`;
}

function isContentPart(value: unknown): value is ContentPart {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && "type" in value);
}

function cleanObject<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
