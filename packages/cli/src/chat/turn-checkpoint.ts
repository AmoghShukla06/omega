import {
  screenToolResultSecrets,
  type DurableRunStore,
  type MemoryRecord,
  type MemoryStore,
  type TraceEvent,
  type Message,
  type ToolResult,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import { assertHeldSecretAdmission, knownSecretValues, stringifyRedacted } from "../connect/known-secret-values.js";
import { toToolResultRecord } from "./stream-records.js";
import type { ChatToolCallRecord, ChatToolResultRecord } from "./types.js";
import { withAnswerCaveat } from "./answer-caveat.js";
import { isQuestionOnlyUserInput } from "./question-only.js";
import { saveFailureReason } from "./save-failure.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import {
  CHAT_FAILED_TURN_METADATA_KEY,
  CHAT_FAILED_TURN_PROTOCOL,
  CHAT_FAILED_TURN_VERSION,
  failedTurnText,
  persistTranscript
} from "./session-controls.js";

export { isQuestionOnlyUserInput } from "./question-only.js";

export const CHECKPOINT_SOURCE_METADATA_KEY = "checkpointSource";
export const CHECKPOINT_SOURCE_METADATA_VALUE = "omega-chat/turn-checkpoint";

export interface InterruptedTurnCheckpointInput {
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly userContent: string;
  readonly assistantContent: string; readonly userId?: string;
  /** The user row is already present when replacing an assistant response. */
  readonly reuseExistingUser?: boolean;
}

export interface ChatFailedTurnOutput {
  readonly id: string;
  readonly name: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly stdoutFile?: string;
  readonly stderrFile?: string;
}

export interface ChatFailedTurnRecord {
  readonly protocol: typeof CHAT_FAILED_TURN_PROTOCOL;
  readonly version: typeof CHAT_FAILED_TURN_VERSION;
  readonly partialText: string;
  readonly error: string;
  readonly cause?: string;
  /** The failure card the full-screen chat showed, so a resumed chat shows the same one. */
  readonly card?: string;
  /** What an independent check objected to, when the turn failed before a later check accepted the work. */
  readonly objection?: string;
  readonly toolCalls: readonly ChatToolCallRecord[];
  readonly toolResults: readonly ChatToolResultRecord[];
  readonly outputs: readonly ChatFailedTurnOutput[];
}

export interface FailedTurnCheckpointInput {
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly userContent: string;
  readonly assistantContent?: string;
  readonly error: unknown;
  readonly cause?: string;
  /** The turn's trace, read for an independent check's objection that is still open. */
  readonly traceEvents?: readonly TraceEvent[];
  readonly toolCalls?: readonly ChatToolCallRecord[];
  readonly toolResults?: readonly ToolResult[];
  readonly userId?: string;
  /** The user row is already present when replacing an assistant response. */
  readonly reuseExistingUser?: boolean;
}

export interface CompletedTurnCheckpointInput {
  readonly history: Message[];
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly memory: MemoryStore;
  readonly agentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly transcriptUserContent: string;
  readonly userInputForMemory: string;
  readonly assistantContent: string;
  /** The line shown under the answer when an independent check did not confirm it. */
  readonly caveat?: string | undefined;
  /** The user row is already present when replacing an assistant response. */
  readonly reuseExistingUser?: boolean;
  readonly correction?: unknown;
  /**
   * the chat's `--user`. With it the owner-less workspace project note is skipped: other users of the
   * project would recall it, and an erase by owner would leave it behind.
   */
  readonly userId?: string;
  /**
   * when true, a question-only turn (see `isQuestionOnlyUserInput`) stays in the session transcript and is
   * not written as a workspace project note. In a shared project such copies outrank the facts that answer them.
   */
  readonly skipQuestionOnlyWorkspaceMemory?: boolean;
}

export interface CompletedTurnCheckpointResult {
  readonly memoryRecorded: boolean;
  readonly memorySkipped: boolean;
  /**
   * The project note the checkpoint stored, when it stored one. Its write goes through the store's write gate, which
   * masks personal data, so the chat's masked-write line reads it (`withMaskedMemoryWrites`). This is still this
   * turn's own write when cleanup retires it: the notice reports what was written and masked, not what remains.
   */
  readonly record?: MemoryRecord;
  /** Human-readable warning surfaced on the turn when project memory could not be saved. */
  readonly memoryWarning?: string;
  /** Human-readable warning surfaced on the turn when the session transcript copy could not be saved (absent when it was). */
  readonly sessionWarning?: string;
}

function hasReusableUserRow(history: readonly Message[], content: string): boolean {
  const last = history.at(-1);
  return last?.role === "user" && last.content === content;
}

interface TurnUserRow {
  readonly reuseExistingUser?: boolean;
  readonly userId?: string | undefined;
}

/** `/retry --replace` leaves the prompt as the last row when it takes the old answer away: that row is used again. */
function appendUserRow(history: Message[], content: string, turn: TurnUserRow): void {
  if (turn.reuseExistingUser === true && hasReusableUserRow(history, content)) return;
  history.push(withChatTurnAuthor({ role: "user", content }, ownField(turn, "userId")));
}

/** The transcript to save when a turn starts: `history` with the turn's prompt as its last row, once. */
export function transcriptWithUserRow(history: readonly Message[], content: string, turn: TurnUserRow): readonly Message[] {
  const rows = [...history];
  appendUserRow(rows, content, turn);
  return rows;
}

export async function checkpointInterruptedTurn(input: InterruptedTurnCheckpointInput): Promise<void> {
  appendUserRow(input.history, input.userContent, input);
  // Stopped before any text: no answer row, as in the full-screen chat.
  if (input.assistantContent.trim().length > 0) input.history.push({ role: "assistant", content: input.assistantContent });
  await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
}

export async function checkpointFailedTurn(input: FailedTurnCheckpointInput): Promise<void> {
  const failedTurn = await createFailedTurnRecord(input);
  appendUserRow(input.history, input.userContent, input);
  input.history.push(failedTurnMessage(failedTurn));
  await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
}

/** Build the bounded durable evidence for a failed turn without adding it to a transcript. */
export async function createFailedTurnRecord(
  input: Pick<FailedTurnCheckpointInput, "assistantContent" | "error" | "cause" | "toolCalls" | "toolResults" | "traceEvents">,
): Promise<ChatFailedTurnRecord> {
  const failedTurn = await failedTurnRecord(input);
  return trimFailedTurnRecord(failedTurn);
}

/**
 * Turn a failure record into the assistant message persisted in a chat transcript. The error text stays in the record:
 * the message goes back to a model on every later turn, possibly another provider's.
 */
export function failedTurnMessage(
  failedTurn: ChatFailedTurnRecord,
  options: { readonly includePartialText?: boolean } = {},
): Message {
  return {
    role: "assistant",
    content: failedTurnText(failedTurn, options.includePartialText !== false),
    metadata: { [CHAT_FAILED_TURN_METADATA_KEY]: failedTurn as unknown as JsonValue },
  };
}

const FAILED_TURN_TEXT_MAX_CHARS = 4_000;
const FAILED_TURN_ERROR_MAX_CHARS = 1_000;
const FAILED_TURN_OUTPUT_MAX_CHARS = 4_000;
const FAILED_TURN_MAX_TOOL_ROWS = 32;
const FAILED_TURN_CALL_ID_MAX_CHARS = 256;
const FAILED_TURN_CALL_KEY_MAX_CHARS = 128;
const FAILED_TURN_CALL_MAX_KEYS = 64;
const FAILED_TURN_CALL_ARGUMENT_MAX_JSON_CHARS = 8_000;
const FAILED_TURN_RECORD_MAX_JSON_CHARS = 120_000;

/** The last check's objection, when no later check accepted the work. A check that could not run objected to nothing. */
function openObjection(events: readonly TraceEvent[]): string | undefined {
  const last = events.filter((event) => event.kind === "model.adversarial_verify.refuted" || event.kind === "model.adversarial_verify.accepted").at(-1);
  if (last?.kind !== "model.adversarial_verify.refuted" || ownField(last.data, "unavailableCapability") !== undefined) return undefined;
  const refutation = ownField(last.data, "refutation");
  return typeof refutation === "string" && refutation.trim().length > 0 ? refutation : undefined;
}

async function failedTurnRecord(input: Pick<FailedTurnCheckpointInput, "assistantContent" | "error" | "cause" | "toolCalls" | "toolResults" | "traceEvents">): Promise<ChatFailedTurnRecord> {
  const secrets = await knownSecretValues().catch(() => [] as string[]);
  const safe = (value: string, max: number): string => {
    const screened = sanitizeExternalTerminalText(String(screenToolResultSecrets(value).value));
    const serialized = stringifyRedacted(screened, secrets);
    const redacted = (() => {
      try {
        const parsed: unknown = JSON.parse(serialized);
        return typeof parsed === "string" ? parsed : screened;
      } catch {
        return screened;
      }
    })();
    return redacted.length <= max ? redacted : `${redacted.slice(0, Math.max(0, max - 1))}…`;
  };
  const objection = openObjection(ownField(input, "traceEvents") ?? []);
  const rawError = input.error instanceof Error ? input.error.message : String(input.error);
  const rawResults = (input.toolResults ?? []).slice(-FAILED_TURN_MAX_TOOL_ROWS);
  const toolResults = rawResults.map(toToolResultRecord).map((result) => ({
    ...result,
    id: safe(result.id, FAILED_TURN_CALL_ID_MAX_CHARS),
    name: safe(result.name, FAILED_TURN_CALL_ID_MAX_CHARS),
    summary: safe(result.summary, FAILED_TURN_ERROR_MAX_CHARS),
    ...(result.error !== undefined ? { error: safe(result.error, FAILED_TURN_ERROR_MAX_CHARS) } : {}),
    ...(result.refusal !== undefined ? {
      refusal: {
        code: safe(result.refusal.code, FAILED_TURN_ERROR_MAX_CHARS),
        cause: safe(result.refusal.cause, FAILED_TURN_ERROR_MAX_CHARS),
        next: safe(result.refusal.next, FAILED_TURN_ERROR_MAX_CHARS),
      }
    } : {})
  }));
  const outputs = rawResults.flatMap((result): ChatFailedTurnOutput[] => {
    if (result.content === null || typeof result.content !== "object" || Array.isArray(result.content)) return [];
    const content = result.content as Record<string, unknown>;
    const isShell = result.name === "shell" || result.name === "terminal_exec";
    if (!isShell) return [];
    const stdout = typeof content.stdout === "string" ? safe(content.stdout, FAILED_TURN_OUTPUT_MAX_CHARS) : undefined;
    const stderr = typeof content.stderr === "string" ? safe(content.stderr, FAILED_TURN_OUTPUT_MAX_CHARS) : undefined;
    const evidence = content.evidence !== null && typeof content.evidence === "object" && !Array.isArray(content.evidence)
      ? content.evidence as Record<string, unknown> : undefined;
    const stdoutFile = typeof evidence?.stdoutFile === "string" ? safe(evidence.stdoutFile, 512) : undefined;
    const stderrFile = typeof evidence?.stderrFile === "string" ? safe(evidence.stderrFile, 512) : undefined;
    return [{
      id: safe(result.id, FAILED_TURN_CALL_ID_MAX_CHARS),
      name: safe(result.name, FAILED_TURN_CALL_ID_MAX_CHARS),
      ...(stdout !== undefined ? { stdout } : {}),
      ...(stderr !== undefined ? { stderr } : {}),
      ...(typeof content.exitCode === "number" ? { exitCode: content.exitCode } : {}),
      ...(typeof content.timedOut === "boolean" ? { timedOut: content.timedOut } : {}),
      ...(stdoutFile !== undefined ? { stdoutFile } : {}),
      ...(stderrFile !== undefined ? { stderrFile } : {})
    }];
  });
  return {
    protocol: CHAT_FAILED_TURN_PROTOCOL,
    version: CHAT_FAILED_TURN_VERSION,
    partialText: safe(input.assistantContent ?? "", FAILED_TURN_TEXT_MAX_CHARS),
    error: safe(rawError, FAILED_TURN_ERROR_MAX_CHARS),
    ...(input.cause !== undefined ? { cause: safe(input.cause, FAILED_TURN_ERROR_MAX_CHARS) } : {}),
    ...(objection !== undefined ? { objection: safe(objection, FAILED_TURN_ERROR_MAX_CHARS) } : {}),
    toolCalls: (input.toolCalls ?? []).slice(-FAILED_TURN_MAX_TOOL_ROWS).map((call) => {
      const callArguments = ownField(call, "arguments");
      let argumentsValue: JsonObject | undefined;
      if (callArguments !== undefined) {
        try {
          const screened = screenToolResultSecrets(callArguments).value;
          if (JSON.stringify(screened).length <= FAILED_TURN_CALL_ARGUMENT_MAX_JSON_CHARS) {
            argumentsValue = screened as JsonObject;
          }
        } catch {
          // A malformed provider object must not make failure persistence fail.
        }
      }
      return {
        id: safe(call.id, FAILED_TURN_CALL_ID_MAX_CHARS),
        name: safe(call.name, FAILED_TURN_CALL_ID_MAX_CHARS),
        argumentKeys: call.argumentKeys.slice(0, FAILED_TURN_CALL_MAX_KEYS).map((key) => safe(key, FAILED_TURN_CALL_KEY_MAX_CHARS)),
        ...(call.argumentDigest !== undefined ? { argumentDigest: safe(call.argumentDigest, FAILED_TURN_ERROR_MAX_CHARS) } : {}),
        ...(argumentsValue !== undefined ? { arguments: argumentsValue } : {})
      };
    }),
    toolResults,
    outputs,
  };
}

function trimFailedTurnRecord(record: ChatFailedTurnRecord): ChatFailedTurnRecord {
  let outputs = [...record.outputs];
  let toolResults = [...record.toolResults];
  let toolCalls = [...record.toolCalls];
  const size = (candidate: ChatFailedTurnRecord): number => {
    try {
      return JSON.stringify(candidate).length;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  while (size({ ...record, outputs, toolResults, toolCalls }) > FAILED_TURN_RECORD_MAX_JSON_CHARS) {
    // Keep the newest evidence: old shell receipts are the least useful when a turn is unusually noisy.
    if (outputs.length > 0) outputs = outputs.slice(1);
    else if (toolResults.length > 0) toolResults = toolResults.slice(1);
    else if (toolCalls.length > 0) toolCalls = toolCalls.slice(1);
    else break;
  }
  let candidate = { ...record, outputs, toolResults, toolCalls };
  if (size(candidate) <= FAILED_TURN_RECORD_MAX_JSON_CHARS) return candidate;
  // A direct caller may provide many bounded rows whose argument objects still fill the budget.
  // Keep the call identity/digest, but never let arguments defeat the durable record cap.
  candidate = {
    ...candidate,
    toolCalls: candidate.toolCalls.map((call) => Object.fromEntries(Object.entries(call).filter(([key]) => key !== "arguments")) as typeof call)
  };
  return candidate;
}

export async function checkpointCompletedTurn(input: CompletedTurnCheckpointInput): Promise<CompletedTurnCheckpointResult> {
  appendUserRow(input.history, input.transcriptUserContent, input);
  input.history.push(withAnswerCaveat({ role: "assistant", content: input.assistantContent }, ownField(input, "caveat")));
  const transcript = await persistTranscript(input.sessionStore, input.sessionRecordId, input.history);
  const sessionFields = !transcript.saved && transcript.warning !== undefined ? { sessionWarning: transcript.warning } : {};

  if (
    input.correction !== undefined
    || input.userId !== undefined
    || (input.skipQuestionOnlyWorkspaceMemory === true && isQuestionOnlyUserInput(input.userInputForMemory))
  ) {
    return { memoryRecorded: false, memorySkipped: true, ...sessionFields };
  }

  try {
    const entry: Parameters<MemoryStore["put"]>[0] = {
      // Project memory is intentionally session-independent: later sessions in the same workspace
      // should recall the fact, while other workspaces remain isolated by workspaceId matching.
      scope: "workspace",
      agentId: input.agentId,
      workspaceId: input.projectId,
      // Keep the existing text/known-value pass, then sweep JSON-spelled private-key bodies from the
      // original input. Decode only the serializer's outer string so ordinary prose/JSON stays unchanged.
      content: JSON.parse(stringifyRedacted(input.userInputForMemory, await knownSecretValues())) as string,
      tags: ["conversation", "project"],
      importance: 0.4,
      metadata: {
        runId: input.runId,
        sessionId: input.sessionId,
        projectId: input.projectId,
        [CHECKPOINT_SOURCE_METADATA_KEY]: CHECKPOINT_SOURCE_METADATA_VALUE
      }
    };
    assertHeldSecretAdmission();
    let record: MemoryRecord | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        record = await input.memory.put(entry);
        break;
      } catch (err) {
        lastError = err;
        const code = err && typeof err === "object" ? Object.getOwnPropertyDescriptor(err, "code")?.value : undefined;
        if (code !== "MEMORY_LOCK_TIMEOUT" || attempt >= 3) throw err;
        const backoffMs = Math.floor((100 * (attempt + 1)) * (0.5 + Math.random()));
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
    if (record === undefined) throw lastError ?? new Error("project memory write failed");
    await deleteOlderCheckpointCopies(input.memory, record).catch(() => undefined);
    return { memoryRecorded: true, memorySkipped: false, record, ...sessionFields };
  } catch (error) {
    const code = error && typeof error === "object" ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
    const memoryWarning = code === "MEMORY_LOCK_TIMEOUT"
      ? "not saved to project memory: the project is busy"
      : `not saved to project memory: ${saveFailureReason(error)}`;
    return { memoryRecorded: false, memorySkipped: false, memoryWarning, ...sessionFields };
  }
}

const CHECKPOINT_METADATA_KEYS = ["runId", "sessionId", "projectId", CHECKPOINT_SOURCE_METADATA_KEY];
const CHECKPOINT_ABSENT_IDENTITIES = ["sessionId", "ownerId", "orgId"] as const;
// Cleanup reads MemoryRecord fields only when owned (check:no-proto-reads).
// The metadata marker and tag entries have their own guards below.
const own = <K extends keyof MemoryRecord>(record: MemoryRecord, key: K): MemoryRecord[K] | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

function readFreshCheckpoint(record: MemoryRecord) {
  const metadata = own(record, "metadata");
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const marker = Object.hasOwn(metadata, CHECKPOINT_SOURCE_METADATA_KEY)
    ? metadata[CHECKPOINT_SOURCE_METADATA_KEY] : undefined;
  const tags = own(record, "tags");
  const id = own(record, "id");
  const timestamp = own(record, "createdAt");
  if (
    marker !== CHECKPOINT_SOURCE_METADATA_VALUE || own(record, "scope") !== "workspace" ||
    // Missing own tenant ids are ineligible, even when both records lack the same field.
    typeof own(record, "agentId") !== "string" || typeof own(record, "workspaceId") !== "string" ||
    typeof own(record, "content") !== "string" || typeof id !== "string" || typeof timestamp !== "string" ||
    own(record, "kind") !== undefined || own(record, "importance") !== 0.4 ||
    !Array.isArray(tags) || tags.length !== 2 ||
    (Object.hasOwn(tags, 0) ? tags[0] : undefined) !== "conversation" ||
    (Object.hasOwn(tags, 1) ? tags[1] : undefined) !== "project" ||
    CHECKPOINT_ABSENT_IDENTITIES.some((key) => Object.hasOwn(record, key))
  ) return undefined;
  const metadataKeys = Object.keys(metadata);
  // The store's put gate may add memoryGuard for masking/findings. No other extra key is a fresh
  // checkpoint field: an unexpected store stamp must not authorize cleanup of curated history.
  if (!CHECKPOINT_METADATA_KEYS.every((key) => Object.hasOwn(metadata, key)) ||
    !metadataKeys.every((key) => CHECKPOINT_METADATA_KEYS.includes(key) || key === "memoryGuard")) return undefined;
  const createdAt = Date.parse(timestamp);
  return Number.isFinite(createdAt) ? { id, createdAt, metadataKeys } : undefined;
}

async function deleteOlderCheckpointCopies(memory: MemoryStore, record: MemoryRecord): Promise<void> {
  try {
    const reference = readFreshCheckpoint(record);
    if (reference === undefined) return;
    const listed = await memory.list("workspace", { identity: record }); // as the writer of this checkpoint
    // Include our own write, even if list omitted it, but prefer its listed state if it was rewritten.
    const candidates = listed.some((candidate) => own(candidate, "id") === reference.id) ? listed : [...listed, record];
    const eligible: { id: string; createdAt: number }[] = [];
    for (const candidate of candidates) {
      // Both sides must have the fresh stored shape, including own string agent/workspace ids.
      const entry = readFreshCheckpoint(candidate);
      if (
        entry === undefined ||
        own(candidate, "agentId") !== own(record, "agentId") ||
        own(candidate, "workspaceId") !== own(record, "workspaceId") ||
        own(candidate, "content") !== own(record, "content") ||
        entry.metadataKeys.length !== reference.metadataKeys.length ||
        !reference.metadataKeys.every((key) => entry.metadataKeys.includes(key))
      ) continue;
      eligible.push(entry);
    }
    // "Newest" is the maximum (createdAt, id), not publication order. Under clock rollback a later
    // put can lose. Every writer elects the same maximum and may retire its own lower-order write.
    const maximum = eligible.reduce<(typeof eligible)[number] | undefined>((max, entry) =>
      max === undefined || entry.createdAt > max.createdAt ||
        (entry.createdAt === max.createdAt && entry.id > max.id) ? entry : max, undefined);
    if (maximum === undefined) return;
    for (const candidate of eligible) {
      if (candidate.createdAt === maximum.createdAt && candidate.id === maximum.id) continue;
      try {
        await memory.delete(candidate.id, { identity: record });
      } catch {
        // Cleanup is best-effort for each copy; a failed delete must not stop the remaining attempts.
      }
    }
  } catch {
    // Cleanup never changes the successful put's result or its stored, masked record, even if retired.
  }
}

// ---- (creation-time turn author): appended so no line above moves ----
import { ownField } from "../own-fields.js";
import { withChatTurnAuthor } from "./session-controls.js";
