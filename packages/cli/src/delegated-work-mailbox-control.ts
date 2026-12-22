import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { LocalSandbox, type AgentMailboxDelivery, type AgentMailboxSession, type JsonObject, type JsonValue } from "@omega/core";
import { agentMailboxReference } from "./agent-mailbox-command.js";
import {
  DELEGATED_WORK_MAILBOX_WORKER_EVENT_SETTLE_MS,
  delegatedWorkMailboxWorkerEventRefs,
  type DelegatedWorkMailboxWorkerEvent
} from "./delegated-work-mailbox-events.js";

export const OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL = "omega-worker-control-channel/v0" as const;
export const OMEGA_WORKER_CONTROL_RESPONDER_PROFILE_PROTOCOL = "omega-worker-control-responder-profile/v0" as const;

export interface DelegatedWorkMailboxWorkerControlAnswerResult {
  readonly content: JsonValue;
  readonly source: "static" | "json" | "file" | "command";
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly contextRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly metadata: JsonObject;
}

export interface DelegatedWorkMailboxWorkerControlAnswerCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly source: "cli" | "profile";
  readonly responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile;
}

export interface DelegatedWorkMailboxWorkerControlResponderProfile {
  readonly protocol: typeof OMEGA_WORKER_CONTROL_RESPONDER_PROFILE_PROTOCOL;
  readonly id?: string;
  readonly profilePath?: string;
  readonly answerCommand?: Omit<DelegatedWorkMailboxWorkerControlAnswerCommand, "source" | "responderProfile">;
  readonly controlFile?: string;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly contextRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly metadata: JsonObject;
}

export function delegatedWorkMailboxWorkerControlFilePath(
  args: string[],
  cwd: string,
  delivery: AgentMailboxDelivery,
  responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile
): string | undefined {
  const explicit = valueAfter(args, "--worker-control-file");
  if (explicit !== undefined) {
    return path.isAbsolute(explicit) ? explicit : path.resolve(cwd, explicit);
  }
  if (responderProfile?.controlFile !== undefined) {
    return path.isAbsolute(responderProfile.controlFile) ? responderProfile.controlFile : path.resolve(cwd, responderProfile.controlFile);
  }
  if (
    delegatedWorkMailboxHasWorkerControlResponder(args, responderProfile) ||
    delegatedWorkMailboxShouldPollHostedWorkerControl(args) ||
    delegatedWorkMailboxShouldStreamHostedWorkerControl(args)
  ) {
    return path.resolve(cwd, ".omega", "worker-control", `${sanitizeCliId(delivery.id)}.jsonl`);
  }
  return undefined;
}

export function delegatedWorkMailboxShouldStreamHostedWorkerControl(args: string[]): boolean {
  return hasFlag(args, "--worker-control-stream-server") ||
    hasFlag(args, "--worker-control-stream-hosted") ||
    hasFlag(args, "--hosted-worker-control-stream");
}

export function delegatedWorkMailboxShouldPollHostedWorkerControl(args: string[]): boolean {
  return hasFlag(args, "--worker-control-poll-server") ||
    hasFlag(args, "--worker-control-poll-hosted") ||
    hasFlag(args, "--worker-control-poll") ||
    hasFlag(args, "--hosted-worker-control");
}

export function delegatedWorkMailboxHostedWorkerControlPollMs(args: string[]): number {
  return Math.max(0, optionalInt(args, "--worker-control-poll-ms") ?? 250);
}

export function delegatedWorkMailboxHostedWorkerControlTimeoutMs(args: string[]): number {
  return Math.max(0, optionalInt(args, "--worker-control-poll-timeout-ms") ?? 30_000);
}

/** The limit for a finished worker's last events. Waiting for a hosted answer is part of delivering a question, so it adds that wait. */
export function delegatedWorkMailboxWorkerEventSettleMs(args: string[]): number {
  const waitsForAnswer = delegatedWorkMailboxShouldPollHostedWorkerControl(args) || delegatedWorkMailboxShouldStreamHostedWorkerControl(args);
  return DELEGATED_WORK_MAILBOX_WORKER_EVENT_SETTLE_MS + (waitsForAnswer ? delegatedWorkMailboxHostedWorkerControlTimeoutMs(args) : 0);
}

export function delegatedWorkMailboxHasWorkerControlResponder(
  args: string[],
  responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile
): boolean {
  return delegatedWorkMailboxWorkerControlAnswerRaw(args) !== undefined ||
    delegatedWorkMailboxWorkerControlAnswerCommandFromArgs(args) !== undefined ||
    responderProfile?.answerCommand !== undefined;
}

export function delegatedWorkMailboxWorkerControlEnv(controlFilePath: string | undefined): Record<string, string> | undefined {
  if (controlFilePath === undefined) {
    return undefined;
  }
  return {
    OMEGA_WORKER_CONTROL_FILE: controlFilePath,
    OMEGA_WORKER_CONTROL_PROTOCOL: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL
  };
}

export async function delegatedWorkMailboxWorkerControlAnswer(input: {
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
}): Promise<DelegatedWorkMailboxWorkerControlAnswerResult | undefined> {
  const command = delegatedWorkMailboxWorkerControlAnswerCommand(input.args, input.responderProfile);
  if (command !== undefined) {
    return delegatedWorkMailboxWorkerControlAnswerFromCommand(input, command);
  }
  const raw = delegatedWorkMailboxWorkerControlAnswerRaw(input.args);
  if (raw === undefined) {
    return undefined;
  }
  if (raw.kind === "json") {
    const parsed = JSON.parse(raw.value) as unknown;
    return delegatedWorkMailboxWorkerControlAnswerResultFromValue(parsed, "json");
  }
  if (raw.kind === "file") {
    return {
      content: await readFile(raw.value, "utf8"),
      source: "file",
      evidenceRefs: [],
      artifactRefs: [raw.value],
      contextRefs: [],
      memoryRefs: [],
      traceRefs: [],
      metadata: { workerControlAnswerFile: raw.value }
    };
  }
  return {
    content: raw.value,
    source: "static",
    evidenceRefs: [],
    artifactRefs: [],
    contextRefs: [],
    memoryRefs: [],
    traceRefs: [],
    metadata: {}
  };
}

export function delegatedWorkMailboxWorkerControlAnswerRaw(args: string[]): { readonly kind: "text" | "json" | "file"; readonly value: string } | undefined {
  const json = valueAfter(args, "--worker-control-answer-json") ?? valueAfter(args, "--worker-question-answer-json");
  if (json !== undefined) {
    return { kind: "json", value: json };
  }
  const text = valueAfter(args, "--worker-control-answer") ?? valueAfter(args, "--worker-question-answer");
  if (text !== undefined) {
    return { kind: "text", value: text };
  }
  const file = valueAfter(args, "--worker-control-answer-file") ?? valueAfter(args, "--worker-question-answer-file");
  if (file !== undefined) {
    return { kind: "file", value: file };
  }
  return undefined;
}

export async function delegatedWorkMailboxWorkerControlResponderProfile(
  args: string[],
  cwd: string
): Promise<DelegatedWorkMailboxWorkerControlResponderProfile | undefined> {
  const inline = valueAfter(args, "--worker-control-responder-json") ?? valueAfter(args, "--worker-question-responder-json");
  const file = valueAfter(args, "--worker-control-responder-file") ??
    valueAfter(args, "--worker-control-responder") ??
    valueAfter(args, "--worker-question-responder-file") ??
    valueAfter(args, "--worker-question-responder");
  if (inline === undefined && file === undefined) {
    return undefined;
  }
  if (inline !== undefined && file !== undefined) {
    throw new Error("Use either --worker-control-responder-json or --worker-control-responder-file, not both.");
  }
  if (inline !== undefined) {
    const parsed = JSON.parse(inline) as unknown;
    if (!isJsonObject(parsed)) {
      throw new Error("--worker-control-responder-json must be a JSON object.");
    }
    return delegatedWorkMailboxWorkerControlResponderProfileFromValue(parsed, undefined);
  }
  const profilePath = path.isAbsolute(file!) ? file! : path.resolve(cwd, file!);
  const parsed = JSON.parse(await readFile(profilePath, "utf8")) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`Worker control responder profile must contain a JSON object: ${profilePath}`);
  }
  return delegatedWorkMailboxWorkerControlResponderProfileFromValue(parsed, profilePath);
}

export function delegatedWorkMailboxWorkerControlResponderProfileFromValue(
  value: JsonObject,
  profilePath: string | undefined
): DelegatedWorkMailboxWorkerControlResponderProfile {
  const protocol = stringValue(value.protocol) ?? OMEGA_WORKER_CONTROL_RESPONDER_PROFILE_PROTOCOL;
  if (protocol !== OMEGA_WORKER_CONTROL_RESPONDER_PROFILE_PROTOCOL) {
    throw new Error(`Unsupported worker control responder profile protocol: ${protocol}`);
  }
  const answerCommand = delegatedWorkMailboxWorkerControlResponderProfileCommand(value);
  const controlFile = stringValue(value.controlFile ?? value.control_file);
  return {
    protocol,
    ...(stringValue(value.id) !== undefined ? { id: stringValue(value.id)! } : {}),
    ...(profilePath !== undefined ? { profilePath } : {}),
    ...(answerCommand !== undefined ? { answerCommand } : {}),
    ...(controlFile !== undefined ? { controlFile } : {}),
    evidenceRefs: delegatedWorkMailboxWorkerEventRefs(value, "evidenceRefs", "evidence_refs", "evidence", "proofRefs", "proof_refs"),
    artifactRefs: delegatedWorkMailboxWorkerEventRefs(value, "artifactRefs", "artifact_refs", "artifacts", "artifact"),
    contextRefs: delegatedWorkMailboxWorkerEventRefs(value, "contextRefs", "context_refs", "context"),
    memoryRefs: delegatedWorkMailboxWorkerEventRefs(value, "memoryRefs", "memory_refs", "memories", "memory"),
    traceRefs: delegatedWorkMailboxWorkerEventRefs(value, "traceRefs", "trace_refs", "traces", "trace"),
    metadata: isJsonObject(value.metadata) ? value.metadata : {}
  };
}

export function delegatedWorkMailboxWorkerControlResponderProfileSummary(
  profile: DelegatedWorkMailboxWorkerControlResponderProfile
): JsonObject {
  return cleanJson({
    protocol: profile.protocol,
    ...(profile.id !== undefined ? { id: profile.id } : {}),
    ...(profile.profilePath !== undefined ? { profilePath: profile.profilePath } : {}),
    evidenceRefs: profile.evidenceRefs,
    artifactRefs: profile.artifactRefs,
    contextRefs: profile.contextRefs,
    memoryRefs: profile.memoryRefs,
    traceRefs: profile.traceRefs,
    metadata: profile.metadata
  });
}

export function delegatedWorkMailboxWorkerControlResponderProfileMetadata(
  profile: DelegatedWorkMailboxWorkerControlResponderProfile
): JsonObject {
  return cleanJson({
    ...profile.metadata,
    workerControlResponderProtocol: profile.protocol,
    ...(profile.id !== undefined ? { workerControlResponderId: profile.id } : {}),
    ...(profile.profilePath !== undefined ? { workerControlResponderFile: profile.profilePath } : {})
  });
}

export function delegatedWorkMailboxWorkerControlAnswerCommandFromArgs(args: string[]): DelegatedWorkMailboxWorkerControlAnswerCommand | undefined {
  const command = valueAfter(args, "--worker-control-answer-command") ?? valueAfter(args, "--worker-question-answer-command");
  if (command === undefined) {
    return undefined;
  }
  const cwd = valueAfter(args, "--worker-control-answer-cwd") ?? valueAfter(args, "--worker-question-answer-cwd");
  const timeoutMs = optionalInt(args, "--worker-control-answer-timeout-ms") ?? optionalInt(args, "--worker-question-answer-timeout-ms");
  return {
    command,
    args: [
      ...valuesAfter(args, "--worker-control-answer-arg"),
      ...valuesAfter(args, "--worker-question-answer-arg")
    ],
    ...(cwd !== undefined ? { cwd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    source: "cli"
  };
}

export function delegatedWorkMailboxWorkerControlAnswerCommand(
  args: string[],
  responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile
): DelegatedWorkMailboxWorkerControlAnswerCommand | undefined {
  const fromArgs = delegatedWorkMailboxWorkerControlAnswerCommandFromArgs(args);
  if (fromArgs !== undefined) {
    return fromArgs;
  }
  if (responderProfile?.answerCommand === undefined) {
    return undefined;
  }
  return {
    ...responderProfile.answerCommand,
    source: "profile",
    responderProfile
  };
}

export async function delegatedWorkMailboxWorkerControlAnswerFromCommand(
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
  },
  command: DelegatedWorkMailboxWorkerControlAnswerCommand
): Promise<DelegatedWorkMailboxWorkerControlAnswerResult> {
  const supervisorId = valueAfter(input.args, "--interactive-supervisor") ??
    valueAfter(input.args, "--interactive-supervisor-id") ??
    input.delivery.message.from.id;
  const supervisorKind = valueAfter(input.args, "--interactive-supervisor-kind") ?? input.delivery.message.from.kind;
  const commandCwd = path.resolve(command.cwd ?? input.cwd);
  const payload = cleanJson({
    protocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
    kind: "question",
    mailboxSessionId: input.session.id,
    mailboxDeliveryId: input.delivery.id,
    workerQuestionEventIndex: input.workerEvent.index,
    workerQuestionDeliveryId: input.workerEventDelivery.id,
    question: {
      kind: input.workerEvent.kind,
      content: input.workerEvent.content,
      evidenceRefs: input.workerEvent.evidenceRefs,
      artifactRefs: input.workerEvent.artifactRefs,
      contextRefs: input.workerEvent.contextRefs,
      memoryRefs: input.workerEvent.memoryRefs,
      traceRefs: input.workerEvent.traceRefs,
      metadata: input.workerEvent.metadata
    },
    from: agentMailboxReference(input.claimerId, input.claimerKind),
    to: agentMailboxReference(supervisorId, supervisorKind),
    ...(command.responderProfile !== undefined ? { responderProfile: delegatedWorkMailboxWorkerControlResponderProfileSummary(command.responderProfile) } : {}),
    ...(input.controlFilePath !== undefined ? { workerControlFile: input.controlFilePath } : {}),
    ...(input.recordId !== undefined ? { delegatedWorkRecordId: input.recordId } : {}),
    ...(input.liveSubagentSessionId !== undefined ? { subagentSessionId: input.liveSubagentSessionId } : {}),
    ...(input.transport !== undefined ? { transport: input.transport } : {})
  });
  const result = await new LocalSandbox({ mode: "local", root: commandCwd, inheritEnv: true }).run({ // the worker is the user's program: it keeps the user's environment
    command: command.command,
    args: [...command.args],
    cwd: ".",
    timeoutMs: Math.min(command.timeoutMs ?? WORKER_CONTROL_ANSWER_COMMAND_TIMEOUT_MS, 2_147_483_647), // a longer timer would fire at once
    stdin: `${JSON.stringify(payload)}\n`
  });
  if (result.timedOut && result.exitCode !== 0) { // one that ends with 0 when it is stopped has given its answer
    throw new Error(`Worker control answer command did not finish within ${delegatedWorkMailboxWorkerControlAnswerCommandMs(input.args, input.responderProfile) / 1000} s.`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Worker control answer command failed with exit ${result.exitCode}: ${result.stderr || result.stdout}`);
  }
  const parsed = delegatedWorkMailboxWorkerControlAnswerCommandOutput(result.stdout);
  const answer = delegatedWorkMailboxWorkerControlAnswerResultFromValue(parsed, "command");
  return {
    ...answer,
    evidenceRefs: uniqueStrings([
      ...(command.responderProfile?.evidenceRefs ?? []),
      ...answer.evidenceRefs
    ]),
    artifactRefs: uniqueStrings([
      ...(command.responderProfile?.artifactRefs ?? []),
      ...answer.artifactRefs
    ]),
    contextRefs: uniqueStrings([
      ...(command.responderProfile?.contextRefs ?? []),
      ...answer.contextRefs
    ]),
    memoryRefs: uniqueStrings([
      ...(command.responderProfile?.memoryRefs ?? []),
      ...answer.memoryRefs
    ]),
    traceRefs: uniqueStrings([
      ...(command.responderProfile?.traceRefs ?? []),
      ...answer.traceRefs
    ]),
    metadata: cleanJson({
      ...answer.metadata,
      ...(command.responderProfile !== undefined ? delegatedWorkMailboxWorkerControlResponderProfileMetadata(command.responderProfile) : {}),
      workerControlAnswerCommand: command.command,
      workerControlAnswerCommandArgs: [...command.args],
      workerControlAnswerCommandCwd: commandCwd,
      workerControlAnswerCommandSource: command.source,
      workerControlAnswerExitCode: result.exitCode,
      workerControlAnswerStdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
      workerControlAnswerStderrBytes: Buffer.byteLength(result.stderr, "utf8")
    })
  };
}

export function delegatedWorkMailboxWorkerControlAnswerCommandOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return "";
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

export function delegatedWorkMailboxWorkerControlAnswerResultFromValue(
  value: unknown,
  source: DelegatedWorkMailboxWorkerControlAnswerResult["source"]
): DelegatedWorkMailboxWorkerControlAnswerResult {
  if (isJsonObject(value)) {
    return {
      content: value.content ?? value.answer ?? value.message ?? "",
      source,
      evidenceRefs: delegatedWorkMailboxWorkerEventRefs(value, "evidenceRefs", "evidence_refs", "evidence", "proofRefs", "proof_refs"),
      artifactRefs: delegatedWorkMailboxWorkerEventRefs(value, "artifactRefs", "artifact_refs", "artifacts", "artifact"),
      contextRefs: delegatedWorkMailboxWorkerEventRefs(value, "contextRefs", "context_refs", "context"),
      memoryRefs: delegatedWorkMailboxWorkerEventRefs(value, "memoryRefs", "memory_refs", "memories", "memory"),
      traceRefs: delegatedWorkMailboxWorkerEventRefs(value, "traceRefs", "trace_refs", "traces", "trace"),
      metadata: isJsonObject(value.metadata) ? value.metadata : {}
    };
  }
  return {
    content: jsonValue(value),
    source,
    evidenceRefs: [],
    artifactRefs: [],
    contextRefs: [],
    memoryRefs: [],
    traceRefs: [],
    metadata: {}
  };
}

export async function delegatedWorkMailboxAppendWorkerControlRecord(input: {
  readonly path: string;
  readonly session: AgentMailboxSession;
  readonly delivery: AgentMailboxDelivery;
  readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
  readonly workerEventDelivery: AgentMailboxDelivery;
  readonly answerDelivery: AgentMailboxDelivery;
  readonly answer: JsonValue;
  readonly supervisorId: string;
  readonly supervisorKind?: string;
  readonly workerId: string;
  readonly workerKind: string;
  readonly recordId?: string;
  readonly subagentSessionId?: string;
  readonly transport?: "server";
}): Promise<void> {
  await mkdir(path.dirname(input.path), { recursive: true });
  await appendFile(input.path, `${JSON.stringify(cleanJson({
    protocol: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
    kind: "answer",
    at: new Date().toISOString(),
    content: input.answer,
    mailboxSessionId: input.session.id,
    mailboxDeliveryId: input.delivery.id,
    workerQuestionEventIndex: input.workerEvent.index,
    workerQuestionDeliveryId: input.workerEventDelivery.id,
    answerDeliveryId: input.answerDelivery.id,
    from: agentMailboxReference(input.supervisorId, input.supervisorKind),
    to: agentMailboxReference(input.workerId, input.workerKind),
    ...(input.recordId !== undefined ? { delegatedWorkRecordId: input.recordId } : {}),
    ...(input.subagentSessionId !== undefined ? { subagentSessionId: input.subagentSessionId } : {}),
    ...(input.transport !== undefined ? { transport: input.transport } : {})
  }))}\n`, { encoding: "utf8", mode: 0o600 });
}

function delegatedWorkMailboxWorkerControlResponderProfileCommand(
  value: JsonObject
): DelegatedWorkMailboxWorkerControlResponderProfile["answerCommand"] | undefined {
  const candidate = value.answerCommand ?? value.answer_command ?? value.command;
  const topLevelCwd = stringValue(value.cwd);
  const topLevelTimeoutMs = delegatedWorkMailboxWorkerControlResponderTimeoutMs(value.timeoutMs ?? value.timeout_ms);
  if (isJsonObject(candidate)) {
    const command = stringValue(candidate.command) ??
      stringValue(candidate.executable) ??
      stringValue(candidate.path);
    if (command === undefined) {
      throw new Error("Worker control responder profile answerCommand object requires command, executable, or path.");
    }
    const cwd = stringValue(candidate.cwd) ?? topLevelCwd;
    const timeoutMs = delegatedWorkMailboxWorkerControlResponderTimeoutMs(candidate.timeoutMs ?? candidate.timeout_ms) ?? topLevelTimeoutMs;
    return {
      command,
      args: stringList(candidate.args ?? candidate.answerArgs ?? candidate.answer_args),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    };
  }
  const command = stringValue(candidate);
  if (candidate !== undefined && command === undefined) {
    throw new Error("Worker control responder profile answerCommand must be a string or object.");
  }
  if (command === undefined) {
    return undefined;
  }
  return {
    command,
    args: stringList(value.answerArgs ?? value.answer_args ?? value.args),
    ...(topLevelCwd !== undefined ? { cwd: topLevelCwd } : {}),
    ...(topLevelTimeoutMs !== undefined ? { timeoutMs: topLevelTimeoutMs } : {})
  };
}

function delegatedWorkMailboxWorkerControlResponderTimeoutMs(value: JsonValue | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : undefined;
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

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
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

function cleanJson(value: Record<string, unknown>): JsonObject {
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

function sanitizeCliId(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "id";
}

const WORKER_CONTROL_ANSWER_COMMAND_TIMEOUT_MS = 10_000;

/** How long the command that answers a worker's question may run: 0 when there is none, Infinity when it has no deadline. */
export function delegatedWorkMailboxWorkerControlAnswerCommandMs(
  args: string[],
  responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile
): number {
  const command = delegatedWorkMailboxWorkerControlAnswerCommand(args, responderProfile);
  if (command === undefined) return 0;
  const timeoutMs = command.timeoutMs ?? WORKER_CONTROL_ANSWER_COMMAND_TIMEOUT_MS;
  if (timeoutMs === 0) return Number.POSITIVE_INFINITY;
  return timeoutMs > 0 ? timeoutMs : 30_000; // a sandbox runs a command with an unusable deadline for its own 30 s
}
