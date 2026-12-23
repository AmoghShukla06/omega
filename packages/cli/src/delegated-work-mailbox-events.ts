import { agentMessageIntentFromCli } from "./agent-mailbox-command.js";
import type { AgentMessageIntent, JsonObject, JsonValue, SubagentSessionRecord } from "@omega/core";

export type DelegatedWorkInteractiveTurnKind = "delegation" | "progress" | "question" | "answer" | "result" | "review" | "control" | "event";
export type DelegatedWorkMailboxWorkerEventSource = "stdout" | "stderr";

export interface DelegatedWorkMailboxWorkerEvent {
  readonly kind: DelegatedWorkInteractiveTurnKind;
  readonly content: JsonValue;
  readonly intent?: AgentMessageIntent;
  readonly contextRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly metadata: JsonObject;
  readonly source: DelegatedWorkMailboxWorkerEventSource;
  readonly lineNumber: number;
  readonly index: number;
  readonly prefix: string;
}

export interface DelegatedWorkMailboxWorkerEventParseError {
  readonly source: DelegatedWorkMailboxWorkerEventSource;
  readonly lineNumber: number;
  readonly linePreview: string;
  readonly reason: string;
}

export interface DelegatedWorkMailboxWorkerEventStreamParser {
  readonly events: readonly DelegatedWorkMailboxWorkerEvent[];
  readonly errors: readonly DelegatedWorkMailboxWorkerEventParseError[];
  /** The entries of `errors` for events that nothing confirmed as delivered: the delivery failed, or `close` stopped waiting. */
  readonly undelivered: readonly DelegatedWorkMailboxWorkerEventParseError[];
  /** The same for the answers that this command sends to a worker's questions. */
  readonly undeliveredAnswers: readonly DelegatedWorkMailboxWorkerEventParseError[];
  /** The same for questions that were stored, but whose answer failed at another step: getting it, or confirming that the worker has it. */
  readonly unfinishedAnswers: readonly DelegatedWorkMailboxWorkerEventParseError[];
  /** Whether `close` stopped waiting because nothing made progress within the limit. */
  readonly gaveUp: boolean;
  /**
   * Reads the chunk at once and queues the events in it. The promise settles when they are delivered. Do not return it to a
   * sandbox: a sandbox keeps only part of the output that arrives while its observer is busy, and drops it soon after the exit.
   */
  onChunk(source: DelegatedWorkMailboxWorkerEventSource, chunk: string): Promise<void>;
  /** Reads what is left and waits for the deliveries. It stops once none has made progress for `settleMs`, and lists the rest in `errors`. */
  close(): Promise<void>;
}

export const OMEGA_WORKER_EVENT_LINE_PROTOCOL = "omega-worker-event-line/v0" as const;
const DEFAULT_DELEGATED_WORK_MAILBOX_WORKER_EVENT_PREFIXES = ["OMEGA_TURN", "OMEGA_EVENT"] as const;
/** How long the command waits for the next confirmation of a finished worker's events. Each one starts the wait again. */
export const DELEGATED_WORK_MAILBOX_WORKER_EVENT_SETTLE_MS = 60_000;
/** Says that an event is `stored`, or that the answer to it is being sent. The next step may take `extraMs` longer than usual. */
export type DelegatedWorkMailboxWorkerEventProgress = (step: "stored" | "answering", extraMs?: number) => void;

export function delegatedWorkMailboxWorkerEventsFromSubagentSession(
  args: string[],
  subagentSession: SubagentSessionRecord
): {
  readonly events: readonly DelegatedWorkMailboxWorkerEvent[];
  readonly errors: readonly DelegatedWorkMailboxWorkerEventParseError[];
} {
  const result = subagentSession.result;
  if (result === undefined) {
    return { events: [], errors: [] };
  }
  const prefixes = delegatedWorkMailboxWorkerEventPrefixes(args);
  const maxEvents = Math.max(1, optionalInt(args, "--worker-event-max") ?? 100);
  const events: DelegatedWorkMailboxWorkerEvent[] = [];
  const errors: DelegatedWorkMailboxWorkerEventParseError[] = [];
  for (const source of ["stdout", "stderr"] as const) {
    const lines = result[source].split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]!;
      const matched = delegatedWorkMailboxWorkerEventLinePayload(line, prefixes);
      if (matched === undefined) {
        continue;
      }
      const lineNumber = lineIndex + 1;
      if (events.length >= maxEvents) {
        errors.push({
          source,
          lineNumber,
          linePreview: cliPreview(line),
          reason: `worker event limit exceeded (${maxEvents})`
        });
        continue;
      }
      try {
        const parsed = JSON.parse(matched.payload) as unknown;
        if (!isJsonObject(parsed)) {
          throw new Error("payload must be a JSON object");
        }
        events.push(delegatedWorkMailboxWorkerEventFromJson(parsed, {
          source,
          lineNumber,
          index: events.length + 1,
          prefix: matched.prefix
        }));
      } catch (error) {
        errors.push({
          source,
          lineNumber,
          linePreview: cliPreview(line),
          reason: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))
        });
      }
    }
  }
  return { events, errors };
}

export function createDelegatedWorkMailboxWorkerEventStreamParser(
  args: string[],
  /** Delivers one event. If it has more to do once the event is stored, such as getting an answer, it reports each step to `reached`. */
  onEvent: (event: DelegatedWorkMailboxWorkerEvent, signal: AbortSignal, reached: DelegatedWorkMailboxWorkerEventProgress) => Promise<void>,
  settleMs: number = DELEGATED_WORK_MAILBOX_WORKER_EVENT_SETTLE_MS,
  /** Called once when a step that has no time limit has taken `settleMs`, also while the worker still runs. */
  onEndlessStep?: (seconds: number) => void,
  /** Called as soon as it is clear that a stored event gets no complete answer, also while the worker still runs. */
  onUnfinishedAnswer?: (event: DelegatedWorkMailboxWorkerEvent, reason: string) => void
): DelegatedWorkMailboxWorkerEventStreamParser {
  const prefixes = delegatedWorkMailboxWorkerEventPrefixes(args);
  const maxEvents = Math.max(1, optionalInt(args, "--worker-event-max") ?? 100);
  const events: DelegatedWorkMailboxWorkerEvent[] = [];
  const errors: DelegatedWorkMailboxWorkerEventParseError[] = [];
  const buffers: Record<DelegatedWorkMailboxWorkerEventSource, string> = { stdout: "", stderr: "" };
  const lineNumbers: Record<DelegatedWorkMailboxWorkerEventSource, number> = { stdout: 0, stderr: 0 };
  const waiting = new Map<Omit<DelegatedWorkMailboxWorkerEventParseError, "reason">, "queued" | "sent" | "stored" | "answering">();
  const undelivered: DelegatedWorkMailboxWorkerEventParseError[] = [];
  const undeliveredAnswers: DelegatedWorkMailboxWorkerEventParseError[] = [];
  const unfinishedAnswers: DelegatedWorkMailboxWorkerEventParseError[] = [];
  const giveUp = new AbortController();
  let limitMs = settleMs;
  let restart = (): void => {};
  let endless: ReturnType<typeof setTimeout> | undefined;
  const progressed = (extraMs = 0): void => {
    limitMs = settleMs + extraMs;
    clearTimeout(endless);
    if (limitMs === Number.POSITIVE_INFINITY && onEndlessStep !== undefined) {
      endless = setTimeout(() => { onEndlessStep(settleMs / 1000); }, settleMs);
      endless.unref();
    }
    restart();
  };
  let deliveries: Promise<void> = Promise.resolve();

  const deliver = (event: DelegatedWorkMailboxWorkerEvent, line: string): void => {
    const place = { source: event.source, lineNumber: event.lineNumber, linePreview: cliPreview(line) };
    waiting.set(place, "queued");
    deliveries = deliveries.then(async () => {
      if (giveUp.signal.aborted) return;
      waiting.set(place, "sent");
      try {
        await onEvent(event, giveUp.signal, (step, extraMs) => {
          waiting.set(place, step);
          progressed(extraMs);
        });
      } catch (error) {
        if (giveUp.signal.aborted) return; // already listed by close
        const step = waiting.get(place);
        const what = step === "sent"
          ? "worker event delivery failed"
          : step === "answering" ? "worker answer delivery failed" : "worker event delivered, but answering it failed";
        const failed = {
          ...place,
          reason: maskCaughtErrorText(error, `${what}: ${error instanceof Error ? error.message : String(error)}`)
        };
        errors.push(failed);
        if (step === "sent") undelivered.push(failed);
        if (step === "answering") undeliveredAnswers.push(failed);
        if (step === "stored") {
          unfinishedAnswers.push(failed);
          onUnfinishedAnswer?.(event, failed.reason);
        }
      }
      waiting.delete(place);
      progressed();
    });
  };
  const processLine = (source: DelegatedWorkMailboxWorkerEventSource, line: string): void => {
    lineNumbers[source] += 1;
    const lineNumber = lineNumbers[source];
    const matched = delegatedWorkMailboxWorkerEventLinePayload(line, prefixes);
    if (matched === undefined) {
      return;
    }
    if (events.length >= maxEvents) {
      errors.push({
        source,
        lineNumber,
        linePreview: cliPreview(line),
        reason: `worker event limit exceeded (${maxEvents})`
      });
      return;
    }
    try {
      const parsed = JSON.parse(matched.payload) as unknown;
      if (!isJsonObject(parsed)) {
        throw new Error("payload must be a JSON object");
      }
      const event = delegatedWorkMailboxWorkerEventFromJson(parsed, {
        source,
        lineNumber,
        index: events.length + 1,
        prefix: matched.prefix
      });
      events.push(event);
      deliver(event, line);
    } catch (error) {
      errors.push({
        source,
        lineNumber,
        linePreview: cliPreview(line),
        reason: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))
      });
    }
  };

  return {
    get events() {
      return events;
    },
    get errors() {
      return errors;
    },
    get undelivered() {
      return undelivered;
    },
    get undeliveredAnswers() {
      return undeliveredAnswers;
    },
    get unfinishedAnswers() {
      return unfinishedAnswers;
    },
    get gaveUp() {
      return giveUp.signal.aborted;
    },
    onChunk(source, chunk) {
      const lines = `${buffers[source]}${chunk}`.split("\n");
      buffers[source] = lines.pop()!;
      for (const line of lines) processLine(source, line.replace(/\r$/, ""));
      return deliveries;
    },
    async close() {
      for (const source of ["stdout", "stderr"] as const) {
        const line = buffers[source].replace(/\r$/, "");
        buffers[source] = "";
        if (line.length > 0) processLine(source, line);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silence = new Promise<true>((resolve) => {
        restart = () => {
          clearTimeout(timer);
          timer = setTimeout(() => { resolve(true); }, Math.min(limitMs, 2_147_483_647));
        };
        restart();
      });
      const silent = await Promise.race([deliveries.then(() => false), silence]);
      restart = () => {};
      clearTimeout(timer);
      if (!silent) return;
      const seconds = limitMs / 1000;
      let before = "";
      for (const [place, state] of waiting) {
        const reason = state === "queued"
          ? `worker event not sent: ${before}`
          : state === "sent"
            ? `worker event not confirmed: no answer for ${seconds} s, so it may or may not have arrived`
            : state === "answering"
              ? `worker event delivered, but the answer to it is not confirmed: no answer for ${seconds} s`
              : `worker event delivered, but getting an answer to it had not finished after ${seconds} s`;
        // Only the first is under way; the others wait for it.
        if (before === "") before = state === "stored" ? `getting an answer to the one before it had not finished after ${seconds} s` : `the one before it had no answer for ${seconds} s`;
        const left = { ...place, reason };
        errors.push(left);
        if (state === "queued" || state === "sent") undelivered.push(left);
        if (state === "answering") undeliveredAnswers.push(left);
        if (state === "stored") {
          unfinishedAnswers.push(left);
          const event = events.find((item) => item.source === place.source && item.lineNumber === place.lineNumber);
          if (event !== undefined) onUnfinishedAnswer?.(event, reason);
        }
      }
      giveUp.abort(new Error(`The worker events made no progress for ${seconds} s after the worker ended; gave up.`));
    }
  };
}

export function delegatedWorkMailboxWorkerEventPrefixes(args: string[]): readonly string[] {
  const explicit = valuesAfter(args, "--worker-event-prefix").map((value) => value.trim()).filter(Boolean);
  return explicit.length > 0 ? explicit : [...DEFAULT_DELEGATED_WORK_MAILBOX_WORKER_EVENT_PREFIXES];
}

export function delegatedWorkMailboxWorkerEventLinePayload(
  line: string,
  prefixes: readonly string[]
): { readonly prefix: string; readonly payload: string } | undefined {
  const trimmed = line.trimStart();
  for (const prefix of prefixes) {
    if (trimmed === prefix) {
      return { prefix, payload: "" };
    }
    if (!trimmed.startsWith(prefix)) {
      continue;
    }
    const suffix = trimmed.slice(prefix.length);
    if (suffix.length > 0 && !/^(?:\s|:|\{)/.test(suffix)) {
      continue;
    }
    const withoutSeparator = suffix.trimStart();
    const payload = withoutSeparator.startsWith(":")
      ? withoutSeparator.slice(1).trimStart()
      : withoutSeparator;
    return { prefix, payload };
  }
  return undefined;
}

export function delegatedWorkMailboxWorkerEventFromJson(
  value: JsonObject,
  location: {
    readonly source: DelegatedWorkMailboxWorkerEventSource;
    readonly lineNumber: number;
    readonly index: number;
    readonly prefix: string;
  }
): DelegatedWorkMailboxWorkerEvent {
  const kind = delegatedWorkInteractiveTurnKindFromCli(
    stringField(value, "kind") ??
      stringField(value, "turnKind") ??
      stringField(value, "workerTurnKind") ??
      stringField(value, "eventKind")
  );
  const rawIntent = stringField(value, "intent");
  const metadata = isJsonObject(value.metadata) ? value.metadata : {};
  return {
    kind,
    content: delegatedWorkMailboxWorkerEventContent(value, kind),
    ...(rawIntent !== undefined ? { intent: agentMessageIntentFromCli(rawIntent) } : {}),
    contextRefs: delegatedWorkMailboxWorkerEventRefs(value, "contextRefs", "context_refs", "context"),
    memoryRefs: delegatedWorkMailboxWorkerEventRefs(value, "memoryRefs", "memory_refs", "memories", "memory"),
    artifactRefs: delegatedWorkMailboxWorkerEventRefs(value, "artifactRefs", "artifact_refs", "artifacts", "artifact"),
    evidenceRefs: delegatedWorkMailboxWorkerEventRefs(value, "evidenceRefs", "evidence_refs", "evidence", "proofRefs", "proof_refs"),
    traceRefs: delegatedWorkMailboxWorkerEventRefs(value, "traceRefs", "trace_refs", "traces", "trace"),
    metadata: cleanJson({
      ...metadata,
      workerEmitted: true,
      workerEventProtocol: OMEGA_WORKER_EVENT_LINE_PROTOCOL,
      workerEventSource: location.source,
      workerEventLineNumber: location.lineNumber,
      workerEventIndex: location.index,
      workerEventPrefix: location.prefix
    }),
    source: location.source,
    lineNumber: location.lineNumber,
    index: location.index,
    prefix: location.prefix
  };
}

export function delegatedWorkMailboxWorkerEventContent(value: JsonObject, kind: DelegatedWorkInteractiveTurnKind): JsonValue {
  const raw = value.content ?? value.message ?? value.summary;
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw;
  }
  if (raw !== undefined) {
    return jsonValue(raw);
  }
  return `Worker emitted ${kind}.`;
}

export function delegatedWorkMailboxWorkerEventRefs(value: JsonObject, ...keys: readonly string[]): string[] {
  return uniqueStrings(keys.flatMap((key) => stringList(value[key])));
}

export function delegatedWorkInteractiveTurnKindFromCli(value: string | undefined): DelegatedWorkInteractiveTurnKind {
  const normalized = (value ?? "event").trim().replace(/-/g, "_");
  if (
    normalized === "delegation" ||
    normalized === "progress" ||
    normalized === "question" ||
    normalized === "answer" ||
    normalized === "result" ||
    normalized === "review" ||
    normalized === "control" ||
    normalized === "event"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported interactive worker turn kind: ${value}`);
}

export function delegatedWorkInteractiveTurnDefaultIntent(kind: DelegatedWorkInteractiveTurnKind): AgentMessageIntent {
  switch (kind) {
    case "delegation":
      return "delegation";
    case "progress":
      return "status";
    case "question":
      return "request";
    case "answer":
    case "result":
      return "response";
    case "review":
      return "approval";
    case "control":
      return "context";
    case "event":
      return "event";
  }
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} expects an integer.`);
  }
  return parsed;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  if (value === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${flag}`);
      }
      values.push(value);
      index += 1;
    }
  }
  return values;
}

function cliPreview(value: string, max = 160): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}

function stringField(value: JsonObject, key: string): string | undefined {
  const raw = value[key];
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

function stringList(value: JsonValue | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

function jsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(jsonValue);
  }
  if (isJsonObject(value)) {
    const result: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = jsonValue(item);
    }
    return result;
  }
  return String(value);
}

function cleanJson(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      result[key] = jsonValue(item);
    }
  }
  return result;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
