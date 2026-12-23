import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { nowIso } from "./id.js";
import {
  createOmegaDelegatedWorkerAdapterManifest,
  delegatedWorkerAdapterManifestToJson,
  type CreateOmegaDelegatedWorkerAdapterManifestInput,
  type DelegatedWorkerAdapterCapability,
  type DelegatedWorkerAdapterRole,
  type DelegatedWorkerAdapterTaskDelivery,
  type OmegaDelegatedWorkerAdapterManifest
} from "./delegated-worker-adapters.js";
import type { JsonObject, JsonValue, Sandbox, ToolName } from "./types.js";

export const OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL = "omega-worker-runtime-contract/v0" as const;
export const OMEGA_WORKER_RUNTIME_SESSION_PROTOCOL = "omega-worker-runtime-session/v0" as const;
export const OMEGA_WORKER_RUNTIME_EVENT_PROTOCOL = "omega-worker-runtime-event/v0" as const;
export const OMEGA_WORKER_RUNTIME_SESSION_EVAL_PROTOCOL = "omega-worker-runtime-session-eval/v0" as const;
export const OMEGA_WORKER_RUNTIME_ADMISSION_PROTOCOL = "omega-worker-runtime-admission/v0" as const;
export const OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL = "omega-worker-control-channel/v0" as const;

export type OmegaWorkerRuntimeMode = "stdio_process" | "interactive_terminal" | "server_bridge" | "custom";
export type OmegaWorkerRuntimeTaskDelivery = "stdin" | "args" | "none";
export type OmegaWorkerRuntimeStatus = "succeeded" | "failed" | "timed_out" | "cancelled";
export type OmegaWorkerRuntimeSessionEvalStatus = "passed" | "warning" | "failed";
export type OmegaWorkerRuntimeSessionEvalFindingSeverity = "info" | "warning" | "blocking";
export type OmegaWorkerRuntimeAdmissionStatus = "passed" | "warning" | "failed";
export type OmegaWorkerRuntimeAdmissionGateStatus = "passed" | "warning" | "failed";
export type OmegaWorkerRuntimeEventSource = "stdout" | "stderr" | "supervisor" | "system";
export type OmegaWorkerRuntimeControlAnswerSource = "static" | "json" | "file" | "runtime_input";
export type OmegaWorkerRuntimeEventKind =
  | "delegation"
  | "progress"
  | "question"
  | "answer"
  | "result"
  | "review"
  | "control"
  | "artifact"
  | "eval"
  | "event";

export interface OmegaWorkerRuntimeContract {
  readonly protocol: typeof OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL;
  readonly runtimeId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly name: string;
  readonly mode: OmegaWorkerRuntimeMode;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly taskDelivery: OmegaWorkerRuntimeTaskDelivery;
  readonly taskArgFlag?: string;
  readonly eventPrefixes: readonly string[];
  readonly controlFileEnvVar: string;
  readonly envVarRefs: readonly string[];
  readonly secretRefs: readonly string[];
  readonly toolRefs: readonly ToolName[];
  readonly capabilityRefs: readonly DelegatedWorkerAdapterCapability[];
  readonly supportsStreaming: boolean;
  readonly supportsControlFile: boolean;
  readonly supportsResume: boolean;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaWorkerRuntimeContractInput {
  readonly runtimeId?: string;
  readonly createdAt?: string;
  readonly name?: string;
  readonly mode?: OmegaWorkerRuntimeMode;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly taskDelivery?: OmegaWorkerRuntimeTaskDelivery;
  readonly taskArgFlag?: string;
  readonly eventPrefixes?: readonly string[];
  readonly controlFileEnvVar?: string;
  readonly envVarRefs?: readonly string[];
  readonly secretRefs?: readonly string[];
  readonly toolRefs?: readonly ToolName[];
  readonly capabilityRefs?: readonly DelegatedWorkerAdapterCapability[];
  readonly supportsStreaming?: boolean;
  readonly supportsControlFile?: boolean;
  readonly supportsResume?: boolean;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeEvent {
  readonly protocol: typeof OMEGA_WORKER_RUNTIME_EVENT_PROTOCOL;
  readonly eventId: string;
  readonly kind: OmegaWorkerRuntimeEventKind;
  readonly source: OmegaWorkerRuntimeEventSource;
  readonly index: number;
  readonly content: JsonValue;
  readonly lineNumber?: number;
  readonly prefix?: string;
  readonly contextRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeEventParseError {
  readonly source: "stdout" | "stderr";
  readonly lineNumber: number;
  readonly linePreview: string;
  readonly reason: string;
}

export interface OmegaWorkerRuntimeEventStreamParser {
  readonly events: readonly OmegaWorkerRuntimeEvent[];
  readonly errors: readonly OmegaWorkerRuntimeEventParseError[];
  onChunk(source: "stdout" | "stderr", chunk: string): Promise<void>;
  close(): Promise<void>;
}

export interface OmegaWorkerRuntimeControlRecord {
  readonly protocol: typeof OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL;
  readonly recordId: string;
  readonly kind: "answer";
  readonly at: string;
  readonly runtimeId: string;
  readonly workerQuestionEventId: string;
  readonly workerQuestionEventIndex: number;
  readonly content: JsonValue;
  readonly source: OmegaWorkerRuntimeControlAnswerSource;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly contextRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeSupervisorAnswerInput {
  readonly content: JsonValue;
  readonly source?: OmegaWorkerRuntimeControlAnswerSource;
  readonly evidenceRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly contextRefs?: readonly string[];
  readonly memoryRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeSession {
  readonly protocol: typeof OMEGA_WORKER_RUNTIME_SESSION_PROTOCOL;
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly runtimeFingerprint: string;
  readonly fingerprint: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly status: OmegaWorkerRuntimeStatus;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly taskPreview: string;
  readonly commandLine: readonly string[];
  readonly cwd: string;
  readonly sandboxMode: string;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly events: readonly OmegaWorkerRuntimeEvent[];
  readonly parseErrors: readonly OmegaWorkerRuntimeEventParseError[];
  readonly controlFilePath?: string;
  readonly controlRecords: readonly OmegaWorkerRuntimeControlRecord[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeSessionEvalMetrics {
  readonly events: number;
  readonly progressEvents: number;
  readonly questionEvents: number;
  readonly resultEvents: number;
  readonly artifactEvents: number;
  readonly evalEvents: number;
  readonly controlAnswers: number;
  readonly eventsWithEvidence: number;
  readonly eventsWithArtifacts: number;
  readonly parseErrors: number;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly exitCode: number;
  readonly structuredEventCoverageRate: number;
  readonly evidenceCoverageRate: number;
  readonly artifactCoverageRate: number;
  readonly parseCleanRate: number;
  readonly completionRate: number;
  readonly answeredQuestionRate: number;
}

export interface OmegaWorkerRuntimeSessionEvalFinding {
  readonly id: string;
  readonly severity: OmegaWorkerRuntimeSessionEvalFindingSeverity;
  readonly metric: string;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeSessionEval {
  readonly protocol: typeof OMEGA_WORKER_RUNTIME_SESSION_EVAL_PROTOCOL;
  readonly evalId: string;
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly runtimeFingerprint: string;
  readonly fingerprint: string;
  readonly evaluatedAt: string;
  readonly status: OmegaWorkerRuntimeSessionEvalStatus;
  readonly score: number;
  readonly minimumScore?: number;
  readonly metrics: OmegaWorkerRuntimeSessionEvalMetrics;
  readonly findings: readonly OmegaWorkerRuntimeSessionEvalFinding[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface EvaluateOmegaWorkerRuntimeSessionOptions {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly minimumScore?: number;
  readonly requireResultEvent?: boolean;
  readonly requireEvidence?: boolean;
  readonly requireArtifactEvent?: boolean;
  readonly requireControlAnswer?: boolean;
  readonly requireAnsweredQuestions?: boolean;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeAdmissionGate {
  readonly id: string;
  readonly status: OmegaWorkerRuntimeAdmissionGateStatus;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkerRuntimeAdmission {
  readonly protocol: typeof OMEGA_WORKER_RUNTIME_ADMISSION_PROTOCOL;
  readonly admissionId: string;
  readonly runtimeId: string;
  readonly generatedAt: string;
  readonly status: OmegaWorkerRuntimeAdmissionStatus;
  readonly ready: boolean;
  readonly fingerprint: string;
  readonly contract: OmegaWorkerRuntimeContract;
  readonly session: OmegaWorkerRuntimeSession;
  readonly evaluation: OmegaWorkerRuntimeSessionEval;
  readonly delegatedAdapterManifest: OmegaDelegatedWorkerAdapterManifest;
  readonly gates: readonly OmegaWorkerRuntimeAdmissionGate[];
  readonly evidenceRefs: readonly string[];
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaWorkerRuntimeAdmissionInput {
  readonly admissionId?: string;
  readonly generatedAt?: string;
  readonly contract: OmegaWorkerRuntimeContract;
  readonly session: OmegaWorkerRuntimeSession;
  readonly evaluation: OmegaWorkerRuntimeSessionEval;
  readonly delegatedAdapterManifest?: OmegaDelegatedWorkerAdapterManifest;
  readonly adapterOptions?: OmegaWorkerRuntimeDelegatedAdapterOptions;
  readonly metadata?: JsonObject;
}

export interface RunOmegaWorkerRuntimeSessionInput {
  readonly task: string;
  readonly sandbox: Sandbox;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly controlFilePath?: string;
  readonly supervisorAnswers?: readonly OmegaWorkerRuntimeSupervisorAnswerInput[];
  readonly metadata?: JsonObject;
  readonly evidenceRefs?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface OmegaWorkerRuntimeDelegatedAdapterOptions {
  readonly adapterId?: string;
  readonly name?: string;
  readonly roles?: readonly DelegatedWorkerAdapterRole[];
  readonly capabilityRefs?: readonly DelegatedWorkerAdapterCapability[];
  readonly toolRefs?: readonly ToolName[];
  readonly metadata?: JsonObject;
}

const DEFAULT_WORKER_RUNTIME_EVENT_PREFIXES = ["OMEGA_TURN", "OMEGA_EVENT"] as const;
const DEFAULT_PREVIEW_CHARS = 4_000;

export function createOmegaWorkerRuntimeContract(
  input: CreateOmegaWorkerRuntimeContractInput
): OmegaWorkerRuntimeContract {
  const command = requiredText(input.command, "command");
  const createdAt = input.createdAt ?? nowIso();
  const eventPrefixes = uniqueStrings(input.eventPrefixes ?? []);
  const capabilityRefs = uniqueStrings(input.capabilityRefs ?? []);
  const base = cleanObject({
    protocol: OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL,
    createdAt,
    name: requiredText(input.name ?? `${pathBasename(command)} worker runtime`, "name"),
    mode: input.mode ?? "stdio_process",
    command,
    args: [...(input.args ?? [])],
    cwd: optionalText(input.cwd),
    taskDelivery: input.taskDelivery ?? "stdin",
    taskArgFlag: optionalText(input.taskArgFlag),
    eventPrefixes: eventPrefixes.length > 0 ? eventPrefixes : [...DEFAULT_WORKER_RUNTIME_EVENT_PREFIXES],
    controlFileEnvVar: optionalText(input.controlFileEnvVar) ?? "OMEGA_WORKER_CONTROL_FILE",
    envVarRefs: uniqueStrings(input.envVarRefs ?? []),
    secretRefs: uniqueStrings(input.secretRefs ?? []),
    toolRefs: uniqueStrings(input.toolRefs ?? []),
    capabilityRefs: capabilityRefs.length > 0 ? capabilityRefs : ["code_edit", "test_execution", "shell"],
    supportsStreaming: input.supportsStreaming ?? true,
    supportsControlFile: input.supportsControlFile ?? true,
    supportsResume: input.supportsResume ?? false,
    metadata: input.metadata
  });
  const baseFingerprint = stableFingerprint(base);
  const runtimeId = optionalText(input.runtimeId) ?? `worker-runtime-${baseFingerprint.slice(0, 16)}`;
  const shape = cleanObject({
    ...base,
    runtimeId
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    fingerprint
  }) as unknown as OmegaWorkerRuntimeContract;
}

export async function runOmegaWorkerRuntimeSession(
  contract: OmegaWorkerRuntimeContract,
  input: RunOmegaWorkerRuntimeSessionInput
): Promise<OmegaWorkerRuntimeSession> {
  const startedAt = nowIso();
  const startedAtMs = performance.now();
  const controlState = await workerRuntimeControlState(contract, input);
  const parser = createOmegaWorkerRuntimeEventStreamParser({
    prefixes: contract.eventPrefixes,
    ...(controlState !== undefined ? {
      onEvent: (event) => workerRuntimeMaybeWriteControlAnswer(contract, controlState, event)
    } : {})
  });
  const commandLine = workerRuntimeCommandLine(contract, input.task);
  const commandArgs = commandLine.slice(1);
  const cwd = input.cwd ?? contract.cwd ?? ".";
  const commandEnv = cleanObject<Record<string, string>>({
    ...(input.env ?? {}),
    ...(controlState !== undefined ? {
      [contract.controlFileEnvVar]: controlState.filePath,
      OMEGA_WORKER_CONTROL_PROTOCOL: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL
    } : {})
  });
  const result = await input.sandbox.run({
    command: commandLine[0]!,
    args: commandArgs,
    cwd,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.env !== undefined || controlState !== undefined ? { env: commandEnv } : {}),
    ...(contract.taskDelivery === "stdin" ? { stdin: input.task } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    onStdoutChunk: (chunk) => { void parser.onChunk("stdout", chunk); }, // not returned: a sandbox drops output behind a slow observer
    onStderrChunk: (chunk) => { void parser.onChunk("stderr", chunk); } // parser.close() below waits for all of it
  });
  await parser.close();
  const endedAt = nowIso();
  const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
  const status = result.cancelled === true
    ? "cancelled"
    : result.timedOut
      ? "timed_out"
      : result.exitCode === 0 ? "succeeded" : "failed";
  const shape = cleanObject({
    protocol: OMEGA_WORKER_RUNTIME_SESSION_PROTOCOL,
    runtimeId: contract.runtimeId,
    runtimeFingerprint: contract.fingerprint,
    startedAt,
    endedAt,
    status,
    exitCode: result.exitCode,
    durationMs,
    timedOut: result.timedOut,
    cancelled: result.cancelled === true,
    taskPreview: preview(input.task),
    commandLine,
    cwd,
    sandboxMode: input.sandbox.mode,
    stdoutPreview: preview(result.stdout),
    stderrPreview: preview(result.stderr),
    stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
    stderrBytes: Buffer.byteLength(result.stderr, "utf8"),
    events: parser.events,
    parseErrors: parser.errors,
    controlFilePath: controlState?.filePath,
    controlRecords: controlState?.records ?? [],
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    summary: workerRuntimeSessionSummary(status, contract.runtimeId, result.exitCode, parser.events.length, parser.errors.length),
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    sessionId: input.sessionId ?? `worker-runtime-session-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorkerRuntimeSession;
}

export function createOmegaWorkerRuntimeEventStreamParser(options: {
  readonly prefixes?: readonly string[];
  readonly maxEvents?: number;
  readonly onEvent?: (event: OmegaWorkerRuntimeEvent) => void | Promise<void>;
} = {}): OmegaWorkerRuntimeEventStreamParser {
  const prefixes = uniqueStrings(options.prefixes ?? DEFAULT_WORKER_RUNTIME_EVENT_PREFIXES);
  const maxEvents = Math.max(1, Math.floor(options.maxEvents ?? 100));
  const events: OmegaWorkerRuntimeEvent[] = [];
  const errors: OmegaWorkerRuntimeEventParseError[] = [];
  const buffers: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  const lineNumbers: Record<"stdout" | "stderr", number> = { stdout: 0, stderr: 0 };
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    chain = chain.then(work, work);
    return chain;
  };

  const processLine = async (source: "stdout" | "stderr", line: string): Promise<void> => {
    lineNumbers[source] += 1;
    const lineNumber = lineNumbers[source];
    const matched = workerRuntimeEventLinePayload(line, prefixes);
    if (matched === undefined) {
      return;
    }
    if (events.length >= maxEvents) {
      errors.push({
        source,
        lineNumber,
        linePreview: preview(line, 512),
        reason: `worker runtime event limit exceeded (${maxEvents})`
      });
      return;
    }
    try {
      const parsed = JSON.parse(matched.payload) as unknown;
      if (!isJsonObject(parsed)) {
        throw new Error("payload must be a JSON object");
      }
      events.push(workerRuntimeEventFromJson(parsed, {
        source,
        lineNumber,
        index: events.length + 1,
        prefix: matched.prefix
      }));
      if (options.onEvent !== undefined) {
        await options.onEvent(events[events.length - 1]!);
      }
    } catch (error) {
      errors.push({
        source,
        lineNumber,
        linePreview: preview(line, 512),
        reason: error instanceof Error ? error.message : String(error)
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
    onChunk(source, chunk) {
      return enqueue(async () => {
        buffers[source] += chunk;
        let newlineIndex = buffers[source].indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffers[source].slice(0, newlineIndex).replace(/\r$/, "");
          buffers[source] = buffers[source].slice(newlineIndex + 1);
          await processLine(source, line);
          newlineIndex = buffers[source].indexOf("\n");
        }
      });
    },
    close() {
      return enqueue(async () => {
        for (const source of ["stdout", "stderr"] as const) {
          if (buffers[source].length === 0) {
            continue;
          }
          const line = buffers[source].replace(/\r$/, "");
          buffers[source] = "";
          await processLine(source, line);
        }
      });
    }
  };
}

export function omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput(
  contract: OmegaWorkerRuntimeContract,
  options: OmegaWorkerRuntimeDelegatedAdapterOptions = {}
): CreateOmegaDelegatedWorkerAdapterManifestInput {
  const taskDelivery = contract.taskDelivery === "args"
    ? "args"
    : contract.taskDelivery === "none"
      ? "none"
      : "stdin";
  return cleanObject({
    adapterId: options.adapterId ?? `worker-adapter-${sanitizeId(contract.runtimeId)}`,
    name: options.name ?? contract.name,
    runtimeKind: "terminal_worker",
    mode: contract.mode === "interactive_terminal" ? "interactive_terminal" : "single_command",
    command: contract.command,
    args: [...contract.args],
    taskDelivery,
    taskArgFlag: contract.taskArgFlag,
    cwd: contract.cwd,
    roles: options.roles ?? ["implementer"],
    capabilityRefs: options.capabilityRefs ?? (contract.capabilityRefs.length > 0 ? contract.capabilityRefs : ["code_edit", "test_execution", "shell"]),
    toolRefs: options.toolRefs ?? contract.toolRefs,
    envVarRefs: contract.envVarRefs,
    secretRefs: contract.secretRefs,
    supportsStreaming: contract.supportsStreaming,
    supportsResume: contract.supportsResume,
    evidenceContract: {
      transcriptPolicy: "redacted_replay_ref",
      releaseGate: "delegated_work_ready",
      reviewRequired: false,
      mergeRequired: false,
      restCycleRequired: true,
      expectedEvidence: [
        OMEGA_WORKER_RUNTIME_SESSION_PROTOCOL,
        OMEGA_WORKER_RUNTIME_EVENT_PROTOCOL
      ]
    },
    metadata: cleanObject({
      protocol: OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL,
      runtimeId: contract.runtimeId,
      runtimeFingerprint: contract.fingerprint,
      eventPrefixes: [...contract.eventPrefixes],
      controlFileEnvVar: contract.controlFileEnvVar,
      ...(contract.metadata !== undefined ? { runtimeMetadata: contract.metadata } : {}),
      ...(options.metadata !== undefined ? options.metadata : {})
    })
  }) as unknown as CreateOmegaDelegatedWorkerAdapterManifestInput;
}

interface WorkerRuntimeControlState {
  readonly filePath: string;
  readonly answers: readonly OmegaWorkerRuntimeSupervisorAnswerInput[];
  readonly records: OmegaWorkerRuntimeControlRecord[];
  readonly writeFile: (content: string) => Promise<void>;
  content: string;
  nextAnswerIndex: number;
}

async function workerRuntimeControlState(
  contract: OmegaWorkerRuntimeContract,
  input: RunOmegaWorkerRuntimeSessionInput
): Promise<WorkerRuntimeControlState | undefined> {
  const answers = input.supervisorAnswers ?? [];
  if (!contract.supportsControlFile || answers.length === 0) {
    return undefined;
  }
  const filePath = input.controlFilePath ?? `.omega/worker-control/${sanitizeId(input.sessionId ?? contract.runtimeId)}.jsonl`;
  await input.sandbox.writeFile(filePath, "");
  return {
    filePath,
    answers,
    records: [],
    writeFile: (content) => input.sandbox.writeFile(filePath, content),
    content: "",
    nextAnswerIndex: 0
  };
}

async function workerRuntimeMaybeWriteControlAnswer(
  contract: OmegaWorkerRuntimeContract,
  state: WorkerRuntimeControlState,
  event: OmegaWorkerRuntimeEvent
): Promise<void> {
  if (event.kind !== "question") {
    return;
  }
  const answer = state.answers[Math.min(state.nextAnswerIndex, state.answers.length - 1)];
  if (answer === undefined) {
    return;
  }
  state.nextAnswerIndex += 1;
  const record = workerRuntimeControlRecord(contract, event, answer);
  state.records.push(record);
  state.content += `${JSON.stringify(omegaWorkerRuntimeControlRecordToJson(record))}\n`;
  await state.writeFile(state.content);
}

function workerRuntimeControlRecord(
  contract: OmegaWorkerRuntimeContract,
  questionEvent: OmegaWorkerRuntimeEvent,
  answer: OmegaWorkerRuntimeSupervisorAnswerInput
): OmegaWorkerRuntimeControlRecord {
  const at = nowIso();
  const shape = cleanObject({
    protocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
    kind: "answer",
    at,
    runtimeId: contract.runtimeId,
    workerQuestionEventId: questionEvent.eventId,
    workerQuestionEventIndex: questionEvent.index,
    content: answer.content,
    source: answer.source ?? "runtime_input",
    evidenceRefs: uniqueStrings([
      `omega://worker-runtime-events/${questionEvent.eventId}`,
      ...questionEvent.evidenceRefs,
      ...(answer.evidenceRefs ?? [])
    ]),
    artifactRefs: uniqueStrings(answer.artifactRefs ?? []),
    contextRefs: uniqueStrings(answer.contextRefs ?? []),
    memoryRefs: uniqueStrings(answer.memoryRefs ?? []),
    traceRefs: uniqueStrings([
      ...questionEvent.traceRefs,
      ...(answer.traceRefs ?? [])
    ]),
    metadata: cleanObject({
      ...(answer.metadata ?? {}),
      workerControlProtocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
      workerQuestionKind: questionEvent.kind,
      workerQuestionEventSource: questionEvent.source,
      workerQuestionEventLineNumber: questionEvent.lineNumber
    })
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    recordId: `worker-runtime-control-${fingerprint.slice(0, 16)}`
  }) as unknown as OmegaWorkerRuntimeControlRecord;
}

export function omegaWorkerRuntimeControlRecordToJson(record: OmegaWorkerRuntimeControlRecord): JsonObject {
  return cleanObject(record);
}

export function omegaWorkerRuntimeContractToJson(contract: OmegaWorkerRuntimeContract): JsonObject {
  return cleanObject(contract);
}

export function omegaWorkerRuntimeEventToJson(event: OmegaWorkerRuntimeEvent): JsonObject {
  return cleanObject(event);
}

export function omegaWorkerRuntimeSessionToJson(session: OmegaWorkerRuntimeSession): JsonObject {
  return cleanObject(session);
}

export function evaluateOmegaWorkerRuntimeSession(
  session: OmegaWorkerRuntimeSession,
  options: EvaluateOmegaWorkerRuntimeSessionOptions = {}
): OmegaWorkerRuntimeSessionEval {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const metrics = workerRuntimeSessionEvalMetrics(session);
  const score = workerRuntimeSessionEvalScore(metrics);
  const evidenceRefs = uniqueStrings([
    `omega://worker-runtime-sessions/${session.sessionId}`,
    ...session.evidenceRefs,
    ...session.events.flatMap((event) => [...event.evidenceRefs, ...event.artifactRefs, ...event.traceRefs]),
    ...(options.evidenceRefs ?? [])
  ]);
  const findings = workerRuntimeSessionEvalFindings(session, metrics, score, options, evidenceRefs);
  const status = workerRuntimeSessionEvalStatus(score, findings, options.minimumScore ?? 0.9);
  const summary = `${status}: score ${score.toFixed(3)} for worker runtime ${session.runtimeId}; ${metrics.events} structured event${metrics.events === 1 ? "" : "s"}, ${metrics.resultEvents} result event${metrics.resultEvents === 1 ? "" : "s"}, ${metrics.parseErrors} parse error${metrics.parseErrors === 1 ? "" : "s"}.`;
  const shape = cleanObject({
    protocol: OMEGA_WORKER_RUNTIME_SESSION_EVAL_PROTOCOL,
    sessionId: session.sessionId,
    runtimeId: session.runtimeId,
    runtimeFingerprint: session.runtimeFingerprint,
    evaluatedAt,
    status,
    score,
    minimumScore: options.minimumScore,
    metrics,
    findings,
    evidenceRefs,
    summary,
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    evalId: options.evalId ?? `worker-runtime-session-eval-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorkerRuntimeSessionEval;
}

export function omegaWorkerRuntimeSessionEvalToJson(evalReceipt: OmegaWorkerRuntimeSessionEval): JsonObject {
  return cleanObject(evalReceipt);
}

export function summarizeOmegaWorkerRuntimeSessionEval(evalReceipt: OmegaWorkerRuntimeSessionEval): JsonObject {
  return cleanObject({
    protocol: evalReceipt.protocol,
    evalId: evalReceipt.evalId,
    sessionId: evalReceipt.sessionId,
    runtimeId: evalReceipt.runtimeId,
    status: evalReceipt.status,
    score: evalReceipt.score,
    minimumScore: evalReceipt.minimumScore,
    events: evalReceipt.metrics.events,
    resultEvents: evalReceipt.metrics.resultEvents,
    artifactEvents: evalReceipt.metrics.artifactEvents,
    controlAnswers: evalReceipt.metrics.controlAnswers,
    parseErrors: evalReceipt.metrics.parseErrors,
    evidenceCoverageRate: evalReceipt.metrics.evidenceCoverageRate,
    findings: evalReceipt.findings.length,
    blockingFindings: evalReceipt.findings.filter((finding) => finding.severity === "blocking").length,
    warningFindings: evalReceipt.findings.filter((finding) => finding.severity === "warning").length
  });
}

export function createOmegaWorkerRuntimeAdmission(
  input: CreateOmegaWorkerRuntimeAdmissionInput
): OmegaWorkerRuntimeAdmission {
  const generatedAt = input.generatedAt ?? nowIso();
  const delegatedAdapterManifest = input.delegatedAdapterManifest ?? createOmegaDelegatedWorkerAdapterManifest(
    omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput(input.contract, input.adapterOptions)
  );
  const evidenceRefs = uniqueStrings([
    `omega://worker-runtimes/${input.contract.runtimeId}`,
    `omega://worker-runtime-sessions/${input.session.sessionId}`,
    `omega://worker-runtime-session-evals/${input.evaluation.evalId}`,
    ...input.session.evidenceRefs,
    ...input.evaluation.evidenceRefs,
    ...input.session.events.flatMap((event) => [...event.evidenceRefs, ...event.artifactRefs, ...event.traceRefs]),
    ...(input.session.controlRecords ?? []).flatMap((record) => [...record.evidenceRefs, ...record.artifactRefs, ...record.traceRefs])
  ]);
  const gates = workerRuntimeAdmissionGates(input.contract, input.session, input.evaluation, delegatedAdapterManifest, evidenceRefs);
  const status = workerRuntimeAdmissionStatus(gates);
  const ready = status === "passed";
  const summary = cleanObject({
    runtimeId: input.contract.runtimeId,
    status,
    ready,
    sessionId: input.session.sessionId,
    evalId: input.evaluation.evalId,
    evalStatus: input.evaluation.status,
    evalScore: input.evaluation.score,
    adapterId: delegatedAdapterManifest.adapterId,
    gates: gates.length,
    failedGates: gates.filter((gate) => gate.status === "failed").length,
    warningGates: gates.filter((gate) => gate.status === "warning").length,
    events: input.session.events.length,
    controlAnswers: (input.session.controlRecords ?? []).length,
    parseErrors: input.session.parseErrors.length
  });
  const shape = cleanObject({
    protocol: OMEGA_WORKER_RUNTIME_ADMISSION_PROTOCOL,
    runtimeId: input.contract.runtimeId,
    generatedAt,
    status,
    ready,
    contract: omegaWorkerRuntimeContractToJson(input.contract),
    session: omegaWorkerRuntimeSessionToJson(input.session),
    evaluation: omegaWorkerRuntimeSessionEvalToJson(input.evaluation),
    delegatedAdapterManifest: delegatedWorkerAdapterManifestToJson(delegatedAdapterManifest),
    gates,
    evidenceRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    admissionId: input.admissionId ?? `worker-runtime-admission-${fingerprint.slice(0, 16)}`,
    contract: input.contract,
    session: input.session,
    evaluation: input.evaluation,
    delegatedAdapterManifest,
    fingerprint
  }) as unknown as OmegaWorkerRuntimeAdmission;
}

export function omegaWorkerRuntimeAdmissionToJson(admission: OmegaWorkerRuntimeAdmission): JsonObject {
  return cleanObject({
    ...admission,
    contract: omegaWorkerRuntimeContractToJson(admission.contract),
    session: omegaWorkerRuntimeSessionToJson(admission.session),
    evaluation: omegaWorkerRuntimeSessionEvalToJson(admission.evaluation),
    delegatedAdapterManifest: delegatedWorkerAdapterManifestToJson(admission.delegatedAdapterManifest),
    gates: admission.gates.map((gate) => cleanObject(gate)),
    evidenceRefs: [...admission.evidenceRefs],
    summary: admission.summary
  });
}

export function summarizeOmegaWorkerRuntimeAdmission(admission: OmegaWorkerRuntimeAdmission): JsonObject {
  return cleanObject({
    protocol: admission.protocol,
    admissionId: admission.admissionId,
    runtimeId: admission.runtimeId,
    status: admission.status,
    ready: admission.ready,
    sessionId: admission.session.sessionId,
    evalId: admission.evaluation.evalId,
    evalScore: admission.evaluation.score,
    adapterId: admission.delegatedAdapterManifest.adapterId,
    gates: admission.gates.length,
    failedGates: admission.gates.filter((gate) => gate.status === "failed").length,
    warningGates: admission.gates.filter((gate) => gate.status === "warning").length,
    evidenceRefs: admission.evidenceRefs.length
  });
}

export function isOmegaWorkerRuntimeContract(value: unknown): value is OmegaWorkerRuntimeContract {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL
    && typeof value.runtimeId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.name === "string"
    && typeof value.command === "string"
    && Array.isArray(value.args)
    && Array.isArray(value.eventPrefixes);
}

export function isOmegaWorkerRuntimeSession(value: unknown): value is OmegaWorkerRuntimeSession {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKER_RUNTIME_SESSION_PROTOCOL
    && typeof value.sessionId === "string"
    && typeof value.runtimeId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.status === "string"
    && typeof value.exitCode === "number"
    && Array.isArray(value.commandLine)
    && Array.isArray(value.events)
    && Array.isArray(value.parseErrors);
}

export function isOmegaWorkerRuntimeSessionEval(value: unknown): value is OmegaWorkerRuntimeSessionEval {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKER_RUNTIME_SESSION_EVAL_PROTOCOL
    && typeof value.evalId === "string"
    && typeof value.sessionId === "string"
    && typeof value.runtimeId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.evaluatedAt === "string"
    && typeof value.status === "string"
    && typeof value.score === "number"
    && isJsonObject(value.metrics)
    && Array.isArray(value.findings)
    && Array.isArray(value.evidenceRefs);
}

export function isOmegaWorkerRuntimeAdmission(value: unknown): value is OmegaWorkerRuntimeAdmission {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKER_RUNTIME_ADMISSION_PROTOCOL
    && typeof value.admissionId === "string"
    && typeof value.runtimeId === "string"
    && typeof value.generatedAt === "string"
    && typeof value.status === "string"
    && typeof value.ready === "boolean"
    && typeof value.fingerprint === "string"
    && isJsonObject(value.contract)
    && isJsonObject(value.session)
    && isJsonObject(value.evaluation)
    && isJsonObject(value.delegatedAdapterManifest)
    && Array.isArray(value.gates)
    && Array.isArray(value.evidenceRefs)
    && isJsonObject(value.summary);
}

export function parseOmegaWorkerRuntimeContract(value: unknown): OmegaWorkerRuntimeContract {
  if (!isJsonObject(value)) {
    throw new Error("Worker runtime contract must be an object.");
  }
  if (value.protocol !== undefined && value.protocol !== OMEGA_WORKER_RUNTIME_CONTRACT_PROTOCOL) {
    throw new Error("Unsupported worker runtime contract protocol.");
  }
  return createOmegaWorkerRuntimeContract(cleanObject({
    runtimeId: stringValue(value.runtimeId ?? value.id),
    createdAt: stringValue(value.createdAt),
    name: stringValue(value.name),
    mode: workerRuntimeModeFromValue(stringValue(value.mode)),
    command: requiredText(value.command, "command"),
    args: stringArrayValue(value.args),
    cwd: stringValue(value.cwd),
    taskDelivery: workerRuntimeTaskDeliveryFromValue(stringValue(value.taskDelivery)),
    taskArgFlag: stringValue(value.taskArgFlag),
    eventPrefixes: stringArrayValue(value.eventPrefixes),
    controlFileEnvVar: stringValue(value.controlFileEnvVar),
    envVarRefs: stringArrayValue(value.envVarRefs ?? value.env),
    secretRefs: stringArrayValue(value.secretRefs ?? value.secrets),
    toolRefs: stringArrayValue(value.toolRefs ?? value.tools) as ToolName[] | undefined,
    capabilityRefs: stringArrayValue(value.capabilityRefs ?? value.capabilities) as DelegatedWorkerAdapterCapability[] | undefined,
    supportsStreaming: booleanValue(value.supportsStreaming),
    supportsControlFile: booleanValue(value.supportsControlFile),
    supportsResume: booleanValue(value.supportsResume),
    metadata: isJsonObject(value.metadata) ? value.metadata : undefined
  }) as unknown as CreateOmegaWorkerRuntimeContractInput);
}

export function parseOmegaWorkerRuntimeSession(value: unknown): OmegaWorkerRuntimeSession {
  if (!isOmegaWorkerRuntimeSession(value)) {
    throw new Error("Worker runtime session must be an omega-worker-runtime-session/v0 object.");
  }
  return cleanObject(value) as unknown as OmegaWorkerRuntimeSession;
}

function workerRuntimeCommandLine(contract: OmegaWorkerRuntimeContract, task: string): string[] {
  if (contract.taskDelivery === "args") {
    return [
      contract.command,
      ...contract.args,
      ...(contract.taskArgFlag !== undefined ? [contract.taskArgFlag, task] : [task])
    ];
  }
  return [contract.command, ...contract.args];
}

function workerRuntimeEventLinePayload(
  line: string,
  prefixes: readonly string[]
): { readonly prefix: string; readonly payload: string } | undefined {
  const trimmed = line.trimStart();
  for (const prefix of prefixes) {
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

function workerRuntimeEventFromJson(
  value: JsonObject,
  location: {
    readonly source: "stdout" | "stderr";
    readonly lineNumber: number;
    readonly index: number;
    readonly prefix: string;
  }
): OmegaWorkerRuntimeEvent {
  const kind = workerRuntimeEventKindFromValue(
    stringValue(value.kind ?? value.turnKind ?? value.workerTurnKind ?? value.eventKind)
  );
  const content = workerRuntimeEventContent(value, kind);
  const shape = cleanObject({
    protocol: OMEGA_WORKER_RUNTIME_EVENT_PROTOCOL,
    kind,
    source: location.source,
    index: location.index,
    content,
    lineNumber: location.lineNumber,
    prefix: location.prefix,
    contextRefs: stringListValue(value.contextRefs ?? value.context_refs ?? value.context),
    memoryRefs: stringListValue(value.memoryRefs ?? value.memory_refs ?? value.memories ?? value.memory),
    artifactRefs: stringListValue(value.artifactRefs ?? value.artifact_refs ?? value.artifacts ?? value.artifact),
    evidenceRefs: stringListValue(value.evidenceRefs ?? value.evidence_refs ?? value.evidence ?? value.proofRefs ?? value.proof_refs),
    traceRefs: stringListValue(value.traceRefs ?? value.trace_refs ?? value.traces ?? value.trace),
    metadata: cleanObject({
      ...(isJsonObject(value.metadata) ? value.metadata : {}),
      workerRuntimeEventProtocol: OMEGA_WORKER_RUNTIME_EVENT_PROTOCOL,
      workerRuntimeEventSource: location.source,
      workerRuntimeEventLineNumber: location.lineNumber,
      workerRuntimeEventIndex: location.index,
      workerRuntimeEventPrefix: location.prefix
    })
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    eventId: `worker-runtime-event-${fingerprint.slice(0, 16)}`
  }) as unknown as OmegaWorkerRuntimeEvent;
}

function workerRuntimeEventKindFromValue(value: string | undefined): OmegaWorkerRuntimeEventKind {
  const normalized = value?.trim().toLowerCase().replace(/-/g, "_");
  const allowed: readonly OmegaWorkerRuntimeEventKind[] = [
    "delegation",
    "progress",
    "question",
    "answer",
    "result",
    "review",
    "control",
    "artifact",
    "eval",
    "event"
  ];
  return allowed.find((item) => item === normalized) ?? "event";
}

function workerRuntimeEventContent(value: JsonObject, kind: OmegaWorkerRuntimeEventKind): JsonValue {
  const raw = value.content ?? value.message ?? value.summary;
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw;
  }
  if (raw !== undefined) {
    return jsonValue(raw);
  }
  return `Worker runtime emitted ${kind}.`;
}

function workerRuntimeSessionSummary(
  status: OmegaWorkerRuntimeStatus,
  runtimeId: string,
  exitCode: number,
  events: number,
  parseErrors: number
): string {
  return `${status}: worker runtime ${runtimeId} exited with code ${exitCode}; parsed ${events} event${events === 1 ? "" : "s"} and ${parseErrors} parse error${parseErrors === 1 ? "" : "s"}.`;
}

function workerRuntimeModeFromValue(value: string | undefined): OmegaWorkerRuntimeMode | undefined {
  if (value === "stdio_process" || value === "interactive_terminal" || value === "server_bridge" || value === "custom") {
    return value;
  }
  return undefined;
}

function workerRuntimeTaskDeliveryFromValue(value: string | undefined): OmegaWorkerRuntimeTaskDelivery | undefined {
  if (value === "stdin" || value === "args" || value === "none") {
    return value;
  }
  return undefined;
}

function workerRuntimeSessionEvalMetrics(session: OmegaWorkerRuntimeSession): OmegaWorkerRuntimeSessionEvalMetrics {
  const eventsWithEvidence = session.events.filter((event) =>
    event.evidenceRefs.length > 0 || event.traceRefs.length > 0 || event.artifactRefs.length > 0
  ).length;
  const eventsWithArtifacts = session.events.filter((event) => event.artifactRefs.length > 0 || event.kind === "artifact").length;
  const resultEvents = session.events.filter((event) => event.kind === "result").length;
  const artifactEvents = session.events.filter((event) => event.kind === "artifact").length;
  const questionEvents = session.events.filter((event) => event.kind === "question").length;
  const controlAnswers = (session.controlRecords ?? []).filter((record) => record.kind === "answer").length;
  return {
    events: session.events.length,
    progressEvents: session.events.filter((event) => event.kind === "progress").length,
    questionEvents,
    resultEvents,
    artifactEvents,
    evalEvents: session.events.filter((event) => event.kind === "eval").length,
    controlAnswers,
    eventsWithEvidence,
    eventsWithArtifacts,
    parseErrors: session.parseErrors.length,
    stdoutBytes: session.stdoutBytes,
    stderrBytes: session.stderrBytes,
    exitCode: session.exitCode,
    structuredEventCoverageRate: session.events.length > 0 ? 1 : 0,
    evidenceCoverageRate: session.events.length === 0 ? 0 : ratio(eventsWithEvidence, session.events.length),
    artifactCoverageRate: session.events.length === 0 ? 0 : ratio(eventsWithArtifacts, session.events.length),
    parseCleanRate: session.parseErrors.length === 0 ? 1 : 0,
    completionRate: session.status === "succeeded" && resultEvents > 0 ? 1 : session.status === "succeeded" ? 0.7 : 0,
    answeredQuestionRate: questionEvents === 0 ? 1 : ratio(Math.min(controlAnswers, questionEvents), questionEvents)
  };
}

function workerRuntimeSessionEvalScore(metrics: OmegaWorkerRuntimeSessionEvalMetrics): number {
  const score =
    metrics.completionRate * 0.35 +
    metrics.structuredEventCoverageRate * 0.2 +
    metrics.evidenceCoverageRate * 0.15 +
    metrics.parseCleanRate * 0.15 +
    (metrics.resultEvents > 0 ? 0.1 : 0) +
    (metrics.artifactEvents > 0 || metrics.eventsWithArtifacts > 0 ? 0.05 : 0);
  return roundScore(score);
}

function workerRuntimeSessionEvalFindings(
  session: OmegaWorkerRuntimeSession,
  metrics: OmegaWorkerRuntimeSessionEvalMetrics,
  score: number,
  options: EvaluateOmegaWorkerRuntimeSessionOptions,
  evidenceRefs: readonly string[]
): OmegaWorkerRuntimeSessionEvalFinding[] {
  const findings: OmegaWorkerRuntimeSessionEvalFinding[] = [];
  const sessionRef = `omega://worker-runtime-sessions/${session.sessionId}`;
  if (session.status !== "succeeded") {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_session_not_succeeded",
      "blocking",
      "status",
      `Worker runtime session ended with status ${session.status}.`,
      [sessionRef],
      { status: session.status, exitCode: session.exitCode }
    ));
  }
  if (metrics.events === 0) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_no_structured_events",
      "blocking",
      "events",
      "Worker runtime emitted no structured Omega events.",
      [sessionRef]
    ));
  }
  if ((options.requireResultEvent ?? true) && metrics.resultEvents === 0) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_missing_result_event",
      "warning",
      "resultEvents",
      "Worker runtime did not emit a result event.",
      [sessionRef]
    ));
  }
  if (options.requireArtifactEvent === true && metrics.artifactEvents === 0 && metrics.eventsWithArtifacts === 0) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_missing_artifact_event",
      "warning",
      "artifactEvents",
      "Worker runtime did not emit an artifact event or artifact reference.",
      [sessionRef]
    ));
  }
  if (options.requireControlAnswer === true && metrics.controlAnswers === 0) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_missing_control_answer",
      "blocking",
      "controlAnswers",
      "Worker runtime did not consume a supervisor control answer.",
      [sessionRef],
      cleanObject({
        controlFilePath: session.controlFilePath
      })
    ));
  }
  if (options.requireAnsweredQuestions === true && metrics.questionEvents > 0 && metrics.answeredQuestionRate < 1) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_unanswered_questions",
      "blocking",
      "answeredQuestionRate",
      `Worker runtime answered ${(metrics.answeredQuestionRate * 100).toFixed(1)}% of emitted question events.`,
      [
        sessionRef,
        ...session.events.filter((event) => event.kind === "question").map((event) => `omega://worker-runtime-events/${event.eventId}`)
      ],
      {
        questionEvents: metrics.questionEvents,
        controlAnswers: metrics.controlAnswers,
        answeredQuestionRate: metrics.answeredQuestionRate
      }
    ));
  }
  if (metrics.parseErrors > 0) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_event_parse_errors",
      "blocking",
      "parseErrors",
      `${metrics.parseErrors} structured worker event line${metrics.parseErrors === 1 ? "" : "s"} failed to parse.`,
      [sessionRef],
      { parseErrors: metrics.parseErrors }
    ));
  }
  if ((options.requireEvidence ?? true) && metrics.events > 0 && metrics.evidenceCoverageRate < 1) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_event_evidence_incomplete",
      metrics.evidenceCoverageRate < 0.5 ? "blocking" : "warning",
      "evidenceCoverageRate",
      `Structured event evidence coverage is ${(metrics.evidenceCoverageRate * 100).toFixed(1)}%.`,
      evidenceRefs
    ));
  }
  const minimumScore = options.minimumScore ?? 0.9;
  if (score < minimumScore) {
    findings.push(workerRuntimeSessionEvalFinding(
      "worker_runtime_score_below_minimum",
      score < Math.max(0, minimumScore - 0.15) ? "blocking" : "warning",
      "score",
      `Worker runtime session score ${score.toFixed(3)} is below required minimum ${minimumScore.toFixed(3)}.`,
      [sessionRef],
      { score, minimumScore }
    ));
  }
  return findings;
}

function workerRuntimeSessionEvalStatus(
  score: number,
  findings: readonly OmegaWorkerRuntimeSessionEvalFinding[],
  minimumScore: number
): OmegaWorkerRuntimeSessionEvalStatus {
  if (findings.some((finding) => finding.severity === "blocking")) {
    return "failed";
  }
  if (findings.some((finding) => finding.severity === "warning") || score < minimumScore) {
    return "warning";
  }
  return "passed";
}

function workerRuntimeSessionEvalFinding(
  id: string,
  severity: OmegaWorkerRuntimeSessionEvalFindingSeverity,
  metric: string,
  summary: string,
  evidenceRefs: readonly string[],
  metadata?: JsonObject
): OmegaWorkerRuntimeSessionEvalFinding {
  return cleanObject({
    id,
    severity,
    metric,
    summary,
    evidenceRefs: uniqueStrings(evidenceRefs),
    metadata
  }) as unknown as OmegaWorkerRuntimeSessionEvalFinding;
}

function workerRuntimeAdmissionGates(
  contract: OmegaWorkerRuntimeContract,
  session: OmegaWorkerRuntimeSession,
  evaluation: OmegaWorkerRuntimeSessionEval,
  delegatedAdapterManifest: OmegaDelegatedWorkerAdapterManifest,
  evidenceRefs: readonly string[]
): OmegaWorkerRuntimeAdmissionGate[] {
  const gates: OmegaWorkerRuntimeAdmissionGate[] = [];
  gates.push(workerRuntimeAdmissionGate(
    "contract_session_lineage",
    session.runtimeId === contract.runtimeId && session.runtimeFingerprint === contract.fingerprint ? "passed" : "failed",
    session.runtimeId === contract.runtimeId && session.runtimeFingerprint === contract.fingerprint
      ? "Runtime session lineage matches the worker runtime contract."
      : "Runtime session lineage does not match the worker runtime contract.",
    evidenceRefs,
    {
      contractRuntimeId: contract.runtimeId,
      sessionRuntimeId: session.runtimeId,
      contractFingerprint: contract.fingerprint,
      sessionRuntimeFingerprint: session.runtimeFingerprint
    }
  ));
  gates.push(workerRuntimeAdmissionGate(
    "session_eval_lineage",
    evaluation.sessionId === session.sessionId && evaluation.runtimeId === session.runtimeId && evaluation.runtimeFingerprint === session.runtimeFingerprint ? "passed" : "failed",
    evaluation.sessionId === session.sessionId && evaluation.runtimeId === session.runtimeId
      ? "Runtime eval lineage matches the runtime session."
      : "Runtime eval lineage does not match the runtime session.",
    evidenceRefs,
    {
      sessionId: session.sessionId,
      evalSessionId: evaluation.sessionId,
      sessionRuntimeId: session.runtimeId,
      evalRuntimeId: evaluation.runtimeId
    }
  ));
  gates.push(workerRuntimeAdmissionGate(
    "session_eval_status",
    evaluation.status === "passed" ? "passed" : evaluation.status === "warning" ? "warning" : "failed",
    evaluation.status === "passed"
      ? `Runtime session eval passed with score ${evaluation.score.toFixed(3)}.`
      : `Runtime session eval status is ${evaluation.status} with score ${evaluation.score.toFixed(3)}.`,
    evaluation.evidenceRefs,
    {
      evalId: evaluation.evalId,
      score: evaluation.score,
      status: evaluation.status,
      findings: evaluation.findings.length
    }
  ));
  const adapterRuntimeId = stringValue(delegatedAdapterManifest.metadata?.runtimeId);
  const adapterFingerprint = stringValue(delegatedAdapterManifest.metadata?.runtimeFingerprint);
  const adapterMatches = delegatedAdapterManifest.command === contract.command
    && adapterRuntimeId === contract.runtimeId
    && adapterFingerprint === contract.fingerprint;
  gates.push(workerRuntimeAdmissionGate(
    "delegated_adapter_lowering",
    adapterMatches ? "passed" : "failed",
    adapterMatches
      ? "Delegated-worker adapter manifest preserves runtime command and lineage."
      : "Delegated-worker adapter manifest does not preserve runtime command and lineage.",
    evidenceRefs,
    {
      adapterId: delegatedAdapterManifest.adapterId,
      adapterCommand: delegatedAdapterManifest.command,
      contractCommand: contract.command,
      ...(adapterRuntimeId !== undefined ? { adapterRuntimeId } : {}),
      ...(adapterFingerprint !== undefined ? { adapterFingerprint } : {})
    }
  ));
  const evidenceReady = evidenceRefs.length > 0 && evaluation.evidenceRefs.length > 0;
  gates.push(workerRuntimeAdmissionGate(
    "admission_evidence_chain",
    evidenceReady ? "passed" : "warning",
    evidenceReady
      ? "Admission has linked contract, session, eval, event, and adapter evidence refs."
      : "Admission evidence chain is sparse; attach runtime session and eval evidence before broad use.",
    evidenceRefs,
    {
      evidenceRefs: evidenceRefs.length,
      evalEvidenceRefs: evaluation.evidenceRefs.length
    }
  ));
  return gates;
}

function workerRuntimeAdmissionStatus(
  gates: readonly OmegaWorkerRuntimeAdmissionGate[]
): OmegaWorkerRuntimeAdmissionStatus {
  if (gates.some((gate) => gate.status === "failed")) {
    return "failed";
  }
  if (gates.some((gate) => gate.status === "warning")) {
    return "warning";
  }
  return "passed";
}

function workerRuntimeAdmissionGate(
  id: string,
  status: OmegaWorkerRuntimeAdmissionGateStatus,
  summary: string,
  evidenceRefs: readonly string[],
  metadata?: JsonObject
): OmegaWorkerRuntimeAdmissionGate {
  return cleanObject({
    id,
    status,
    summary,
    evidenceRefs: uniqueStrings(evidenceRefs),
    metadata
  }) as unknown as OmegaWorkerRuntimeAdmissionGate;
}

function ratio(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 0;
  }
  return roundScore(Math.max(0, Math.min(1, numerator / denominator)));
}

function roundScore(value: number): number {
  return Math.max(0, Math.min(1, Number(value.toFixed(6))));
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(sortJson(value))).digest("hex");
}

function sortJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => sortJson(item));
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortJson(item as JsonValue)])
    );
  }
  return value;
}

function cleanObject<T = JsonObject>(value: unknown): T {
  return JSON.parse(JSON.stringify(value, (_key, item) => item === undefined ? undefined : item)) as T;
}

function jsonValue(value: unknown): JsonValue {
  return cleanObject(value) as unknown as JsonValue;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredText(value: unknown, field: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    throw new Error(`Worker runtime ${field} is required.`);
  }
  return text;
}

function optionalText(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
}

function stringValue(value: unknown): string | undefined {
  return optionalText(value);
}

function stringArrayValue(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return stringListValue(value);
}

function stringListValue(value: unknown): string[] {
  if (typeof value === "string") {
    return [value].map((item) => item.trim()).filter(Boolean);
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function preview(value: string, limit = DEFAULT_PREVIEW_CHARS): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}...`;
}

function pathBasename(command: string): string {
  const normalized = command.replace(/\\/g, "/");
  return normalized.split("/").filter(Boolean).pop() ?? command;
}

function sanitizeId(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "") || "worker-runtime";
}
