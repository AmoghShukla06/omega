import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileOmegaDelegatedWorkerAdapterStore,
  FileSubagentSessionStore,
  InMemoryTraceSink,
  SubagentSupervisor,
  createDelegatedWorkSessionFromSubagentSession,
  createDelegatedWorkerAdapterSubagentProfile,
  delegatedWorkerAdapterEnvironment,
  delegatedWorkerAdapterManifestToJson,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaDelegatedWorkerAdapterRecordToJson,
  parseOmegaDelegatedWorkerAdapterManifest,
  type DelegatedWorkRuntimeKind,
  type DelegatedWorkerAdapterCapability,
  type DelegatedWorkerAdapterMode,
  type DelegatedWorkerAdapterRole,
  type DelegatedWorkerAdapterTaskDelivery,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkerAdapterManifest,
  type OmegaDelegatedWorkerAdapterRecord,
  type OmegaDelegatedWorkerAdapterRecordCreateInput,
  type SubagentSessionRecord,
  teeWithDefaultTraceEgress
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { readStdinBounded } from "./stdin-input.js";
import { redactingSubagentSessionStore, subagentRedactionSecrets, subagentSandboxFromArgs } from "./subagent-env-policy.js";
import { refuseManifestCarryingLiteralSecrets } from "./adapter-manifest-secret-scan.js";

const ADAPTER_SAVE_VALUE_FLAGS = [
  "--adapter",
  "--manifest",
  "--adapter-manifest",
  "--adapter-store",
  "--worker-adapter-store",
  "--source",
  "--tag",
  "--created-at",
  "--metadata-json", "--allow-literal"
] as const;

const ADAPTER_GET_VALUE_FLAGS = [
  "--adapter-store",
  "--worker-adapter-store",
  "--adapter-id",
  "--record-id",
  "--id"
] as const;

const ADAPTER_RUN_VALUE_FLAGS = [
  "--adapter",
  "--manifest",
  "--adapter-manifest",
  "--adapter-id",
  "--worker-adapter-id",
  "--worker-adapter",
  "--worker-adapter-route",
  "--adapter-store",
  "--worker-adapter-store",
  "--store",
  "--delegated-work-store",
  "--subagent-session-store",
  "--session-store",
  "--task",
  "--task-file",
  "--arg",
  "--cwd",
  "--env",
  "--pass-env",
  "--stdin",
  "--timeout-ms",
  "--profile-id",
  "--profile-name",
  "--task-delivery",
  "--record-id",
  "--id",
  "--plan-id",
  "--work-item-id",
  "--context-lease-id",
  "--worktree-lease-id",
  "--artifact-ref",
  "--proof-ref",
  "--proof-receipt-ref",
  "--evidence-ref",
  "--source",
  "--tag",
  "--created-at",
  "--metadata-json",
  "--record-metadata-json",
  "--trace-id",
  "--run-id",
  "--trace-out"
] as const;

export interface DelegatedWorkAdapterRunCommandDeps {
  readonly printDelegatedWorkRecord: (input: {
    readonly storePath: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
}

export async function delegatedWorkAdapterSaveCommand(args: string[]): Promise<number> {
  const storePath = delegatedWorkerAdapterStorePath(args);
  const manifestPath = valueAfter(args, "--adapter") ??
    valueAfter(args, "--manifest") ??
    valueAfter(args, "--adapter-manifest") ??
    firstPositionalArg(args, ADAPTER_SAVE_VALUE_FLAGS);
  if (manifestPath === undefined && !hasFlag(args, "--stdin")) {
    throw new Error("Usage: omega delegated-work adapter-save <adapter-manifest.json> [--adapter-store .omega/delegated-worker-adapters.json] [--json]");
  }
  const parsed = hasFlag(args, "--stdin") ? JSON.parse(await readStdin()) as unknown : await readJsonFile(manifestPath!);
  const input = delegatedWorkerAdapterRecordInputFromJson(parsed, args);
  // Refused before the store is opened: a literal credential in the manifest would be kept in clear text.
  refuseManifestCarryingLiteralSecrets(input.manifest, valuesAfter(args, "--allow-literal"));
  const record = await new FileOmegaDelegatedWorkerAdapterStore(storePath).save(input);
  printDelegatedWorkerAdapterRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

export async function delegatedWorkAdapterRunCommand(
  args: string[],
  deps: DelegatedWorkAdapterRunCommandDeps
): Promise<number> {
  const adapterRecordId = valueAfter(args, "--adapter-id") ?? valueAfter(args, "--worker-adapter-id");
  const adapterStorePath = delegatedWorkerAdapterStorePath(args);
  const adapterPath = adapterRecordId === undefined ? valueAfter(args, "--adapter") ??
    valueAfter(args, "--manifest") ??
    valueAfter(args, "--adapter-manifest") ??
    firstPositionalArg(args, ADAPTER_RUN_VALUE_FLAGS) : undefined;
  if (adapterRecordId === undefined && adapterPath === undefined) {
    throw new Error("Usage: omega delegated-work adapter-run <adapter-manifest.json>|--adapter-id <id> --task \"...\" [--store .omega/delegated-work.json] [--subagent-session-store .omega/subagent-sessions.json] [--json]");
  }
  const adapterRecord = adapterRecordId !== undefined
    ? await new FileOmegaDelegatedWorkerAdapterStore(adapterStorePath).get(adapterRecordId)
    : undefined;
  if (adapterRecordId !== undefined && adapterRecord === undefined) {
    throw new Error(`Delegated worker adapter record not found: ${adapterRecordId}`);
  }
  const manifest = adapterRecord !== undefined
    ? adapterRecord.manifest
    : parseOmegaDelegatedWorkerAdapterManifest(await readJsonFile(adapterPath!));
  const task = await subagentTaskFromArgs(args);
  const timeoutMs = optionalInt(args, "--timeout-ms");
  const cwd = path.resolve(valueAfter(args, "--cwd") ?? manifest.cwd ?? process.cwd());
  const resolvedEnv = mergeCliEnv(
    delegatedWorkerAdapterEnvironment(manifest, process.env),
    envFromArgs(args)
  );
  const taskDelivery = valueAfter(args, "--task-delivery") !== undefined
    ? delegatedWorkerTaskDeliveryFromCli(valueAfter(args, "--task-delivery")!)
    : manifest.taskDelivery;
  const profile = createDelegatedWorkerAdapterSubagentProfile(manifest, {
    task,
    args: valuesAfter(args, "--arg"),
    cwd: ".",
    ...(resolvedEnv !== undefined ? { env: resolvedEnv } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    taskDelivery,
    ...(valueAfter(args, "--profile-id") !== undefined ? { profileId: valueAfter(args, "--profile-id")! } : {}),
    ...(valueAfter(args, "--profile-name") !== undefined ? { profileName: valueAfter(args, "--profile-name")! } : {})
  });
  const subagentSessionStorePath = valueAfter(args, "--subagent-session-store") ??
    valueAfter(args, "--session-store") ??
    ".omega/subagent-sessions.json";
  const trace = new InMemoryTraceSink();
  const supervisor = new SubagentSupervisor({
    store: redactingSubagentSessionStore(new FileSubagentSessionStore(subagentSessionStorePath), subagentRedactionSecrets(args, profile.env))
  });
  const sandbox = subagentSandboxFromArgs(args, cwd);
  const stdin = valueAfter(args, "--stdin") ?? (taskDelivery === "stdin" ? undefined : "");
  let session: SubagentSessionRecord;
  try {
    const started = await supervisor.start({
      task,
      profile,
      sandbox,
      trace: teeWithDefaultTraceEgress(trace),
      parent: {
        traceId: valueAfter(args, "--trace-id") ?? "trace_cli_delegated_worker_adapter",
        runId: valueAfter(args, "--run-id") ?? "run_cli_delegated_worker_adapter"
      },
      ...(stdin !== undefined ? { stdin } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      metadata: {
        source: "omega-cli",
        surface: "delegated-worker-adapter-run",
        workspace: cwd,
        workerAdapterId: manifest.adapterId,
        workerAdapterFingerprint: manifest.fingerprint,
        workerAdapterMode: manifest.mode,
        workerAdapterTaskDelivery: taskDelivery
      }
    });
    session = await supervisor.wait(started.id);
  } finally {
    supervisor.dispose();
  }

  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  const loweringOptions = delegatedWorkFromSubagentOptions(args);
  const artifact = createDelegatedWorkSessionFromSubagentSession(session, {
    ...loweringOptions,
    metadata: {
      workerAdapterId: manifest.adapterId,
      workerAdapterFingerprint: manifest.fingerprint,
      workerAdapterMode: manifest.mode,
      workerAdapterRoles: [...manifest.roles],
      workerAdapterCapabilities: [...manifest.capabilityRefs],
      ...(loweringOptions.metadata ?? {})
    }
  });
  const storePath = delegatedWorkStorePath(args);
  const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
  const createdAt = valueAfter(args, "--created-at");
  const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
  const record = await withDelegatedWorkArtifactStore(storePath, (store) => store.save({
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact,
    source: valueAfter(args, "--source") ?? "worker-adapter",
    tags: uniqueCliStrings(["worker-adapter", manifest.adapterId, ...valuesAfter(args, "--tag")]),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
  }));

  if (hasFlag(args, "--json")) {
    writeJson({
      storePath,
      ...(adapterRecord !== undefined ? { adapterStorePath } : {}),
      ...(adapterRecord !== undefined ? { workerAdapterRecord: omegaDelegatedWorkerAdapterRecordToJson(adapterRecord) } : {}),
      subagentSessionStorePath,
      workerAdapter: delegatedWorkerAdapterManifestToJson(manifest),
      subagentSession: delegatedWorkSubagentSessionSummary(session),
      record: omegaDelegatedWorkArtifactRecordToJson(record),
      traceEvents: trace.events.length,
      ...(traceOut !== undefined ? { traceOut } : {})
    });
  } else {
    deps.printDelegatedWorkRecord({ storePath, record, json: false });
    process.stdout.write(`Worker adapter: ${manifest.adapterId}\nSubagent session: ${session.id}\nSession store: ${subagentSessionStorePath}\nReplay: omega://subagent-sessions/${session.id}/replay\n`);
  }
  return session.status === "succeeded" ? 0 : 1;
}

export async function delegatedWorkAdapterListCommand(args: string[]): Promise<number> {
  const storePath = delegatedWorkerAdapterStorePath(args);
  const records = await new FileOmegaDelegatedWorkerAdapterStore(storePath).list({
    ...(valueAfter(args, "--runtime-kind") !== undefined ? { runtimeKind: delegatedWorkerRuntimeKindFromCli(valueAfter(args, "--runtime-kind")!) } : {}),
    ...(valueAfter(args, "--mode") !== undefined ? { mode: delegatedWorkerAdapterModeFromCli(valueAfter(args, "--mode")!) } : {}),
    ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
    ...(valueAfter(args, "--role") !== undefined ? { role: delegatedWorkerAdapterRoleFromCli(valueAfter(args, "--role")!) } : {}),
    ...(valueAfter(args, "--capability") !== undefined ? { capability: delegatedWorkerAdapterCapabilityFromCli(valueAfter(args, "--capability")!) } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(optionalInt(args, "--limit") !== undefined ? { limit: optionalInt(args, "--limit")! } : {})
  });
  printDelegatedWorkerAdapterRecordList({ storePath, records, json: hasFlag(args, "--json") });
  return 0;
}

export async function delegatedWorkAdapterGetCommand(args: string[]): Promise<number> {
  const storePath = delegatedWorkerAdapterStorePath(args);
  const recordId = valueAfter(args, "--adapter-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, ADAPTER_GET_VALUE_FLAGS);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work adapter-get <adapterRecordId> [--adapter-store .omega/delegated-worker-adapters.json] [--json]");
  }
  const record = await new FileOmegaDelegatedWorkerAdapterStore(storePath).get(recordId);
  if (record === undefined) {
    throw new Error(`Delegated worker adapter record not found: ${recordId}`);
  }
  printDelegatedWorkerAdapterRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

function delegatedWorkerAdapterRecordInputFromJson(parsed: unknown, args: readonly string[]): OmegaDelegatedWorkerAdapterRecordCreateInput | OmegaDelegatedWorkerAdapterRecord {
  const source = valueAfter(args, "--source");
  const tags = valuesAfter(args, "--tag");
  const createdAt = valueAfter(args, "--created-at");
  const metadata = valueAfter(args, "--metadata-json") !== undefined
    ? jsonObject(JSON.parse(valueAfter(args, "--metadata-json")!))
    : undefined;
  if (isJsonObject(parsed) && typeof parsed.id === "string" && typeof parsed.adapterId === "string" && isJsonObject(parsed.manifest)) {
    const record = parsed as unknown as OmegaDelegatedWorkerAdapterRecord;
    const recordSource = source ?? (typeof parsed.source === "string" ? parsed.source : undefined);
    const recordCreatedAt = createdAt ?? (typeof parsed.createdAt === "string" ? parsed.createdAt : undefined);
    const recordMetadata = metadata ?? (isJsonObject(parsed.metadata) ? parsed.metadata : undefined);
    return {
      ...record,
      ...(source !== undefined || tags.length > 0 || createdAt !== undefined || metadata !== undefined
        ? {
            tags: tags.length > 0 ? tags : record.tags,
            ...(recordSource !== undefined ? { source: recordSource } : {}),
            ...(recordCreatedAt !== undefined ? { createdAt: recordCreatedAt } : {}),
            ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
          }
        : {})
    };
  }
  if (isJsonObject(parsed) && "manifest" in parsed) {
    const wrapperSource = source ?? (typeof parsed.source === "string" ? parsed.source : undefined);
    const wrapperCreatedAt = createdAt ?? (typeof parsed.createdAt === "string" ? parsed.createdAt : undefined);
    const wrapperMetadata = metadata ?? (isJsonObject(parsed.metadata) ? parsed.metadata : undefined);
    return {
      manifest: parseOmegaDelegatedWorkerAdapterManifest(parsed.manifest),
      ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
      ...(wrapperSource !== undefined ? { source: wrapperSource } : {}),
      tags: tags.length > 0 ? tags : stringArray((parsed as Record<string, JsonValue>).tags),
      ...(wrapperCreatedAt !== undefined ? { createdAt: wrapperCreatedAt } : {}),
      ...(wrapperMetadata !== undefined ? { metadata: wrapperMetadata } : {})
    };
  }
  return {
    manifest: parseOmegaDelegatedWorkerAdapterManifest(parsed),
    tags,
    ...(source !== undefined ? { source } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function printDelegatedWorkerAdapterRecord(input: {
  readonly storePath: string;
  readonly record: OmegaDelegatedWorkerAdapterRecord;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({ storePath: input.storePath, record: omegaDelegatedWorkerAdapterRecordToJson(input.record) });
    return;
  }
  process.stdout.write([
    `Delegated worker adapter: ${input.record.id}`,
    `Adapter: ${input.record.adapterId}`,
    `Runtime: ${input.record.runtimeKind}`,
    `Mode: ${input.record.mode}`,
    `Command: ${input.record.command}`,
    `Roles: ${input.record.roles.join(", ")}`,
    `Capabilities: ${input.record.capabilityRefs.join(", ")}`,
    `Fingerprint: ${input.record.fingerprint}`,
    `Store: ${input.storePath}`
  ].join("\n") + "\n");
}

function printDelegatedWorkerAdapterRecordList(input: {
  readonly storePath: string;
  readonly records: readonly OmegaDelegatedWorkerAdapterRecord[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({ storePath: input.storePath, records: input.records.map(omegaDelegatedWorkerAdapterRecordToJson) });
    return;
  }
  process.stdout.write([
    `Delegated worker adapters: ${input.records.length}`,
    `Store: ${input.storePath}`,
    ...input.records.map((record) => `- ${record.id} ${record.adapterId} ${record.runtimeKind} ${record.mode}`)
  ].join("\n") + "\n");
}

function delegatedWorkerAdapterStorePath(args: readonly string[]): string {
  return valueAfter(args, "--adapter-store") ??
    valueAfter(args, "--worker-adapter-store") ??
    ".omega/delegated-worker-adapters.json";
}

function delegatedWorkerRuntimeKindFromCli(value: string): DelegatedWorkRuntimeKind {
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "code_worker" ||
    normalized === "review_worker" ||
    normalized === "research_worker" ||
    normalized === "terminal_worker" ||
    normalized === "runtime_adapter" ||
    normalized === "subagent" ||
    normalized === "custom"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported delegated worker runtime kind: ${value}`);
}

function delegatedWorkerAdapterModeFromCli(value: string): DelegatedWorkerAdapterMode {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "single_command" || normalized === "interactive_terminal" || normalized === "server_bridge" || normalized === "custom") {
    return normalized;
  }
  throw new Error(`Unsupported delegated worker adapter mode: ${value}`);
}

function delegatedWorkerAdapterRoleFromCli(value: string): DelegatedWorkerAdapterRole {
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "implementer" ||
    normalized === "reviewer" ||
    normalized === "integrator" ||
    normalized === "researcher" ||
    normalized === "consolidator" ||
    normalized === "custom"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported delegated worker adapter role: ${value}`);
}

function delegatedWorkerAdapterCapabilityFromCli(value: string): DelegatedWorkerAdapterCapability {
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "code_edit" ||
    normalized === "code_review" ||
    normalized === "test_execution" ||
    normalized === "research" ||
    normalized === "planning" ||
    normalized === "merge_reconciliation" ||
    normalized === "rest_cycle" ||
    normalized === "shell" ||
    normalized === "browser" ||
    normalized === "memory" ||
    normalized === "custom"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported delegated worker adapter capability: ${value}`);
}

async function subagentTaskFromArgs(args: readonly string[]): Promise<string> {
  const task = await rawSubagentTaskFromArgs(args);
  // An empty task would be saved as a session the store then refuses to load, poisoning every later run.
  if (task.trim().length === 0) {
    throw new Error("The task is empty: pass --task \"...\" or a non-empty --task-file.");
  }
  return task;
}

async function rawSubagentTaskFromArgs(args: readonly string[]): Promise<string> {
  const inline = valueAfter(args, "--task");
  if (inline !== undefined) {
    return inline;
  }
  const taskFile = valueAfter(args, "--task-file");
  if (taskFile === "-") {
    return readStdin();
  }
  if (taskFile) {
    return readFile(taskFile, "utf8");
  }
  // Only `adapter-run` reads its task through this helper, so its usage (not `omega subagent run`) is the one to print.
  throw new Error("Usage: omega delegated-work adapter-run <adapter-manifest.json>|--adapter-id <id> --task \"...\"|--task-file <file|-> [--json]");
}

function envFromArgs(args: readonly string[]): Record<string, string> | undefined {
  const entries = valuesAfter(args, "--env");
  if (!entries.length) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new Error(`Invalid --env value: ${entry}. Expected KEY=value.`);
    }
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return env;
}

function mergeCliEnv(
  first: Record<string, string> | undefined,
  second: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (first === undefined && second === undefined) {
    return undefined;
  }
  return {
    ...(first ?? {}),
    ...(second ?? {})
  };
}

function delegatedWorkerTaskDeliveryFromCli(value: string): DelegatedWorkerAdapterTaskDelivery {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "stdin" || normalized === "args" || normalized === "none") {
    return normalized;
  }
  throw new Error(`Unsupported delegated worker adapter task delivery: ${value}`);
}

function delegatedWorkStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--delegated-work-store") ??
    ".omega/delegated-work.json";
}

function delegatedWorkFromSubagentOptions(
  args: readonly string[]
): NonNullable<Parameters<typeof createDelegatedWorkSessionFromSubagentSession>[1]> {
  const planId = valueAfter(args, "--plan-id");
  const workItemId = valueAfter(args, "--work-item-id");
  const contextLeaseIds = valuesAfter(args, "--context-lease-id");
  const worktreeLeaseIds = valuesAfter(args, "--worktree-lease-id");
  const artifactRefs = valuesAfter(args, "--artifact-ref");
  const proofReceiptRefs = uniqueCliStrings([
    ...valuesAfter(args, "--proof-ref"),
    ...valuesAfter(args, "--proof-receipt-ref")
  ]);
  const evidenceRefs = valuesAfter(args, "--evidence-ref");
  const metadata = jsonObjectArg(args, "--metadata-json");
  return {
    ...(planId !== undefined ? { planId } : {}),
    ...(workItemId !== undefined ? { workItemId } : {}),
    ...(contextLeaseIds.length > 0 ? { contextLeaseIds } : {}),
    ...(worktreeLeaseIds.length > 0 ? { worktreeLeaseIds } : {}),
    ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
    ...(proofReceiptRefs.length > 0 ? { proofReceiptRefs } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function delegatedWorkSubagentSessionSummary(record: SubagentSessionRecord): JsonObject {
  const result = record.result;
  return {
    id: record.id,
    profileId: record.profileId,
    profileName: record.profileName,
    runtime: record.runtime,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    ...(record.parent !== undefined ? { parent: jsonValue(record.parent) } : {}),
    ...(record.memoryScope !== undefined ? { memoryScope: jsonValue(record.memoryScope) } : {}),
    budget: { maxDurationMs: record.budget.maxDurationMs },
    replayUri: `omega://subagent-sessions/${record.id}/replay`,
    ...(result !== undefined
      ? {
          result: {
            id: result.id,
            status: result.status,
            startedAt: result.startedAt,
            endedAt: result.endedAt,
            durationMs: result.durationMs,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            cancelled: result.cancelled,
            timeoutMs: result.timeoutMs,
            stdoutBytes: result.evidence.stdoutBytes,
            stderrBytes: result.evidence.stderrBytes,
            summary: result.summary
          }
        }
      : {}),
    ...(record.error !== undefined ? { error: record.error } : {})
  };
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function uniqueCliStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function readStdin(): Promise<string> {
  return readStdinBounded(process.stdin);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function jsonObject(value: unknown): JsonObject {
  const parsed = jsonValue(value);
  if (!isJsonObject(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
