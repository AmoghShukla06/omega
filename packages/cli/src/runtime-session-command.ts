import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, JsonValue } from "@omega/core";
import {
  getServerJson as getOmegaServerJson,
  postServerJson as postOmegaServerJson,
  type OmegaCliServerAuth
} from "./omega-server-client.js";

export interface RuntimeSessionCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly fetch?: typeof fetch;
}

type ServerAuth = OmegaCliServerAuth;

export async function runtimeSessionCommand(
  args: readonly string[],
  io: RuntimeSessionCommandIo = { stdout: process.stdout }
): Promise<number> {
  const command = args[0];
  if (!command || command === "help" || command === "--help") {
    printRuntimeSessionHelp(io);
    return 0;
  }

  const rest = args.slice(1);
  if (command === "list" || command === "ls" || command === "sessions") {
    const query = runtimeSessionListQuery(rest);
    return writeRuntimeSessionResponse(await getServerJson(rest, `/runtime-sessions${query}`, io), rest, io);
  }

  const sessionId = rest[0];
  if (!sessionId) {
    throw new Error(`Usage: omega runtime-session ${command} <sessionId> --server http://127.0.0.1:8787`);
  }
  const sessionArgs = rest.slice(1);
  const encodedSessionId = pathSegment(sessionId);

  if (command === "get" || command === "show") {
    return writeRuntimeSessionResponse(await getServerJson(sessionArgs, `/runtime-sessions/${encodedSessionId}`, io), sessionArgs, io);
  }

  if (command === "communication-eval" || command === "comm-eval" || command === "eval") {
    const response = await postServerJson(
      sessionArgs,
      `/runtime-sessions/${encodedSessionId}/communication-eval`,
      await runtimeSessionCommunicationEvalBody(sessionArgs),
      io
    );
    await maybeWriteOutput(response, sessionArgs);
    await maybeWriteCommunicationEvalArtifacts(response, sessionArgs);
    writeRuntimeSessionResponse(response, sessionArgs, io);
    return hasFlag(sessionArgs, "--check") && !runtimeSessionEvalPassed(response) ? 1 : 0;
  }

  if (command === "orchestration-plan" || command === "plan") {
    const response = await postServerJson(
      sessionArgs,
      `/runtime-sessions/${encodedSessionId}/orchestration-plan`,
      await runtimeSessionOrchestrationPlanBody(sessionArgs),
      io
    );
    await maybeWriteOutput(response, sessionArgs);
    await maybeWriteOrchestrationPlanArtifact(response, sessionArgs);
    return writeRuntimeSessionResponse(response, sessionArgs, io);
  }

  if (command === "orchestration-receipt" || command === "receipt") {
    const response = await postServerJson(
      sessionArgs,
      `/runtime-sessions/${encodedSessionId}/orchestration-receipt`,
      await runtimeSessionOrchestrationReceiptBody(sessionArgs),
      io
    );
    await maybeWriteOutput(response, sessionArgs);
    await maybeWriteOrchestrationPlanArtifact(response, sessionArgs);
    await maybeWriteOrchestrationReceiptArtifact(response, sessionArgs);
    writeRuntimeSessionResponse(response, sessionArgs, io);
    return hasFlag(sessionArgs, "--check") && !runtimeSessionOrchestrationReceiptPassed(response) ? 1 : 0;
  }

  throw new Error(`Unknown runtime-session command: ${command}`);
}

function runtimeSessionListQuery(args: readonly string[]): string {
  const params = new URLSearchParams();
  addQueryParam(params, "sessionId", valueAfter(args, "--session-id") ?? valueAfter(args, "--session"));
  addQueryParam(params, "status", valueAfter(args, "--status"));
  if (hasFlag(args, "--full")) {
    params.set("full", "true");
  }
  const limit = numberArg(args, "--limit");
  if (limit !== undefined) {
    params.set("limit", String(limit));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

async function runtimeSessionCommunicationEvalBody(args: readonly string[]): Promise<JsonObject> {
  const communicationProfile =
    jsonObjectArg(args, "--communication-profile-json") ??
    jsonObjectArg(args, "--profile-json") ??
    await jsonObjectFileArg(args, "--communication-profile-file") ??
    await jsonObjectFileArg(args, "--profile-file");
  return cleanJsonObject({
    id: valueAfter(args, "--id"),
    communicationProfile,
    communicationPolicyId:
      valueAfter(args, "--communication-policy-id") ??
      valueAfter(args, "--communication-policy") ??
      valueAfter(args, "--workflow-communication-policy-id") ??
      valueAfter(args, "--policy"),
    passThreshold: numberArg(args, "--pass-threshold"),
    strictness: valueAfter(args, "--strictness"),
    adaptCommunication: hasFlag(args, "--adapt") || hasFlag(args, "--adapt-communication") ? true : undefined,
    saveProofReceipt: !hasFlag(args, "--no-save-proof") && !hasFlag(args, "--no-save-proof-receipt"),
    proofRecordId: valueAfter(args, "--proof-record-id") ?? valueAfter(args, "--proof-receipt-record-id"),
    proofSource: valueAfter(args, "--proof-source"),
    proofTags: valuesAfter(args, "--proof-tag").concat(valuesAfter(args, "--tag")),
    metadata: jsonObjectArg(args, "--metadata-json") ?? await jsonObjectFileArg(args, "--metadata-file")
  });
}

async function runtimeSessionOrchestrationPlanBody(args: readonly string[]): Promise<JsonObject> {
  return cleanJsonObject({
    objective: valueAfter(args, "--objective") ?? valueAfter(args, "--goal"),
    ownerId: valueAfter(args, "--owner-id") ?? valueAfter(args, "--owner"),
    reviewerId: valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer"),
    expectedEvidenceRefs: valuesAfter(args, "--expected-evidence").concat(valuesAfter(args, "--expected-evidence-ref")),
    workItems: jsonValueArg(args, "--work-items-json") ?? await jsonValueFileArg(args, "--work-items-file"),
    learningLoop: jsonObjectArg(args, "--learning-loop-json") ?? await jsonObjectFileArg(args, "--learning-loop-file"),
    mergeStrategy: valueAfter(args, "--merge-strategy"),
    metadata: jsonObjectArg(args, "--metadata-json") ?? await jsonObjectFileArg(args, "--metadata-file")
  });
}

async function runtimeSessionOrchestrationReceiptBody(args: readonly string[]): Promise<JsonObject> {
  return cleanJsonObject({
    plan: jsonObjectArg(args, "--plan-json") ??
      await jsonObjectFileArg(args, "--plan-file") ??
      await jsonObjectFileArg(args, "--plan"),
    progress: jsonValueArg(args, "--progress-json") ?? await jsonValueFileArg(args, "--progress-file"),
    evidenceRefs: valuesAfter(args, "--evidence-ref").concat(valuesAfter(args, "--evidence")),
    receiptId: valueAfter(args, "--receipt-id"),
    generatedAt: valueAfter(args, "--generated-at"),
    metadata: jsonObjectArg(args, "--metadata-json") ?? await jsonObjectFileArg(args, "--metadata-file")
  });
}

async function getServerJson(args: readonly string[], pathname: string, io: RuntimeSessionCommandIo): Promise<JsonObject> {
  return getOmegaServerJson(serverUrlFromArgs(args), pathname, serverAuthFromArgs(args), fetchForIo(io));
}

async function postServerJson(
  args: readonly string[],
  pathname: string,
  body: JsonObject,
  io: RuntimeSessionCommandIo
): Promise<JsonObject> {
  return postOmegaServerJson(serverUrlFromArgs(args), pathname, body, serverAuthFromArgs(args), fetchForIo(io));
}

function writeRuntimeSessionResponse(value: JsonObject, args: readonly string[], io: RuntimeSessionCommandIo): number {
  if (hasFlag(args, "--json")) {
    writeOut(io, `${JSON.stringify(value, null, 2)}\n`);
    return 0;
  }
  const result = isJsonObject(value.result) ? value.result : undefined;
  const summary = isJsonObject(value.summary) ? value.summary : undefined;
  const runtimeSession = isJsonObject(value.runtimeSession) ? value.runtimeSession : undefined;
  const plan = isJsonObject(value.plan) ? value.plan : undefined;
  const receipt = isJsonObject(value.receipt) ? value.receipt : undefined;
  const lines = [
    Array.isArray(value.runtimeSessions) ? `Runtime sessions: ${value.runtimeSessions.length}` : undefined,
    runtimeSession !== undefined ? `Runtime session: ${String(runtimeSession.sessionId)} (${String(runtimeSession.status)})` : undefined,
    result !== undefined
      ? `Communication eval: ${String(result.sessionId)} (${result.passed === true ? "passed" : "failed"})`
      : undefined,
    result !== undefined ? `Score: ${formatNumber(result.score)} threshold ${formatNumber(result.passThreshold)}` : undefined,
    plan !== undefined ? `Orchestration plan: ${String(plan.planId)} (${Array.isArray(plan.workItems) ? plan.workItems.length : "unknown"} work items)` : undefined,
    receipt !== undefined ? `Orchestration receipt: ${String(receipt.receiptId)} (${String(receipt.status)})` : undefined,
    isJsonObject(value.proofRecord) ? `Proof record: ${String(value.proofRecord.id)} (${String(value.proofRecord.status ?? "saved")})` : undefined,
    summary !== undefined && Array.isArray(summary.nextActions) && summary.nextActions.length > 0
      ? `Next action: ${String(summary.nextActions[0])}`
      : undefined,
    isJsonObject(value.adaptation) ? "Adaptation: generated" : undefined
  ].filter((line): line is string => line !== undefined);
  writeOut(io, `${lines.length ? lines.join("\n") : JSON.stringify(value, null, 2)}\n`);
  return 0;
}

async function maybeWriteOutput(value: JsonObject, args: readonly string[]): Promise<void> {
  const outputPath = valueAfter(args, "--out") ?? valueAfter(args, "--output");
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, value);
  }
}

async function maybeWriteCommunicationEvalArtifacts(value: JsonObject, args: readonly string[]): Promise<void> {
  const proofOut = valueAfter(args, "--proof-out") ?? valueAfter(args, "--proof-receipt-out");
  if (proofOut !== undefined) {
    if (!isJsonObject(value.proofReceipt)) {
      throw new Error("Omega server response did not include proofReceipt for --proof-out.");
    }
    await writeJsonFile(proofOut, value.proofReceipt);
  }
  const workflowEvalOut = valueAfter(args, "--workflow-eval-out") ?? valueAfter(args, "--workflow-eval-result-out");
  if (workflowEvalOut !== undefined) {
    if (!isJsonObject(value.workflowEvalResult)) {
      throw new Error("Omega server response did not include workflowEvalResult for --workflow-eval-out.");
    }
    await writeJsonFile(workflowEvalOut, withOmegaEvidenceIntegrity(value.workflowEvalResult));
  }
}

async function maybeWriteOrchestrationPlanArtifact(value: JsonObject, args: readonly string[]): Promise<void> {
  const planOut = valueAfter(args, "--plan-out") ?? valueAfter(args, "--orchestration-plan-out");
  if (planOut === undefined) {
    return;
  }
  if (!isJsonObject(value.plan)) {
    throw new Error("Omega server response did not include plan for --plan-out.");
  }
  await writeJsonFile(planOut, value.plan);
}

async function maybeWriteOrchestrationReceiptArtifact(value: JsonObject, args: readonly string[]): Promise<void> {
  const receiptOut = valueAfter(args, "--receipt-out") ?? valueAfter(args, "--orchestration-receipt-out");
  if (receiptOut === undefined) {
    return;
  }
  if (!isJsonObject(value.receipt)) {
    throw new Error("Omega server response did not include receipt for --receipt-out.");
  }
  await writeJsonFile(receiptOut, value.receipt);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function runtimeSessionEvalPassed(value: JsonObject): boolean {
  return isJsonObject(value.result) && value.result.passed === true;
}

function runtimeSessionOrchestrationReceiptPassed(value: JsonObject): boolean {
  return isJsonObject(value.receipt) && value.receipt.status !== "blocked";
}

function addQueryParam(params: URLSearchParams, key: string, value: string | undefined): void {
  if (value !== undefined) {
    params.set(key, value);
  }
}

function serverUrlFromArgs(args: readonly string[]): string {
  const value = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (value === undefined) {
    throw new Error("Set --server http://127.0.0.1:8787 for runtime-session commands.");
  }
  return value.replace(/\/+$/, "");
}

function serverAuthFromArgs(args: readonly string[]): ServerAuth {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = process.env[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`);
  }
  return { enabled: true, headers: { authorization: `Bearer ${apiKey}` } };
}

function fetchForIo(io: RuntimeSessionCommandIo): typeof fetch {
  return io.fetch ?? fetch;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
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
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} must be a finite number.`);
  }
  return parsed;
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(value) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

async function jsonObjectFileArg(args: readonly string[], flag: string): Promise<JsonObject | undefined> {
  const file = valueAfter(args, flag);
  if (file === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must point to a JSON object.`);
  }
  return parsed;
}

function jsonValueArg(args: readonly string[], flag: string): JsonValue | undefined {
  const value = valueAfter(args, flag);
  return value === undefined ? undefined : JSON.parse(value) as JsonValue;
}

async function jsonValueFileArg(args: readonly string[], flag: string): Promise<JsonValue | undefined> {
  const file = valueAfter(args, flag);
  return file === undefined ? undefined : JSON.parse(await readFile(file, "utf8")) as JsonValue;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatNumber(value: JsonValue | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : String(value ?? "unknown");
}

function writeOut(io: RuntimeSessionCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

function printRuntimeSessionHelp(io: RuntimeSessionCommandIo): void {
  writeOut(io, `Usage:
  omega runtime-session list --server http://127.0.0.1:8787 [--full] [--session-id id] [--status status] [--json]
  omega runtime-session get <sessionId|recordId> --server http://127.0.0.1:8787 [--json]
  omega runtime-session communication-eval <sessionId|recordId> --server http://127.0.0.1:8787 [--communication-profile-file profile.json|--communication-policy latest] [--adapt] [--check] [--proof-record-id id] [--proof-source cli] [--proof-tag tag] [--proof-out proof.json] [--workflow-eval-out workflow.eval.json] [--no-save-proof] [--json]
  omega runtime-session orchestration-plan <sessionId|recordId> --server http://127.0.0.1:8787 [--objective "..."] [--work-items-file work-items.json] [--out response.json] [--plan-out plan.json] [--json]
  omega runtime-session orchestration-receipt <sessionId|recordId> --server http://127.0.0.1:8787 [--plan-file plan.json] [--progress-file progress.json] [--out response.json] [--receipt-out receipt.json] [--check] [--json]
`);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";

// Known issue #80: the --workflow-eval-out file is release evidence (omega release create --workflow-eval-result), so
// it records a sha256 digest of its content. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";
import { pathSegment } from "./path-segment.js";
