import { readFile } from "node:fs/promises";
import {
  OMEGA_DELEGATED_WORK_ARTIFACT_KINDS,
  isOmegaWorktreeLease,
  latestOmegaWorktreeLeaseRecords,
  isOmegaDelegatedWorkArtifactRecord,
  omegaDelegatedWorkArtifactRecordToJson,
  parseOmegaDelegatedWorkArtifact,
  transitionOmegaWorktreeLease,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaWorktreeLeaseLifecycleTransitionStatus
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { readStdinBounded } from "./stdin-input.js";

export interface DelegatedWorkArtifactCommandDeps {
  readonly printDelegatedWorkRecord: (input: {
    readonly storePath: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
}

interface DelegatedWorkArtifactServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkLeaseTransitionCommandDeps extends DelegatedWorkArtifactCommandDeps {
  readonly normalizeServerUrl: (input: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkArtifactServerAuth;
  readonly getRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkArtifactServerAuth,
    recordId: string
  ) => Promise<OmegaDelegatedWorkArtifactRecord | undefined>;
  readonly listRemoteDelegatedWorkArtifactRecords: (
    serverUrl: string,
    auth: DelegatedWorkArtifactServerAuth,
    filter: { readonly kind?: string; readonly status?: string; readonly limit?: number }
  ) => Promise<OmegaDelegatedWorkArtifactRecord[]>;
  readonly saveRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkArtifactServerAuth,
    input: JsonObject
  ) => Promise<OmegaDelegatedWorkArtifactRecord>;
  readonly printDelegatedWorkRemoteRecord: (input: {
    readonly serverUrl: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
}

const DELEGATED_WORK_VALUE_FLAGS = [
  "--store",
  "--artifact",
  "--artifact-file",
  "--record",
  "--record-file",
  "--source",
  "--tag",
  "--created-at",
  "--metadata-json"
] as const;

const DELEGATED_WORK_LEASE_TRANSITION_VALUE_FLAGS = [
  "--store",
  "--server",
  "--server-url",
  "--lease-record-id",
  "--record-id",
  "--lease-id",
  "--status",
  "--transitioned-at",
  "--released-at",
  "--expired-at",
  "--at",
  "--created-at",
  "--actor",
  "--actor-id",
  "--reason",
  "--generated-artifact-ref",
  "--rollback-ref",
  "--transition-record-id",
  "--output-record-id",
  "--source",
  "--tag",
  "--metadata-json"
] as const;

export async function delegatedWorkSaveCommand(
  args: string[],
  deps: DelegatedWorkArtifactCommandDeps
): Promise<number> {
  const storePath = delegatedWorkStorePath(args);
  const artifactPath = valueAfter(args, "--artifact") ??
    valueAfter(args, "--artifact-file") ??
    valueAfter(args, "--record") ??
    valueAfter(args, "--record-file") ??
    firstPositionalArg(args, DELEGATED_WORK_VALUE_FLAGS);
  if (artifactPath === undefined && !hasFlag(args, "--stdin")) {
    throw new Error("Usage: omega delegated-work save <artifact.json> [--store .omega/delegated-work.json] [--json]");
  }
  const parsed = hasFlag(args, "--stdin") ? JSON.parse(await readStdin()) as unknown : await readJsonFile(artifactPath!);
  const record = await withDelegatedWorkArtifactStore(storePath, (store) =>
    store.save(delegatedWorkRecordInputFromJson(parsed, args))
  );
  deps.printDelegatedWorkRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

export async function delegatedWorkListCommand(args: string[]): Promise<number> {
  const storePath = delegatedWorkStorePath(args);
  const limit = optionalInt(args, "--limit");
  const records = await withDelegatedWorkArtifactStore(storePath, (store) => store.list({
    ...(valueAfter(args, "--protocol") !== undefined ? { protocol: valueAfter(args, "--protocol")! } : {}),
    ...(valueAfter(args, "--kind") !== undefined ? { kind: delegatedWorkKindFromCli(valueAfter(args, "--kind")!) } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: valueAfter(args, "--status")! } : {}),
    ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    ...(valueAfter(args, "--work-item-id") !== undefined ? { workItemId: valueAfter(args, "--work-item-id")! } : {}),
    ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(limit !== undefined ? { limit } : {})
  }));
  printDelegatedWorkRecordList({ storePath, records, json: hasFlag(args, "--json") });
  return 0;
}

export async function delegatedWorkGetCommand(
  args: string[],
  deps: DelegatedWorkArtifactCommandDeps
): Promise<number> {
  const storePath = delegatedWorkStorePath(args);
  const recordId = valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, ["--store", "--record-id", "--id"]);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work get <recordId> [--store .omega/delegated-work.json] [--json]");
  }
  const record = await withDelegatedWorkArtifactStore(storePath, (store) => store.get(recordId));
  if (record === undefined) {
    throw new Error(`Delegated-work artifact record not found: ${recordId}`);
  }
  deps.printDelegatedWorkRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

const LEASE_TRANSITION_SHORTCUT_BY_STATUS: Readonly<Record<OmegaWorktreeLeaseLifecycleTransitionStatus, string>> = {
  released: "lease-release",
  expired: "lease-expire",
  conflict: "lease-conflict"
};

export async function delegatedWorkLeaseTransitionCommand(
  args: string[],
  deps: DelegatedWorkLeaseTransitionCommandDeps,
  defaultStatus?: OmegaWorktreeLeaseLifecycleTransitionStatus
): Promise<number> {
  const status = worktreeLeaseLifecycleTransitionStatusFromCli(valueAfter(args, "--status") ?? defaultStatus);
  if (status === undefined) {
    throw new Error("Usage: omega delegated-work lease-transition <leaseRecordId|leaseId> --status released|expired|conflict [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--json]");
  }
  const target = valueAfter(args, "--lease-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--lease-id") ??
    firstPositionalArg(args, DELEGATED_WORK_LEASE_TRANSITION_VALUE_FLAGS);
  if (target === undefined) {
    // Name the verb the user typed: `lease-transition` (no default status), or the status shortcut.
    // Deriving it from the status alone printed `lease-expired`, which is not a command.
    throw new Error(defaultStatus === undefined
      ? "Usage: omega delegated-work lease-transition <leaseRecordId|leaseId> --status released|expired|conflict [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--json]"
      : `Usage: omega delegated-work ${LEASE_TRANSITION_SHORTCUT_BY_STATUS[status]} <leaseRecordId|leaseId> [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--json]`);
  }

  const transitionedAt = valueAfter(args, "--transitioned-at") ??
    valueAfter(args, "--at") ??
    valueAfter(args, "--created-at") ??
    (status === "released" ? valueAfter(args, "--released-at") : undefined) ??
    (status === "expired" ? valueAfter(args, "--expired-at") : undefined);
  const metadata = valueAfter(args, "--metadata-json") !== undefined
    ? jsonObject(JSON.parse(valueAfter(args, "--metadata-json")!))
    : undefined;
  const serverInput = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (serverInput !== undefined) {
    const serverUrl = deps.normalizeServerUrl(serverInput);
    const auth = deps.serverAuthFromArgs(args);
    const sourceRecord = await resolveWorktreeLeaseRecord(
      target,
      (recordId) => deps.getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId),
      () => deps.listRemoteDelegatedWorkArtifactRecords(serverUrl, auth, { kind: "worktree_lease" })
    );
    const record = await deps.saveRemoteDelegatedWorkArtifactRecord(
      serverUrl,
      auth,
      jsonObject(worktreeLeaseTransitionRecordInput(sourceRecord, status, args, metadata, transitionedAt))
    );
    deps.printDelegatedWorkRemoteRecord({ serverUrl, record, json: hasFlag(args, "--json") });
    return 0;
  }

  const storePath = delegatedWorkStorePath(args);
  const record = await withDelegatedWorkArtifactStore(storePath, async (store) => {
    const sourceRecord = await resolveWorktreeLeaseRecord(
      target,
      (recordId) => store.get(recordId),
      () => store.list({ kind: "worktree_lease" })
    );
    return store.save(worktreeLeaseTransitionRecordInput(sourceRecord, status, args, metadata, transitionedAt));
  });
  deps.printDelegatedWorkRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

function delegatedWorkRecordInputFromJson(
  parsed: unknown,
  args: readonly string[]
): OmegaDelegatedWorkArtifactRecordCreateInput | OmegaDelegatedWorkArtifactRecord {
  const source = valueAfter(args, "--source");
  const tags = valuesAfter(args, "--tag");
  const createdAt = valueAfter(args, "--created-at");
  const metadata = valueAfter(args, "--metadata-json") !== undefined
    ? jsonObject(JSON.parse(valueAfter(args, "--metadata-json")!))
    : undefined;
  if (isOmegaDelegatedWorkArtifactRecord(parsed)) {
    const recordSource = source ?? parsed.source;
    const recordCreatedAt = createdAt ?? parsed.createdAt;
    const recordMetadata = metadata ?? parsed.metadata;
    return {
      ...parsed,
      ...(source !== undefined || tags.length > 0 || createdAt !== undefined || metadata !== undefined
        ? {
            tags: tags.length > 0 ? tags : parsed.tags,
            ...(recordSource !== undefined ? { source: recordSource } : {}),
            ...(recordCreatedAt !== undefined ? { createdAt: recordCreatedAt } : {}),
            ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
          }
        : {})
    };
  }
  if (isJsonObject(parsed) && "artifact" in parsed) {
    const wrapperSource = source ?? (typeof parsed.source === "string" ? parsed.source : undefined);
    const wrapperCreatedAt = createdAt ?? (typeof parsed.createdAt === "string" ? parsed.createdAt : undefined);
    const wrapperMetadata = metadata ?? (isJsonObject(parsed.metadata) ? parsed.metadata : undefined);
    return {
      artifact: parseOmegaDelegatedWorkArtifact(parsed.artifact),
      ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
      ...(wrapperSource !== undefined ? { source: wrapperSource } : {}),
      tags: tags.length > 0 ? tags : stringArray((parsed as Record<string, JsonValue>).tags),
      ...(wrapperCreatedAt !== undefined ? { createdAt: wrapperCreatedAt } : {}),
      ...(wrapperMetadata !== undefined ? { metadata: wrapperMetadata } : {})
    };
  }
  return {
    artifact: parseOmegaDelegatedWorkArtifact(parsed),
    tags,
    ...(source !== undefined ? { source } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

async function resolveWorktreeLeaseRecord(
  reference: string,
  getRecord: (recordId: string) => Promise<OmegaDelegatedWorkArtifactRecord | undefined>,
  listLeaseRecords: () => Promise<OmegaDelegatedWorkArtifactRecord[]>
): Promise<OmegaDelegatedWorkArtifactRecord> {
  const direct = await getRecord(reference);
  if (direct !== undefined) {
    if (!isOmegaWorktreeLease(direct.artifact)) {
      throw new Error(`Delegated-work artifact record ${reference} is ${direct.kind}; expected worktree_lease.`);
    }
    return direct;
  }
  const matches = latestOmegaWorktreeLeaseRecords(await listLeaseRecords())
    .filter((record) => isOmegaWorktreeLease(record.artifact) && record.artifact.leaseId === reference);
  if (matches.length === 0) {
    throw new Error(`Worktree lease record not found: ${reference}`);
  }
  return matches[0]!;
}

function worktreeLeaseTransitionRecordInput(
  sourceRecord: OmegaDelegatedWorkArtifactRecord,
  status: OmegaWorktreeLeaseLifecycleTransitionStatus,
  args: readonly string[],
  metadata: JsonObject | undefined,
  transitionedAt: string | undefined
): OmegaDelegatedWorkArtifactRecordCreateInput {
  if (!isOmegaWorktreeLease(sourceRecord.artifact)) {
    throw new Error(`Delegated-work artifact record ${sourceRecord.id} is ${sourceRecord.kind}; expected worktree_lease.`);
  }
  const actorId = valueAfter(args, "--actor-id") ?? valueAfter(args, "--actor");
  const reason = valueAfter(args, "--reason");
  const rollbackRef = valueAfter(args, "--rollback-ref");
  const artifact = transitionOmegaWorktreeLease({
    lease: sourceRecord.artifact,
    status,
    ...(transitionedAt !== undefined ? { transitionedAt } : {}),
    generatedArtifactRefs: valuesAfter(args, "--generated-artifact-ref"),
    ...(actorId !== undefined ? { actorId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(rollbackRef !== undefined ? { rollbackRef } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });
  const recordId = valueAfter(args, "--output-record-id") ?? valueAfter(args, "--transition-record-id");
  return {
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact,
    source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-worktree-lease-transition",
    tags: uniqueStrings([
      "worktree-lease-transition",
      `worktree-lease-${status}`,
      ...valuesAfter(args, "--tag")
    ]),
    metadata: {
      previousRecordId: sourceRecord.id,
      previousRecordRef: `omega://delegated-work-artifact-records/${sourceRecord.id}`,
      leaseId: artifact.leaseId,
      transitionStatus: status,
      source: "omega-cli",
      surface: "delegated-work-worktree-lease-transition"
    }
  };
}

function printDelegatedWorkRecordList(input: {
  readonly storePath: string;
  readonly records: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({ storePath: input.storePath, records: input.records.map(omegaDelegatedWorkArtifactRecordToJson) });
    return;
  }
  process.stdout.write([
    `Delegated-work artifacts: ${input.records.length}`,
    `Store: ${input.storePath}`,
    ...input.records.map((record) => `- ${record.id} ${record.kind} ${record.status} ${record.artifactId}`)
  ].join("\n") + "\n");
}

function delegatedWorkStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--delegated-work-store") ??
    ".omega/delegated-work.json";
}

function delegatedWorkKindFromCli(
  value: string
): (typeof OMEGA_DELEGATED_WORK_ARTIFACT_KINDS)[number] {
  const normalized = value.trim().replace(/-/g, "_");
  if ((OMEGA_DELEGATED_WORK_ARTIFACT_KINDS as readonly string[]).includes(normalized)) {
    return normalized as (typeof OMEGA_DELEGATED_WORK_ARTIFACT_KINDS)[number];
  }
  throw new Error(`Unsupported delegated-work kind: ${value}`);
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

function worktreeLeaseLifecycleTransitionStatusFromCli(
  value: string | undefined
): OmegaWorktreeLeaseLifecycleTransitionStatus | undefined {
  const normalized = value?.trim().replace(/-/g, "_");
  if (normalized === "release" || normalized === "released") {
    return "released";
  }
  if (normalized === "expire" || normalized === "expired") {
    return "expired";
  }
  if (normalized === "conflict" || normalized === "conflicted") {
    return "conflict";
  }
  return undefined;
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

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
