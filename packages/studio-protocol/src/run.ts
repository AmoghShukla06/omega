import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { WORKFLOW_RUN_CLAIM_METADATA_KEY, workflowRunApprovalRequests, workflowRunBreakpointPause } from "@omega/core/leaf-utilities";
import type {
  AgentWorkflowRunInput, AgentWorkflowRunOutput, AgentWorkflowRunStatus, ContentPart,
  WorkflowBreakpointPause, WorkflowRunRecord
} from "@omega/core";
import { parseStudioBreakpoints, type StudioBreakpoints } from "./breakpoints.js";
import { StudioProtocolError } from "./errors.js";
import { STUDIO_DECISION_REASON_LIMIT } from "./interrupt.js";
import { publicRunMetadata } from "./public-value.js";
import { parseStudioCheckpoint } from "./checkpoint.js";
import { studioRunOutputTruncation, type StudioChatOutputTruncation } from "./chat.js";
import { studioRunStopReason, type StudioRunStopReason } from "./loops.js";
import { isJsonObject, isJsonValue, type JsonObject, type JsonValue } from "./json.js";

/**
 * Statuses only Studio knows. They live in Studio's own run index beside the core record (whose status
 * stays `succeeded`, `failed`, `refused` or `waiting`), not inside it: `running` while an owner executes the run,
 * `paused` at a breakpoint, `interrupted` when the attempt executing it stopped without a saved result (its
 * process or worker went away, or its record could not be saved: Continue finishes it from its last
 * checkpoint), `cancelled` when a run was stopped on request, `queued` while a run waits to start (a delayed
 * start, its thread is busy, or the server runs as many runs as it may).
 */
export type StudioLifecycleStatus = "running" | "paused" | "interrupted" | "cancelled" | "queued";
export const STUDIO_LIFECYCLE_STATUSES: readonly StudioLifecycleStatus[] = ["running", "paused", "interrupted", "cancelled", "queued"];
/** Every status a Studio run can report: core's four (`refused` is a stop a core refusal made, not an error) plus Studio's lifecycle statuses. */
export type StudioRunStatus = AgentWorkflowRunStatus | StudioLifecycleStatus;

export { parseStudioBreakpoints, type StudioBreakpoints };

/** The pause a run stopped at a breakpoint carries (core's `output.waiting`). */
export type StudioBreakpointPause = WorkflowBreakpointPause;

export interface StudioRunRequest extends Omit<AgentWorkflowRunInput, "signal" | "input" | "orgId"> {
  readonly input: JsonValue | ContentPart[];
  /** Pause the run before or after these nodes; Continue resumes it. */
  readonly breakpoints?: StudioBreakpoints;
}

/**
 * Continue an interrupted or paused run from its last durable checkpoint, under the same run id. Input,
 * identity and metadata are the run's own and cannot change here.
 */
export interface StudioContinueRequest {
  /** The last checkpoint the caller saw. Refused when the run has since moved past it. */
  readonly checkpointId?: string;
  /** Breakpoints for the continuation, replacing the run's own. Omit to keep them. */
  readonly breakpoints?: StudioBreakpoints;
  /**
   * Optional explicit answer to one pending interrupt(). It must name the interrupt id it answers and the head
   * checkpoint it saw (`checkpointId` is then required); refused with 409 when the head moved or the id is not pending.
   * Without it, Continue never answers an interrupt.
   */
  readonly answer?: { readonly interruptId: string; readonly value: JsonValue };
  /** On only when `true`: continue from a checkpoint written before graph fingerprints, unchecked. Absent or `false`: such a checkpoint is refused (409). */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

/** A native LangGraph `Send(node, input)` in a command's goto: run `node` next with `input` as its state. */
export interface StudioLangGraphSend {
  readonly node: string;
  readonly input: JsonValue;
}

/**
 * A LangGraph `Command` for a LangGraph bridge entry waiting at a dynamic `interrupt()`: `resume` answers it (with
 * several interrupts pending, a map of their interrupt ids to answers), `update` writes declared state channels (an
 * object, or `[key, value]` pairs, as native `(key, value)` tuples, so a reducer channel can take several values) and
 * `goto` adds nodes to run next (a node name or a `Send`, or a list of them), all in one native
 * `Command(resume=..., update=..., goto=...)`. Not for a compiled breakpoint (continue that instead). A native workflow thread takes it as one decision: `goto` adds
 * its targets to the step that resumes the waiting node, and a command whose waiting run changed after the front authorized
 * it is refused with a retryable 409 `invalid_run` (`details.retryable` is true): send the same command again. A native
 * workflow's run command takes `update` as an object or as `[key, value]` pairs too (pairs become the
 * object they name before the decision is made, in order; a key repeated on a channel without a reducer is refused with 400
 * `invalid_run`, as LangGraph refuses it, and one repeated on a reducer channel applies each value in order), and every field is a
 * value: null is refused for `resume`, `update` and `goto`. An empty update, as an object or a list, changes nothing, as in
 * LangGraph: beside a `resume` or a `goto` it is accepted as a no-op on every entry kind, and alone it is refused with 400
 * `invalid_run`.
 */
export interface StudioLangGraphCommand {
  readonly resume?: JsonValue;
  readonly update?: JsonObject | readonly (readonly [string, JsonValue])[];
  readonly goto?: string | StudioLangGraphSend | readonly (string | StudioLangGraphSend)[];
}

/**
 * A thread run that carries a LangGraph `Command` instead of an input (LangGraph's run create with `command`): it resumes the
 * thread's run waiting at an interrupt. A LangGraph bridge entry takes `resume`, `update` and `goto`; a native workflow takes
 * `resume`, with `update` and `goto` beside it, or `goto` alone (the run that carries on adds the goto targets to the step that resumes the waiting node). Nothing else goes with it.
 */
export interface StudioRunCommandRequest {
  readonly command: StudioLangGraphCommand;
  /** Left out, or null: the command, not an input, resumes the run. */
  readonly input?: null;
  /** On only when `true`: resume from a checkpoint written before graph fingerprints, unchecked. */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

export interface StudioResumeRequest extends Omit<AgentWorkflowRunInput, "signal" | "input" | "orgId"> {
  readonly checkpointId: string;
  /** The server resolves this current waiting node to its approval id. */
  readonly approval?: {
    readonly nodeId: string;
    readonly approved: boolean;
    /**
     * Why: required when `approved` is false (a reject without one is refused with 422 `invalid_decision`), optional on an
     * approve. Trimmed, it is kept on the receipt and passed to the workflow. At most `STUDIO_DECISION_REASON_LIMIT` characters.
     */
    readonly reason?: string;
  };
  readonly input?: JsonValue | ContentPart[];
  /** A LangGraph bridge run waiting at an `interrupt()`: resume it with this native Command. */
  readonly command?: StudioLangGraphCommand;
  /**
   * `true` resumes a checkpoint written before graph fingerprints, unchecked; the server logs a warning on each such
   * resume. Without it, such a resume is refused with 409. Default false.
   */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

export interface StudioRun {
  readonly id: string;
  readonly workflowId: string;
  readonly traceId: string;
  readonly status: StudioRunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string;
  /** When the run ended or paused; null while it has not (running or interrupted). */
  readonly endedAt: string | null;
  readonly output: AgentWorkflowRunOutput["output"];
  readonly supersteps: number;
  readonly steps: AgentWorkflowRunOutput["steps"];
  readonly checkpoints: AgentWorkflowRunOutput["checkpoints"];
  /** Pending approvals derived by core from the current waiting checkpoint, never graph config. */
  readonly approvals?: ReturnType<typeof workflowRunApprovalRequests>;
  readonly metadata?: JsonObject;
  /** The last durable checkpoint. Continue resumes an interrupted or paused run from it. */
  readonly lastCheckpointId?: string;
  /** Present while the run is paused at a breakpoint. */
  readonly pause?: StudioBreakpointPause;
  /** When Studio found the attempt that owned this run gone, or ended without a saved result (status `interrupted`). */
  readonly interruptedAt?: string;
  /** `legacy` for a run read, never written, from the legacy `.omega/studio-runs.json` store. */
  readonly origin?: "legacy";
  /** Why the run stopped: on runs of graphs with loop edges, and on any run that reached its step limit (loops.ts). */
  readonly stopReason?: StudioRunStopReason;
  /** The last agent step's answer was cut: by the provider's own cap (`output_limit`) or the run's byte limit (`byte_limit`, with sizes). Absent otherwise. */
  readonly outputTruncation?: StudioChatOutputTruncation;
}

/** One run as Studio lists it internally, newest first (`GET /studio/v1/runs` adds its thread and entry). */
export interface StudioRunSummary {
  readonly id: string;
  readonly workflowId: string;
  readonly status: StudioRunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastCheckpointId?: string;
  readonly origin?: "legacy";
}

export interface StudioRunList {
  readonly runs: readonly StudioRunSummary[];
}

/** In-memory projection while the runner executes; never saved as a durable core run. */
export interface StudioActiveRun extends Omit<StudioRun, "status" | "endedAt"> {
  readonly status: "running";
  readonly endedAt: null;
  /** Actual runner attempt id; a continuation retains the durable `id` separately. */
  readonly executionId: string;
  readonly eventOffset: number;
}

export type StudioRunSnapshot = StudioRun | StudioActiveRun;

/**
 * The public projection of a stored core record. A `waiting` record stopped at a breakpoint reports Studio's
 * `paused` with its pause; the record itself still says `waiting`.
 */
export function runFromRecord(record: WorkflowRunRecord): StudioRun {
  const metadata = publicRunMetadata(record.metadata, record.status, record.run);
  const pause = workflowRunBreakpointPause(record.run);
  const lastCheckpointId = record.run.checkpoints.at(-1)?.id;
  const stopReason = studioRunStopReason(record.run);
  const outputTruncation = studioRunOutputTruncation(record.run.steps);
  return {
    id: record.id,
    workflowId: record.workflowId,
    traceId: record.traceId,
    status: pause === undefined ? record.status : "paused",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    output: record.run.output,
    supersteps: record.run.supersteps,
    steps: record.run.steps,
    checkpoints: record.run.checkpoints.map((checkpoint) => parseStudioCheckpoint(checkpoint)),
    ...(record.status === "waiting" && workflowRunApprovalRequests(record).length > 0
      ? { approvals: workflowRunApprovalRequests(record) }
      : {}),
    ...(metadata === undefined ? {} : { metadata }),
    ...(lastCheckpointId === undefined ? {} : { lastCheckpointId }),
    ...(pause === undefined ? {} : { pause }),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(outputTruncation === undefined ? {} : { outputTruncation })
  };
}

/** Top-level request metadata keys holding control state of core or Studio. Nested user data may reuse the names. */
const RESERVED_INITIAL_RUN_METADATA = ["workflowApprovals", "workflowResumes", "studioBoundApprovals", WORKFLOW_RUN_CLAIM_METADATA_KEY] as const;
/** Resumes may still carry one legacy approval/resume decision; the claim is always server-owned. */
const RESERVED_RESUME_METADATA = [WORKFLOW_RUN_CLAIM_METADATA_KEY] as const;

function rejectReservedMetadata(candidate: Record<string, unknown>, reserved: readonly string[], label: string): void {
  const metadata = candidate.metadata as JsonObject | undefined;
  const key = metadata === undefined ? undefined : reserved.find((name) => Object.hasOwn(metadata, name));
  if (key === undefined) return;
  const reason = key === WORKFLOW_RUN_CLAIM_METADATA_KEY
    ? "is the server's internal resume claim and cannot be supplied by a client"
    : key === "studioBoundApprovals" ? "holds the decisions Studio keeps for a run and cannot be supplied by a client" : "is a workflow control decision; resume a waiting run instead";
  throw new StudioProtocolError("invalid_run", `${label} metadata.${key} is reserved: it ${reason}`, 400, { field: `metadata.${key}`, reserved: true });
}

export function parseStudioRunRequest(value: unknown): StudioRunRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  const candidate = parseObject(value, "run request");
  if (!("input" in candidate) || !isRunInput(candidate.input)) {
    throw new StudioProtocolError("invalid_run", "run request input must be JSON-safe or a valid ContentPart[]");
  }
  validateIdentity(candidate);
  rejectReservedMetadata(candidate, RESERVED_INITIAL_RUN_METADATA, "Run request");
  if (candidate.breakpoints !== undefined) parseStudioBreakpoints(candidate.breakpoints);
  return value as unknown as StudioRunRequest;
}

export function parseStudioContinueRequest(value: unknown): StudioContinueRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  const candidate = parseObject(value, "continue request");
  const unknown = Object.keys(candidate).find((key) => key !== "checkpointId" && key !== "breakpoints" && key !== "answer" && key !== "allowUnfingerprintedCheckpoint");
  if (unknown !== undefined) {
    const message = `continue request cannot set ${unknown}: a continuation keeps the run's own input and metadata`;
    throw new StudioProtocolError("invalid_run", message, 400, { field: unknown });
  }
  if (candidate.checkpointId !== undefined && (typeof candidate.checkpointId !== "string" || candidate.checkpointId.trim() === "")) {
    throw new StudioProtocolError("invalid_run", "continue request checkpointId must be a non-empty string");
  }
  if (candidate.breakpoints !== undefined) parseStudioBreakpoints(candidate.breakpoints);
  if (Object.hasOwn(candidate, "allowUnfingerprintedCheckpoint") && typeof candidate.allowUnfingerprintedCheckpoint !== "boolean") {
    throw new StudioProtocolError("invalid_run", "continue request allowUnfingerprintedCheckpoint must be true or false", 400, { field: "allowUnfingerprintedCheckpoint" });
  }
  if (candidate.answer !== undefined) {
    const answer = candidate.answer;
    if (!isJsonObject(answer) || Object.keys(answer).some((key) => key !== "interruptId" && key !== "value")
        || typeof answer.interruptId !== "string" || answer.interruptId.trim() === ""
        || !Object.hasOwn(answer, "value") || answer.value === null || !isJsonValue(answer.value)) {
      throw new StudioProtocolError("invalid_run", "continue request answer must be { interruptId, value } with a non-null JSON value", 400, { field: "answer" });
    }
    if (typeof candidate.checkpointId !== "string") {
      throw new StudioProtocolError("invalid_run", "continue request answer needs the checkpointId of the head it answers", 400, { field: "checkpointId" });
    }
  }
  return value as unknown as StudioContinueRequest;
}

export function parseStudioResumeRequest(value: unknown): StudioResumeRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  const candidate = parseObject(value, "resume request");
  const unknown = Object.keys(candidate).find((key) => !["checkpointId", "approval", "input", "sessionId", "userId", "workspaceId", "metadata", "traceParent", "command", "allowUnfingerprintedCheckpoint"].includes(key));
  if (unknown !== undefined) {
    const message = `resume request cannot set ${unknown}: unknown top-level field`;
    throw new StudioProtocolError("invalid_run", message, 400, { field: unknown });
  }
  if (typeof candidate.checkpointId !== "string" || candidate.checkpointId.trim() === "") {
    throw new StudioProtocolError("invalid_run", "resume request checkpointId must be a non-empty string");
  }
  if (candidate.input !== undefined && !isRunInput(candidate.input)) {
    throw new StudioProtocolError("invalid_run", "resume request input must be JSON-safe or a valid ContentPart[]");
  }
  if (candidate.approval !== undefined && (!isJsonObject(candidate.approval) || typeof candidate.approval.nodeId !== "string" || candidate.approval.nodeId.trim() === "" || typeof candidate.approval.approved !== "boolean" || Object.keys(candidate.approval).some((key) => !["nodeId", "approved", "reason"].includes(key)))) {
    throw new StudioProtocolError("invalid_run", "resume approval must contain nodeId and approved");
  }
  if (candidate.approval !== undefined && candidate.approval.reason !== undefined
    && (typeof candidate.approval.reason !== "string" || candidate.approval.reason.length > STUDIO_DECISION_REASON_LIMIT)) {
    throw new StudioProtocolError("invalid_run", `resume approval reason must be a string of at most ${STUDIO_DECISION_REASON_LIMIT} characters`, 400,
      { field: "approval.reason" });
  }
  if (candidate.command !== undefined) parseStudioLangGraphCommand(candidate.command, candidate.approval !== undefined);
  if (Object.hasOwn(candidate, "allowUnfingerprintedCheckpoint") && typeof candidate.allowUnfingerprintedCheckpoint !== "boolean") {
    throw new StudioProtocolError("invalid_run", "resume request allowUnfingerprintedCheckpoint must be true or false", 400, { field: "allowUnfingerprintedCheckpoint" });
  }
  validateIdentity(candidate);
  rejectReservedMetadata(candidate, RESERVED_RESUME_METADATA, "Resume request");
  return value as unknown as StudioResumeRequest;
}

/**
 * A run request's `command`, when it has one as its own field: checked, with nothing beside it but an input that is null.
 * Undefined when the request has no command (it is an ordinary run request).
 */
export function parseStudioRunCommandRequest(value: unknown): StudioRunCommandRequest | undefined {
  if (!isJsonObject(value) || !Object.hasOwn(value, "command")) return undefined;
  // First, so the refusal answers before any shape or thread-state check can differ between requests.
  refuseProviderFileId(value);
  refuseMcpServers(value.command);
  const other = Object.keys(value).find((key) => key !== "command" && key !== "allowUnfingerprintedCheckpoint" && (key !== "input" || value.input !== null));
  if (other !== undefined) {
    throw new StudioProtocolError("invalid_run", `A run command resumes the thread's waiting run, so a run request with one cannot set ${other}`, 400, { field: other });
  }
  const allow = Object.hasOwn(value, "allowUnfingerprintedCheckpoint") ? value.allowUnfingerprintedCheckpoint : undefined;
  if (Object.hasOwn(value, "allowUnfingerprintedCheckpoint") && typeof allow !== "boolean") {
    throw new StudioProtocolError("invalid_run", "run command allowUnfingerprintedCheckpoint must be true or false", 400, { field: "allowUnfingerprintedCheckpoint" });
  }
  parseStudioLangGraphCommand(value.command, false, "run");
  return { command: value.command as unknown as StudioLangGraphCommand, ...(allow === undefined ? {} : { allowUnfingerprintedCheckpoint: allow as boolean }) };
}

/** Shape only: whether the run waits at a LangGraph interrupt the command fits is the server's check. */
function parseStudioLangGraphCommand(value: unknown, withApproval: boolean, label = "resume"): void {
  const refuse = (message: string): never => { throw new StudioProtocolError("invalid_run", `${label} command ${message}`, 400, { field: "command" }); };
  if (withApproval) refuse("cannot be combined with an approval");
  if (!isJsonObject(value)) refuse("must be an object");
  const command = value as JsonObject;
  const keys = Object.keys(command);
  const unknown = keys.find((key) => key !== "resume" && key !== "update" && key !== "goto");
  if (unknown !== undefined) refuse(`cannot set ${unknown}: only resume, update and goto`);
  if (keys.length === 0) refuse("needs resume, update or goto");
  if (Object.hasOwn(command, "resume") && (command.resume === null || !isJsonValue(command.resume))) refuse("resume must be a non-null JSON value");
  if (Object.hasOwn(command, "update") && !isJsonObject(command.update) && !isUpdatePairs(command.update)) {
    refuse("update must be an object of state channels or a list of [channel, value] pairs");
  }
  // LangGraph writes an update only when it is non-empty (langgraph/types.py Command._update_as_tuples, pregel/_io.py map_command),
  // so an empty update, as an object or a pair list, changes nothing: beside a resume or a goto it is a no-op. Alone it is no
  // command at all (the bridge's rule), so it is refused here (400, the run keeps waiting).
  const update = command.update;
  const emptyUpdate = Object.hasOwn(command, "update") && (Array.isArray(update) ? update.length === 0 : isJsonObject(update) && Object.keys(update).length === 0);
  if (emptyUpdate && !Object.hasOwn(command, "resume")
    && (!Object.hasOwn(command, "goto") || (Array.isArray(command.goto) && command.goto.length === 0))) {
    refuse("update must not be empty without a resume or a goto");
  }
  if (Object.hasOwn(command, "goto")) {
    const goto = command.goto;
    const targets = Array.isArray(goto) ? (goto.length > 0 ? goto : undefined) : [goto];
    const names = targets?.map((target) => typeof target === "string" ? target : isSend(target) ? target.node : undefined);
    if (names === undefined || !names.every((node) => typeof node === "string" && node.trim() !== "")) {
      return refuse("goto must be a node name, a Send {node, input}, or a non-empty list of them");
    }
    // The bounds the agent's process takes for node names, as breakpoints have them (bootstrap.py valid_interrupt_nodes).
    if (names.length > STUDIO_COMMAND_GOTO_NAMES_MAX || names.some((node) => node!.length > STUDIO_COMMAND_GOTO_NAME_MAX)) {
      refuse(`goto can name at most ${STUDIO_COMMAND_GOTO_NAMES_MAX} nodes of up to ${STUDIO_COMMAND_GOTO_NAME_MAX} characters each`);
    }
  }
}

/** A native Send: exactly a node name and an input (any JSON value, null included). */
function isSend(value: JsonValue | undefined): value is JsonObject & { node: string } {
  return isJsonObject(value) && typeof value.node === "string" && Object.hasOwn(value, "input")
    && Object.keys(value).length === 2 && isJsonValue(value.input);
}

/** Native `(key, value)` update tuples as JSON: a list of two-item lists whose first item is a non-empty string. */
function isUpdatePairs(value: JsonValue | undefined): boolean {
  return Array.isArray(value) && value.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && pair[0] !== "");
}

/** The most nodes a resumeRun command's goto names, and the longest name. */
const STUDIO_COMMAND_GOTO_NAMES_MAX = 256;
const STUDIO_COMMAND_GOTO_NAME_MAX = 120;

function isRunInput(value: unknown): value is JsonValue | ContentPart[] {
  if (!isJsonValue(value)) return false;
  if (!Array.isArray(value)) return true;
  // Ordinary JSON arrays remain valid workflow inputs. Arrays containing a `type` field
  // are interpreted as multimodal content and must satisfy the ContentPart contract.
  if (!value.some(isContentPartCandidate)) return true;
  return value.every(isContentPart);
}

function isContentPartCandidate(value: unknown): boolean {
  return isJsonObject(value) && isModality(value.type);
}

function isContentPart(value: unknown): value is ContentPart {
  if (!isJsonObject(value) || !isModality(value.type)) return false;
  if (value.mimeType !== undefined && typeof value.mimeType !== "string") return false;
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) return false;
  if (value.type === "text") {
    return typeof value.text === "string" && onlyKeys(value, ["type", "text", "mimeType", "metadata"]);
  }
  if (value.type === "event") {
    return typeof value.name === "string" && isJsonObject(value.payload) && onlyKeys(value, ["type", "name", "payload", "mimeType", "metadata"]);
  }
  const hasData = typeof value.data === "string";
  const hasUrl = typeof value.url === "string";
  return (hasData || hasUrl) &&
    (value.data === undefined || hasData) &&
    (value.url === undefined || hasUrl) &&
    (value.imageDetail === undefined || ["auto", "low", "high", "original"].includes(String(value.imageDetail))) &&
    (value.filename === undefined || typeof value.filename === "string") &&
    onlyKeys(value, ["type", "data", "url", "mimeType", "imageDetail", "filename", "metadata"]);
}

function isModality(value: unknown): boolean {
  return value === "text" || value === "image" || value === "audio" || value === "video" || value === "file" || value === "event";
}

function onlyKeys(value: JsonObject, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function parseObject(value: unknown, label: string): Record<string, unknown> {
  if (!isJsonObject(value)) {
    throw new StudioProtocolError("invalid_run", `${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function validateIdentity(candidate: Record<string, unknown>): void {
  for (const key of ["sessionId", "userId", "workspaceId"] as const) {
    if (candidate[key] !== undefined && typeof candidate[key] !== "string") {
      throw new StudioProtocolError("invalid_run", `${key} must be a string`);
    }
  }
  if (candidate.metadata !== undefined && !isJsonObject(candidate.metadata)) {
    throw new StudioProtocolError("invalid_run", "metadata must be a JSON object");
  }
}
