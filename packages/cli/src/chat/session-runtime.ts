import path from "node:path";
import {
  assertLiveOmegaExecutionCompositionAttestation,
  InMemoryDurableRunStore,
  omegaExecutionCompositionAttestationToJson,
  parseOmegaExecutionCompositionAttestationJson,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  type JsonObject,
  type JsonValue,
  type Message,
  type OmegaExecutionCompositionAttestation
} from "@omega/core";
import { chatWelcome } from "./welcome-surface.js";
import { resolveChatColor } from "./theme.js";
import {
  openChatSessionStore,
  persistTranscriptToRecord,
  renderResumeMarker,
  resolveSessionRecord,
  restoreSessionTitle,
  restoreTranscriptWithInterruptedTurn,
  restoreInFlightTurn,
  restoreChatUsageAccounting,
  detectChatSessionCompositionDrift,
  type ChatSessionCompositionDrift,
  type ChatUsageAccounting
} from "./session-controls.js";
import type { ChatCommandIo, ChatResumeRecord, ChatStartupNoticeRecord } from "./types.js";
import {
  latestAssistantMessageText,
  resolveChatUserId,
  resolveProjectId
} from "./agent-runtime.js";

export { persistTranscriptToRecord, restoreChatUsageAccounting };
import { restoreRsiAgentSpec } from "./rsi-session.js";
import { countTranscriptTurns, summarizedTurnsFields, type TranscriptTurnCount } from "./transcript-turns.js";
import { createPrefixedIdentifier } from "../identifiers.js";
import { valueAfter, writeOut } from "./utils.js";

export const CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY =
  "executionCompositionAttestation" as const;
export const CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_METADATA_KEY =
  "executionCompositionObservationHistory" as const;
export const CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_PROTOCOL =
  "omega.chat.execution-composition-observation-history/v1" as const;
export const CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_VERSION = 1 as const;
export const CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_MAX_ENTRIES = 64 as const;

export interface ChatExecutionCompositionObservationHistoryEntry {
  readonly sequence: number;
  readonly executionId: string;
  readonly canonicality: OmegaExecutionCompositionAttestation["canonicality"];
  /** Integrity-validated JSON archive. It is never live process provenance. */
  readonly archive: OmegaExecutionCompositionAttestation;
}

export interface ChatExecutionCompositionObservationHistory {
  readonly protocol: typeof CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_PROTOCOL;
  readonly version: typeof CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_VERSION;
  /** Sequence assigned to the next observation, including after bounded retention. */
  readonly nextSequence: number;
  readonly entries: readonly ChatExecutionCompositionObservationHistoryEntry[];
}

const CHAT_EXECUTION_COMPOSITION_PERSISTENCE_TAILS =
  new WeakMap<DurableRunStore, Map<string, Promise<void>>>();

export interface ChatSessionRuntimeOptions {
  readonly args: readonly string[];
  readonly workspaceRoot: string;
  readonly io: ChatCommandIo;
  readonly agent: AgentSpec;
  readonly rsiEnabled: boolean;
  /** Incognito chats use an in-memory session store and never touch the workspace transcript file. */
  readonly incognito?: boolean;
  readonly isIncognito?: () => boolean;
}

export interface ChatSessionRuntime {
  readonly sessionId: string;
  readonly projectId: string;
  /** The chat's user (`--user <id>`); absent for a chat with no user. */
  readonly userId?: string;
  readonly sessionStore: DurableRunStore;
  readonly sessionRecord: DurableRunRecord;
  readonly history: Message[];
  /** Turns restored as messages; a `/compact` summary row is not one of them (S7). */
  readonly restoredTurns: number;
  /** The restored transcript's turns as the user sees them: message turns, and turns held in `/compact` summaries. */
  readonly restoredTurnCount: TranscriptTurnCount;
  readonly restoredInputHistory: string[];
  readonly lastAssistantMessage: string;
  /** The input of a foreground turn that was interrupted by a process restart. */
  readonly restoredInterruptedInput?: string;
  readonly restoredRsiSpec?: AgentSpec;
  /** The persisted `/title` of the resumed session, if any — apply to `operatorState.title` (QA #9). */
  readonly restoredTitle?: string;
  /** Additive cumulative spend restored from the session record, when valid. */
  readonly restoredUsage?: ChatUsageAccounting;
  /** The saved session conditions differ from the environment used to resume it. */
  readonly compositionDrift?: ChatSessionCompositionDrift;
}

export interface RenderChatSessionStartOptions {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly agentId: string;
  /** The id the session runs (`claude-fable-5-1`). */
  readonly model: string;
  /** The `--model` name typed for it when that name is another one (`fable`); the welcome shows it beside the id. */
  readonly requestedModel?: string | undefined;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly durableRunId: string;
  readonly restoredTurns: number;
  /** The full count behind `restoredTurns`; the resume line names `/compact` summaries beside the restored turns. */
  readonly restoredTurnCount?: TranscriptTurnCount;
  readonly mcpNotes: readonly string[];
  readonly setupConfigured?: boolean;
  /** True only for the implicit keyless echo fallback; the welcome model chip then says "no model yet". */
  readonly keylessFallback?: boolean;
  /** A saved session was started with different instructions, tools, model, or skills. */
  readonly compositionDrift?: ChatSessionCompositionDrift;
}

function withIncognitoSessionWrites(store: DurableRunStore, isIncognito: () => boolean): DurableRunStore {
  return new Proxy(store, {
    get(target, property) {
      if (property === "create" || property === "update" || property === "checkpoint") {
        return (...args: unknown[]) => {
          if (isIncognito()) {
            throw new Error("Session writes are disabled while incognito chat is enabled.");
          }
          const method = Reflect.get(target, property, target) as (...values: unknown[]) => unknown;
          return method.apply(target, args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

export async function createChatSessionRuntime(options: ChatSessionRuntimeOptions): Promise<ChatSessionRuntime> {
  const sessionId = valueAfter(options.args, "--session") ?? createPrefixedIdentifier("chat");
  const projectId = resolveProjectId(options.args, options.workspaceRoot);
  const userId = resolveChatUserId(options.args);
  const backingSessionStore: DurableRunStore = options.incognito === true
    ? new InMemoryDurableRunStore()
    : options.io.sessionStore ?? openChatSessionStore(options.args, options.workspaceRoot);
  const sessionRecord = await resolveSessionRecord(backingSessionStore, options.agent, sessionId, projectId, userId, options.io.env ?? process.env);
  const sessionStore = withIncognitoSessionWrites(
    backingSessionStore,
    options.isIncognito ?? (() => options.incognito === true)
  );
  const restored = restoreTranscriptWithInterruptedTurn(sessionRecord);
  const inFlightTurn = restoreInFlightTurn(sessionRecord);
  const history: Message[] = [...restored];
  const restoredInputHistory = restored
    .filter((message): message is Message & { content: string } => message.role === "user" && typeof message.content === "string")
    .map((message) => message.content);
  const restoredRsiSpec = options.rsiEnabled ? restoreRsiAgentSpec(sessionRecord, options.agent.id) : undefined;
  const restoredTitle = restoreSessionTitle(sessionRecord);
  const restoredUsage = restoreChatUsageAccounting(sessionRecord);
  const restoredCount = countTranscriptTurns(restored);
  const compositionDrift = detectChatSessionCompositionDrift(sessionRecord, options.agent);

  return {
    sessionId,
    projectId,
    ...(userId !== undefined ? { userId } : {}),
    sessionStore,
    sessionRecord,
    history,
    restoredTurns: restoredCount.live,
    restoredTurnCount: restoredCount,
    restoredInputHistory,
    lastAssistantMessage: latestAssistantMessageText(history),
    ...(inFlightTurn !== undefined ? { restoredInterruptedInput: inFlightTurn.input } : {}),
    ...(restoredRsiSpec !== undefined ? { restoredRsiSpec } : {}),
    ...(restoredTitle !== undefined ? { restoredTitle } : {}),
    ...(restoredUsage !== undefined ? { restoredUsage } : {}),
    ...(compositionDrift !== undefined ? { compositionDrift } : {})
  };
}

/** Append a live dispatch observation to durable history and refresh the compatibility latest key. */
export async function persistChatExecutionCompositionAttestation(
  store: DurableRunStore,
  recordId: string,
  attestation: OmegaExecutionCompositionAttestation
): Promise<boolean> {
  return serializeChatExecutionCompositionPersistence(store, recordId, async () => {
    try {
      const live = assertLiveOmegaExecutionCompositionAttestation(attestation);
      const archive = archiveExecutionCompositionObservation(live);
      const record = await store.get(recordId);
      if (record === undefined) return false;

      const previous = restoreChatExecutionCompositionObservationHistoryStrict(record);
      const sequence = previous?.nextSequence ?? 1;
      if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence >= Number.MAX_SAFE_INTEGER) {
        return false;
      }
      const entry = deepFreezeChatExecutionCompositionValue({
        sequence,
        executionId: archive.executionId,
        canonicality: archive.canonicality,
        archive
      });
      const entries = [
        ...(previous?.entries ?? []),
        entry
      ].slice(-CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_MAX_ENTRIES);
      const history = deepFreezeChatExecutionCompositionValue({
        protocol: CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_PROTOCOL,
        version: CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_VERSION,
        nextSequence: sequence + 1,
        entries
      });

      await store.update(recordId, {
        metadata: {
          [CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY]:
            archive as unknown as JsonValue,
          [CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_METADATA_KEY]:
            history as unknown as JsonValue
        }
      });
      return true;
    } catch {
      return false;
    }
  });
}

export function restoreChatExecutionCompositionAttestation(
  record: DurableRunRecord
): OmegaExecutionCompositionAttestation | undefined {
  const value = record.metadata?.[CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY];
  if (value === undefined) return undefined;
  try {
    return archiveExecutionCompositionObservation(value);
  } catch {
    return undefined;
  }
}

export function restoreChatExecutionCompositionObservationHistory(
  record: DurableRunRecord
): ChatExecutionCompositionObservationHistory | undefined {
  try {
    return restoreChatExecutionCompositionObservationHistoryStrict(record);
  } catch {
    return undefined;
  }
}

function restoreChatExecutionCompositionObservationHistoryStrict(
  record: DurableRunRecord
): ChatExecutionCompositionObservationHistory | undefined {
  const value =
    record.metadata?.[CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_METADATA_KEY];
  if (value === undefined) return undefined;
  assertExactChatExecutionCompositionKeys(
    value,
    ["protocol", "version", "nextSequence", "entries"],
    "execution composition observation history"
  );
  if (value.protocol !== CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_PROTOCOL) {
    throw new TypeError("unsupported execution composition observation history protocol");
  }
  if (value.version !== CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_VERSION) {
    throw new TypeError("unsupported execution composition observation history version");
  }
  if (
    typeof value.nextSequence !== "number" ||
    !Number.isSafeInteger(value.nextSequence) ||
    value.nextSequence < 2
  ) {
    throw new TypeError("execution composition observation nextSequence is invalid");
  }
  if (
    !Array.isArray(value.entries) ||
    value.entries.length < 1 ||
    value.entries.length > CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_MAX_ENTRIES
  ) {
    throw new TypeError("execution composition observation history entries are invalid");
  }

  const firstSequence = value.nextSequence - value.entries.length;
  if (!Number.isSafeInteger(firstSequence) || firstSequence < 1) {
    throw new TypeError("execution composition observation history sequence range is invalid");
  }
  const entries = value.entries.map((rawEntry, index) => {
    assertExactChatExecutionCompositionKeys(
      rawEntry,
      ["sequence", "executionId", "canonicality", "archive"],
      "execution composition observation history entry"
    );
    const expectedSequence = firstSequence + index;
    if (rawEntry.sequence !== expectedSequence) {
      throw new TypeError("execution composition observation history order is invalid");
    }
    const archive = archiveExecutionCompositionObservation(rawEntry.archive);
    if (
      rawEntry.executionId !== archive.executionId ||
      rawEntry.canonicality !== archive.canonicality
    ) {
      throw new TypeError("execution composition observation history identity mismatch");
    }
    return deepFreezeChatExecutionCompositionValue({
      sequence: expectedSequence,
      executionId: archive.executionId,
      canonicality: archive.canonicality,
      archive
    });
  });

  return deepFreezeChatExecutionCompositionValue({
    protocol: CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_PROTOCOL,
    version: CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_VERSION,
    nextSequence: value.nextSequence,
    entries
  });
}

function archiveExecutionCompositionObservation(
  value: unknown
): OmegaExecutionCompositionAttestation {
  return parseOmegaExecutionCompositionAttestationJson(
    omegaExecutionCompositionAttestationToJson(
      value as OmegaExecutionCompositionAttestation
    )
  );
}

function assertExactChatExecutionCompositionKeys(
  value: unknown,
  expected: readonly string[],
  label: string
): asserts value is JsonObject {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError(`${label} must be a plain object`);
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expected.length ||
    keys.some((key) => typeof key !== "string") ||
    expected.some((key) => !Object.prototype.hasOwnProperty.call(value, key))
  ) {
    throw new TypeError(`${label} has unsupported fields`);
  }
}

function deepFreezeChatExecutionCompositionValue<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreezeChatExecutionCompositionValue(nested);
    }
    Object.freeze(value);
  }
  return value;
}

async function serializeChatExecutionCompositionPersistence<T>(
  store: DurableRunStore,
  recordId: string,
  operation: () => Promise<T>
): Promise<T> {
  let storeTails = CHAT_EXECUTION_COMPOSITION_PERSISTENCE_TAILS.get(store);
  if (storeTails === undefined) {
    storeTails = new Map();
    CHAT_EXECUTION_COMPOSITION_PERSISTENCE_TAILS.set(store, storeTails);
  }
  const predecessor = storeTails.get(recordId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = predecessor.catch(() => undefined).then(() => gate);
  storeTails.set(recordId, tail);
  await predecessor.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (storeTails.get(recordId) === tail) {
      storeTails.delete(recordId);
    }
  }
}

export function renderChatSessionStart(options: RenderChatSessionStartOptions): void {
  const startupNotes = [
    ...options.mcpNotes,
    ...(options.compositionDrift !== undefined ? [formatChatSessionCompositionDrift(options.compositionDrift)] : [])
  ];
  if (!options.json) {
    writeOut(
      options.io,
      chatWelcome(options.agentId, options.model, path.resolve(options.workspaceRoot), options.projectId, options.sessionId, {
        setupConfigured: options.setupConfigured === true,
        color: resolveChatColor(options.io),
        ...(options.keylessFallback === true ? { keylessFallback: true } : {}),
        ...(options.requestedModel !== undefined ? { requestedModel: options.requestedModel } : {}),
        ...(options.io.oneShot === true ? { oneShot: true } : {})
      })
    );
    for (const note of startupNotes) {
      writeOut(options.io, `${note}\n`);
    }
    if (resumedSomething(options)) {
      writeOut(options.io, renderResumeMarker(options.sessionId, resumeTurnCount(options), options.durableRunId));
    }
    return;
  }

  // Same truth the human path prints above, on the machine path. A plugin that was installed but NOT
  // started (drifted files, unset config, disabled, engine mismatch) must say so on every surface.
  if (startupNotes.length > 0) {
    const noticeRecord: ChatStartupNoticeRecord = {
      protocol: "omega-chat-startup-notice/v1",
      sessionId: options.sessionId,
      notes: startupNotes
    };
    writeOut(options.io, `${JSON.stringify(noticeRecord)}\n`);
  }

  if (resumedSomething(options)) {
    const resumeRecord: ChatResumeRecord = {
      resume: true,
      sessionId: options.sessionId,
      restoredTurns: options.restoredTurns,
      ...summarizedTurnsFields(resumeTurnCount(options)),
      durableRunId: options.durableRunId
    };
    writeOut(options.io, `${JSON.stringify(resumeRecord)}\n`);
  }
}

export function formatChatSessionCompositionDrift(drift: ChatSessionCompositionDrift): string {
  const changed = drift.changed.join(", ");
  return `session conditions changed since it was created (${changed}); continuing with the current environment`;
}

/** A resume prints its line when it restored a turn or a `/compact` summary of earlier turns. */
function resumedSomething(options: RenderChatSessionStartOptions): boolean {
  return options.restoredTurns > 0 || (options.restoredTurnCount?.summaries ?? 0) > 0;
}

function resumeTurnCount(options: RenderChatSessionStartOptions): TranscriptTurnCount {
  return options.restoredTurnCount ?? { live: options.restoredTurns, summarized: 0, summaries: 0, uncountedSummaries: 0 };
}
