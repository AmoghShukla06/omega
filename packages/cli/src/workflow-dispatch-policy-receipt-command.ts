import { readFile } from "node:fs/promises";
import {
  FileMemoryStore,
  FileWorkflowDispatchPolicyPromotionReceiptStore,
  isWorkflowDispatchPolicyPromotionReceiptMemoryRecord,
  sameTenancy,
  summarizeWorkflowDispatchPolicyPromotionReceipt,
  workflowDispatchPolicyPromotionReceiptToJson,
  workflowDispatchPolicyPromotionReceiptToMemoryRecordInput,
  type JsonObject,
  type MemoryRecord,
  type MemoryScope,
  type WorkflowDispatchPolicyPromotionReceipt,
  type WorkflowDispatchPolicyPromotionReceiptInput
} from "@omega/core";

export async function workflowDispatchPolicyReceiptCommand(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printWorkflowDispatchPolicyReceiptHelp();
    return 0;
  }
  if (command === "save" || command === "record") {
    return workflowDispatchPolicyReceiptSave(commandArgs);
  }
  if (command === "list") {
    return workflowDispatchPolicyReceiptList(commandArgs);
  }
  if (command === "get") {
    return workflowDispatchPolicyReceiptGet(commandArgs);
  }
  if (command === "materialize-memory" || command === "memory" || command === "promote-memory") {
    return workflowDispatchPolicyReceiptMaterializeMemory(commandArgs);
  }
  throw new Error(`Unknown workflow dispatch-policy-receipt command: ${command}`);
}

async function workflowDispatchPolicyReceiptSave(args: string[]): Promise<number> {
  const storePath = workflowDispatchPolicyReceiptStorePath(args);
  const receiptPath = valueAfter(args, "--receipt") ?? valueAfter(args, "--receipt-file") ?? firstPositionalArg(args, [
    "--store",
    "--receipt-store",
    "--dispatch-policy-receipt-store",
    "--receipt",
    "--receipt-file",
    "--receipt-id",
    "--candidate-id",
    "--memory-id",
    "--promoted-at",
    "--policy-patch",
    "--policy-patch-file",
    "--evidence",
    "--evidence-file",
    "--promotion-gate",
    "--current-score",
    "--expected-score",
    "--score-delta",
    "--route",
    "--reviewer",
    "--metadata-json",
    "--tag"
  ]);
  const input = receiptPath !== undefined
    ? workflowDispatchPolicyReceiptInputFromJson(await readJsonFile(receiptPath), receiptPath)
    : await workflowDispatchPolicyReceiptInputFromArgs(args);
  const receipt = await new FileWorkflowDispatchPolicyPromotionReceiptStore(storePath).save(input);
  printWorkflowDispatchPolicyReceipt({ storePath, receipt, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowDispatchPolicyReceiptList(args: string[]): Promise<number> {
  const storePath = workflowDispatchPolicyReceiptStorePath(args);
  const limit = optionalInt(args, "--limit");
  const receipts = await new FileWorkflowDispatchPolicyPromotionReceiptStore(storePath).list({
    ...(valueAfter(args, "--candidate-id") !== undefined ? { candidateId: valueAfter(args, "--candidate-id")! } : {}),
    ...(valueAfter(args, "--memory-id") !== undefined ? { memoryId: valueAfter(args, "--memory-id")! } : {}),
    ...(valueAfter(args, "--route") !== undefined ? { route: valueAfter(args, "--route")! } : {}),
    ...(valueAfter(args, "--reviewer") !== undefined ? { reviewerId: valueAfter(args, "--reviewer")! } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(limit !== undefined ? { limit } : {})
  });
  printWorkflowDispatchPolicyReceiptList({ storePath, receipts, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowDispatchPolicyReceiptGet(args: string[]): Promise<number> {
  const storePath = workflowDispatchPolicyReceiptStorePath(args);
  const receiptId = valueAfter(args, "--receipt-id") ?? valueAfter(args, "--id") ?? firstPositionalArg(args, [
    "--store",
    "--receipt-store",
    "--dispatch-policy-receipt-store",
    "--receipt-id",
    "--id"
  ]);
  if (receiptId === undefined) {
    throw new Error("Usage: omega workflow dispatch-policy-receipt get <receiptId> [--store .omega/workflow-dispatch-policy-promotion-receipts.json]");
  }
  const receipt = await new FileWorkflowDispatchPolicyPromotionReceiptStore(storePath).get(receiptId);
  if (receipt === undefined) {
    throw new Error(`Workflow dispatch policy promotion receipt not found: ${receiptId}`);
  }
  printWorkflowDispatchPolicyReceipt({ storePath, receipt, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowDispatchPolicyReceiptMaterializeMemory(args: string[]): Promise<number> {
  const receiptStorePath = workflowDispatchPolicyReceiptStorePath(args);
  const memoryStorePath = workflowDispatchPolicyReceiptMemoryStorePath(args);
  const receiptId = valueAfter(args, "--receipt-id") ?? valueAfter(args, "--id") ?? firstPositionalArg(args, [
    "--store",
    "--receipt-store",
    "--dispatch-policy-receipt-store",
    "--memory-store",
    "--receipt-id",
    "--id",
    "--scope",
    "--memory-scope",
    "--owner-id",
    "--user-id",
    "--workspace-id",
    "--agent-id",
    "--session-id",
    "--metadata-json",
    "--tag"
  ]);
  if (receiptId === undefined) {
    throw new Error("Usage: omega workflow dispatch-policy-receipt materialize-memory <receiptId> [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--memory-store .omega/memory.json]");
  }
  const receipt = await new FileWorkflowDispatchPolicyPromotionReceiptStore(receiptStorePath).get(receiptId);
  if (receipt === undefined) {
    throw new Error(`Workflow dispatch policy promotion receipt not found: ${receiptId}`);
  }
  const memory = openNamedMemoryFile(memoryStorePath);
  const result = await materializeWorkflowDispatchPolicyReceiptMemoryRecord(
    memory,
    receipt,
    workflowDispatchPolicyReceiptMemoryOptionsFromArgs(args)
  );
  printWorkflowDispatchPolicyReceiptMemoryMaterialization({
    receiptStorePath,
    memoryStorePath,
    receipt,
    record: result.record,
    created: result.created,
    json: hasFlag(args, "--json")
  });
  return 0;
}

async function materializeWorkflowDispatchPolicyReceiptMemoryRecord(
  memory: FileMemoryStore,
  receipt: WorkflowDispatchPolicyPromotionReceipt,
  options: Parameters<typeof workflowDispatchPolicyPromotionReceiptToMemoryRecordInput>[1]
): Promise<{ readonly created: boolean; readonly record: MemoryRecord }> {
  // Idempotent per tenancy: only a copy in exactly the scope and ids this run writes (ingestion's sameTenancy) is
  // "already there". The receipt names no tenant, so another workspace's or user's copy is never returned instead. The input reads a null-prototype copy of the options, so an id only a polluted Object.prototype holds is no part of this run's tenancy.
  const input = workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(receipt, Object.assign(Object.create(null) as NonNullable<typeof options>, options));
  const existing = (await memory.list()).find((record) =>
    isWorkflowDispatchPolicyPromotionReceiptMemoryRecord(record, receipt) && sameTenancy(record, input)
  );
  if (existing !== undefined) {
    return { created: false, record: existing };
  }
  const record = await memory.put(input);
  return { created: true, record };
}

function workflowDispatchPolicyReceiptStorePath(args: string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--receipt-store") ??
    valueAfter(args, "--dispatch-policy-receipt-store") ??
    ".omega/workflow-dispatch-policy-promotion-receipts.json";
}

function workflowDispatchPolicyReceiptMemoryStorePath(args: string[]): string {
  return valueAfter(args, "--memory-store") ?? ".omega/memory.json";
}

function workflowDispatchPolicyReceiptMemoryOptionsFromArgs(
  args: string[]
): Parameters<typeof workflowDispatchPolicyPromotionReceiptToMemoryRecordInput>[1] {
  const metadata = jsonObjectArg(args, "--metadata-json");
  const tags = valuesAfter(args, "--tag");
  return {
    scope: workflowDispatchPolicyReceiptMemoryScopeFromArgs(args),
    ...(tags.length > 0 ? { tags } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(valueAfter(args, "--owner-id") !== undefined ? { ownerId: valueAfter(args, "--owner-id")! } : {}),
    ...(valueAfter(args, "--user-id") !== undefined ? { ownerId: valueAfter(args, "--user-id")! } : {}),
    ...(valueAfter(args, "--workspace-id") !== undefined ? { workspaceId: valueAfter(args, "--workspace-id")! } : {}),
    ...(valueAfter(args, "--agent-id") !== undefined ? { agentId: valueAfter(args, "--agent-id")! } : {}),
    ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {})
  };
}

function workflowDispatchPolicyReceiptMemoryScopeFromArgs(args: string[]): MemoryScope {
  const value = valueAfter(args, "--scope") ?? valueAfter(args, "--memory-scope") ?? "agent";
  if (
    value === "global" ||
    value === "org" ||
    value === "workspace" ||
    value === "agent" ||
    value === "user" ||
    value === "session"
  ) {
    return value;
  }
  throw new Error(`Unsupported memory scope: ${value}`);
}

async function workflowDispatchPolicyReceiptInputFromArgs(
  args: string[]
): Promise<WorkflowDispatchPolicyPromotionReceiptInput> {
  const candidateId = requiredArg(valueAfter(args, "--candidate-id"), "--candidate-id");
  const policyPatch = await requiredTextArg(args, "--policy-patch", "--policy-patch-file");
  const evidence = await requiredTextArg(args, "--evidence", "--evidence-file");
  const promotionGate = requiredArg(valueAfter(args, "--promotion-gate"), "--promotion-gate");
  const expectedScore = requiredNumberArg(args, "--expected-score");
  const scoreDelta = requiredNumberArg(args, "--score-delta");
  const currentScore = optionalNumber(args, "--current-score");
  const metadata = jsonObjectArg(args, "--metadata-json");
  return {
    ...(valueAfter(args, "--receipt-id") !== undefined ? { receiptId: valueAfter(args, "--receipt-id")! } : {}),
    candidateId,
    ...(valueAfter(args, "--memory-id") !== undefined ? { memoryId: valueAfter(args, "--memory-id")! } : {}),
    ...(valueAfter(args, "--promoted-at") !== undefined ? { promotedAt: valueAfter(args, "--promoted-at")! } : {}),
    policyPatch,
    evidence,
    promotionGate,
    ...(currentScore !== undefined ? { currentScore } : {}),
    expectedScore,
    scoreDelta,
    ...(valueAfter(args, "--route") !== undefined ? { route: valueAfter(args, "--route")! } : {}),
    ...(valueAfter(args, "--reviewer") !== undefined ? { reviewerId: valueAfter(args, "--reviewer")! } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function workflowDispatchPolicyReceiptInputFromJson(
  value: unknown,
  source: string
): WorkflowDispatchPolicyPromotionReceiptInput {
  if (!isJsonObject(value)) {
    throw new Error(`Dispatch policy promotion receipt must be a JSON object: ${source}`);
  }
  const raw = isJsonObject(value.receipt) ? value.receipt : value;
  const candidateId = requiredJsonString(raw, "candidateId", source);
  const policyPatch = requiredJsonString(raw, "policyPatch", source, "policy_patch");
  const evidence = requiredJsonString(raw, "evidence", source);
  const promotionGate = requiredJsonString(raw, "promotionGate", source, "promotion_gate");
  const expectedScore = requiredJsonNumber(raw, "expectedScore", source, "expected_score");
  const scoreDelta = requiredJsonNumber(raw, "scoreDelta", source, "score_delta");
  return {
    ...(jsonString(raw, "receiptId", "receipt_id", "id") !== undefined ? { receiptId: jsonString(raw, "receiptId", "receipt_id", "id")! } : {}),
    candidateId,
    ...(jsonString(raw, "memoryId", "memory_id") !== undefined ? { memoryId: jsonString(raw, "memoryId", "memory_id")! } : {}),
    ...(jsonString(raw, "promotedAt", "promoted_at") !== undefined ? { promotedAt: jsonString(raw, "promotedAt", "promoted_at")! } : {}),
    policyPatch,
    evidence,
    promotionGate,
    ...(jsonNumber(raw, "currentScore", "current_score") !== undefined ? { currentScore: jsonNumber(raw, "currentScore", "current_score")! } : {}),
    expectedScore,
    scoreDelta,
    ...(jsonString(raw, "route") !== undefined ? { route: jsonString(raw, "route")! } : {}),
    ...(jsonString(raw, "reviewerId", "reviewer") !== undefined ? { reviewerId: jsonString(raw, "reviewerId", "reviewer")! } : {}),
    tags: jsonStringList(raw, "tags", "tag"),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  };
}

function printWorkflowDispatchPolicyReceipt(input: {
  readonly storePath: string;
  readonly receipt: WorkflowDispatchPolicyPromotionReceipt;
  readonly json: boolean;
}): void {
  const summary = summarizeWorkflowDispatchPolicyPromotionReceipt(input.receipt);
  if (input.json) {
    writeJson({
      store: input.storePath,
      receipt: workflowDispatchPolicyPromotionReceiptToJson(input.receipt),
      summary
    });
    return;
  }

  const lines = [
    `Workflow dispatch policy promotion receipt: ${input.receipt.receiptId}`,
    `Store: ${input.storePath}`,
    `Candidate: ${input.receipt.candidateId}`,
    `Memory: ${input.receipt.memoryId}`,
    input.receipt.route ? `Route: ${input.receipt.route}` : undefined,
    input.receipt.reviewerId ? `Reviewer: ${input.receipt.reviewerId}` : undefined,
    `Expected score: ${input.receipt.expectedScore}`,
    `Score delta: ${input.receipt.scoreDelta}`,
    `Fingerprint: ${input.receipt.fingerprint}`
  ].filter((line): line is string => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowDispatchPolicyReceiptList(input: {
  readonly storePath: string;
  readonly receipts: readonly WorkflowDispatchPolicyPromotionReceipt[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      store: input.storePath,
      count: input.receipts.length,
      receipts: input.receipts.map(workflowDispatchPolicyPromotionReceiptToJson),
      summaries: input.receipts.map(summarizeWorkflowDispatchPolicyPromotionReceipt)
    });
    return;
  }

  const lines = [
    `Workflow dispatch policy promotion receipts: ${input.receipts.length}`,
    `Store: ${input.storePath}`,
    "",
    ...input.receipts.map((receipt) =>
      `- ${receipt.receiptId}: candidate=${receipt.candidateId} memory=${receipt.memoryId} score=${receipt.expectedScore} delta=${receipt.scoreDelta}`
    )
  ];
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowDispatchPolicyReceiptMemoryMaterialization(input: {
  readonly receiptStorePath: string;
  readonly memoryStorePath: string;
  readonly receipt: WorkflowDispatchPolicyPromotionReceipt;
  readonly record: MemoryRecord;
  readonly created: boolean;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      receiptStore: input.receiptStorePath,
      memoryStore: input.memoryStorePath,
      created: input.created,
      receipt: workflowDispatchPolicyPromotionReceiptToJson(input.receipt),
      summary: summarizeWorkflowDispatchPolicyPromotionReceipt(input.receipt),
      record: input.record
    });
    return;
  }
  writeWorkflowOutput(workflowOutputWriter("stdout"), {
    lines: [
      `Workflow dispatch policy memory: ${input.created ? "created" : "existing"}`,
      `Receipt store: ${input.receiptStorePath}`,
      `Memory store: ${input.memoryStorePath}`,
      `Receipt: ${input.receipt.receiptId}`,
      `Memory record: ${input.record.id}`
    ]
  });
}

function printWorkflowDispatchPolicyReceiptHelp(): void {
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines: `omega workflow dispatch-policy-receipt

Commands:
  save --candidate-id candidate --policy-patch "..." --evidence "..." --promotion-gate "..." --expected-score 72 --score-delta 18 [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--json]
  save receipt.json [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--json]
  list [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--candidate-id id] [--route route] [--reviewer id] [--json]
  get <receiptId> [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--json]
  materialize-memory <receiptId> [--memory-store .omega/memory.json] [--scope agent] [--agent-id id] [--json]

Dispatch policy receipts turn reviewed routing or team-optimization lessons into promotion evidence, then optionally materialize that lesson as provenance-bound procedural memory.
`.trimEnd().split("\n") });
}

async function requiredTextArg(args: string[], textFlag: string, fileFlag: string): Promise<string> {
  const inline = valueAfter(args, textFlag);
  if (inline !== undefined && inline.trim()) {
    return inline.trim();
  }
  const filePath = valueAfter(args, fileFlag);
  if (filePath !== undefined) {
    const text = (await readFile(filePath, "utf8")).trim();
    if (text) {
      return text;
    }
  }
  throw new Error(`Missing required ${textFlag} or ${fileFlag}.`);
}

function requiredArg(value: string | undefined, flag: string): string {
  if (value === undefined || !value.trim()) {
    throw new Error(`Missing required ${flag}.`);
  }
  return value.trim();
}

function requiredNumberArg(args: string[], flag: string): number {
  const value = optionalNumber(args, flag);
  if (value === undefined) {
    throw new Error(`Missing required ${flag}.`);
  }
  return value;
}

function requiredJsonString(value: JsonObject, key: string, source: string, ...aliases: string[]): string {
  const text = jsonString(value, key, ...aliases);
  if (text === undefined) {
    throw new Error(`Dispatch policy promotion receipt ${key} is required in ${source}.`);
  }
  return text;
}

function requiredJsonNumber(value: JsonObject, key: string, source: string, ...aliases: string[]): number {
  const number = jsonNumber(value, key, ...aliases);
  if (number === undefined) {
    throw new Error(`Dispatch policy promotion receipt ${key} is required in ${source}.`);
  }
  return number;
}

function jsonString(value: JsonObject, key: string, ...aliases: string[]): string | undefined {
  for (const candidate of [key, ...aliases]) {
    const item = value[candidate];
    if (typeof item === "string" && item.trim()) {
      return item.trim();
    }
  }
  return undefined;
}

function jsonNumber(value: JsonObject, key: string, ...aliases: string[]): number | undefined {
  for (const candidate of [key, ...aliases]) {
    const item = value[candidate];
    if (typeof item === "number" && Number.isFinite(item)) {
      return item;
    }
  }
  return undefined;
}

function jsonStringList(value: JsonObject, key: string, ...aliases: string[]): string[] {
  for (const candidate of [key, ...aliases]) {
    const item = value[candidate];
    if (Array.isArray(item)) {
      return item.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
    }
    if (typeof item === "string" && item.trim()) {
      return item.split(",").map((entry) => entry.trim()).filter(Boolean);
    }
  }
  return [];
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: string[], valueFlags: readonly string[] = []): string[] {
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

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected integer for ${flag}: ${value}`);
  }
  return parsed;
}

function optionalNumber(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected number for ${flag}: ${value}`);
  }
  return parsed;
}

function jsonObjectArg(args: string[], flag: string): JsonObject | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`Expected JSON object for ${flag}`);
  }
  return parsed;
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return (await import("./run-spec-file.js")).readJsonInput(filePath, "omega workflow");
}

function writeJson(value: unknown): void {
  writeWorkflowOutput(workflowOutputWriter("stdout"), { json: value });
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowOutputWriter } from "./workflow-output.js"; import { openNamedMemoryFile } from "./project-memory-store.js";
