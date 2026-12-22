import type {
  JsonObject,
  MemoryBlock,
  MemoryConnector,
  MemoryConflictPolicyReviewOptions,
  MemoryLink,
  MemoryOperation,
  MemoryOperationActor,
  MemoryRecord,
  MemorySearchResult,
  MemoryStore
} from "@omega/core";
import {
  createMemoryConflictPolicyReview,
  createMemoryConflictReview,
  memoryConflictPolicyReviewToJson,
  memoryConflictReviewToJson
} from "@omega/core";
import {
  forgetUserFactsReport,
  planForgetTargets,
  restoreForgottenRecords,
  type ForgetFailure, type ForgottenFact,
  isLearnedConvention,
  listProjectMemoryRecords,
  recordBelongsToProject as recordBelongsToSharedProject,
  rememberVerifiedUserFact,
  userScopedQuery,
  type MemoryProjectScope
} from "./memory-operator.js";
import type { ChatMemoryPolicy } from "./config.js"; import { eraseForgottenFiles, type ChatFilesPlace } from "./forget-original-files.js";
import { ownField } from "../own-fields.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type {
  ChatAuditView,
  ChatCommandIo,
  ChatLearnedView,
  ChatMemoryRecordView
} from "./types.js";
import { chatOutputColumns } from "./terminal-io.js";
import { type ChatStyle, chatStyle, resolveChatColor, sectionRule } from "./theme.js";
import { oneLine, truncateText, writeOut } from "./utils.js"; import { memoryRankingPhrase } from "../memory-ranking-words.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import {
  formatLivingMemoryStatusLine,
  type LivingMemoryTelemetry
} from "./living-memory-bridge.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { chatMemoryBackendStatuses, type ChatMemoryBackendStatus } from "./routed-memory-store.js";

const TRANSPARENCY_COMMANDS = new Set([
  "/memory",
  "/memories",
  "/learned",
  "/audit",
  "/rollback",
  "/remember",
  "/recall",
  "/forget"
]);
const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const MEMORY_TRANSPARENCY_PROTOCOL = "omega-chat-memory-transparency/v0";
const MEMORY_SEARCH_BRIDGE_PROTOCOL = "omega-chat-memory-search-bridge/v0";
const MEMORY_TRANSPARENCY_SURFACE = "memory-transparency-surface";
const MEMORY_SEARCH_LIMIT = 8;
const ROLLBACK_ACTOR_USER = "operator";
const RECORD_SOURCE_METADATA_KEYS = [
  "runId",
  "sourceRunId",
  "sessionId",
  "projectId",
  "via",
  "gateDecision",
  "gateFingerprint",
  "gateId"
] as const;

export interface MemoryTransparencySlashCommandInput {
  readonly memory: MemoryStore;
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentId: string;
  /** the chat's `--user`. */
  readonly userId?: string; /** Where `/forget` finds the original files of ingested documents. */ readonly files?: ChatFilesPlace;
  /** The effective chat-config recall filter, if one was configured. */
  readonly memoryPolicy?: ChatMemoryPolicy;
  readonly json: boolean;
  readonly io: ChatCommandIo;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Optional live Living Memory telemetry (recall, episodes, dreams, TrajectDB count). */
  readonly getLivingMemoryTelemetry?: () => LivingMemoryTelemetry | undefined;
}

export interface ChatMemoryTransparencyStatusInput {
  readonly memory: MemoryStore;
  readonly projectId: string;
  readonly sessionId: string;
  readonly agentId: string;
  /** the chat's `--user`. */
  readonly userId?: string; /** See {@link MemoryTransparencySlashCommandInput.files}. */ readonly files?: ChatFilesPlace;
}

type TransparencyContext = MemoryTransparencySlashCommandInput;
type TransparencyCommandName = "memory" | "memory-search" | "memory-ops" | "memory-conflicts" | "memory-conflict-policy" | "memory-policy" | "learned" | "audit" | "rollback" | "remember" | "recall" | "forget";
type MemorySubcommand = "search" | "ops" | "conflicts" | "conflict-policy" | "policy";

export interface MemoryScopeStatus {
  readonly visible: readonly ["workspace", "session"];
  readonly labels: {
    readonly workspace: "project";
    readonly session: "session";
  };
  readonly counts: {
    readonly workspace: number;
    readonly session: number;
  };
  readonly projectId: string;
  readonly sessionId: string;
  readonly isolation: "fail-closed";
}

export interface MemoryCapabilityStatus {
  readonly searchSupported: boolean;
  readonly opsSupported: boolean;
  readonly rollbackSupported: boolean;
  readonly rollbackMode: "learned-conventions-only";
  readonly safety: {
    readonly noSecretReads: true;
    readonly noModelTurn: true;
    readonly noNetwork: true;
    readonly noServerStart: true;
    readonly contentBehavior: "existing-memory-content-only";
  };
}

export interface MemoryStatus {
  readonly summary: string;
  readonly recordCount: number;
  readonly learnedCount: number;
  readonly scopes: MemoryScopeStatus;
  readonly capabilities: MemoryCapabilityStatus;
  /** Present when chat is using configured per-scope or per-kind backends. */
  readonly backends?: readonly ChatMemoryBackendStatus[];
}

export interface ChatMemoryTransparencyStatusSnapshot {
  readonly records: readonly MemoryRecord[];
  readonly status: MemoryStatus;
}

interface ParsedTransparencyCommand {
  readonly token: string;
  readonly subcommand?: MemorySubcommand;
  readonly arg: string;
  readonly valueArgs: readonly string[];
  readonly inlineJson: boolean;
  readonly dryRun: boolean;
  readonly yes: boolean;
  readonly input: string;
  readonly unexpectedArgs?: string;
}

interface ForgetSessionState {
  lastSnapshots: MemoryRecord[];
  pendingQuery: string | undefined;
}

export function createMemoryTransparencySlashCommand<Ctx>(
  input: MemoryTransparencySlashCommandInput
): ChatSlashCommand<Ctx> {
  const forgetState: ForgetSessionState = { lastSnapshots: [], pendingQuery: undefined };
  return {
    name: "/memory",
    aliases: ["/memories", "/learned", "/audit", "/rollback", "/remember", "/recall", "/forget"],
    summary: "what I remember for this project — /remember <fact> · /recall · /forget <what>",
    source: "builtin",
    match: (line) => isTransparencyCommand(line),
    run: async (line) => {
      await handleTransparencyCommand(line, input, forgetState);
    }
  };
}

function isTransparencyCommand(line: string): boolean {
  const token = line.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return TRANSPARENCY_COMMANDS.has(token);
}

async function handleTransparencyCommand(line: string, ctx: TransparencyContext, forgetState: ForgetSessionState): Promise<void> {
  const parsed = parseTransparencyCommand(line);
  const commandCtx = parsed.inlineJson && !ctx.json ? { ...ctx, json: true } : ctx;
  if (parsed.unexpectedArgs !== undefined) {
    writeOut(commandCtx.io, formatUnexpectedTransparencyArgs(parsed.token, parsed.input, parsed.unexpectedArgs, commandCtx));
    return;
  }
  switch (parsed.token) {
    case "/memory":
    case "/memories":
      if (parsed.subcommand === "search") {
        await handleMemorySearch(parsed.arg, parsed.input, commandCtx);
        return;
      }
      if (parsed.subcommand === "ops") {
        await handleMemoryOps(parsed.arg, parsed.input, commandCtx);
        return;
      }
      if (parsed.subcommand === "conflicts") {
        await handleMemoryConflicts(parsed.input, commandCtx, parseMemoryConflictReviewOptions(parsed.valueArgs));
        return;
      }
      if (parsed.subcommand === "conflict-policy") {
        await handleMemoryConflictPolicy(parsed.input, commandCtx, parseMemoryConflictPolicyOptions(parsed.valueArgs));
        return;
      }
      if (parsed.subcommand === "policy") {
        await handleMemoryPolicy(parsed.input, commandCtx);
        return;
      }
      await handleMemoryInspect(parsed.input, commandCtx);
      return;
    case "/learned":
      await handleLearnedInspect(parsed.input, commandCtx);
      return;
    case "/audit":
      await handleAudit(parsed.arg, parsed.input, commandCtx);
      return;
    case "/rollback":
      await handleRollback(parsed.arg, parsed.input, commandCtx, parsed.dryRun);
      return;
    case "/remember":
      await handleRemember(parsed.arg, parsed.input, commandCtx);
      return;
    case "/recall":
      if (parsed.arg.length > 0) {
        await handleMemorySearch(parsed.arg, parsed.input, commandCtx);
        return;
      }
      await handleMemoryInspect(parsed.input, commandCtx);
      return;
    case "/forget":
      await handleForget(parsed.arg, parsed.input, commandCtx, parsed.yes, forgetState);
      return;
    default:
      return;
  }
}

function parseTransparencyCommand(line: string): ParsedTransparencyCommand {
  const input = line.trim();
  const [tokenRaw, ...rest] = input.split(/\s+/);
  const args = rest.filter((arg) => arg.length > 0);
  const token = (tokenRaw ?? "").toLowerCase();
  const inlineJson = args.includes("--json");
  const dryRun = token === "/rollback" && args.includes("--dry-run");
  const yes = token === "/forget" && (args.includes("--yes") || args.includes("-y"));
  const valueArgs = args.filter((arg) => arg !== "--json" && !(token === "/rollback" && arg === "--dry-run") && !(token === "/forget" && (arg === "--yes" || arg === "-y")));
  const subcommand = parseMemorySubcommand(token, valueArgs);
  const unexpectedArgs = parseUnexpectedTransparencyArgs(token, args, valueArgs);
  return {
    token,
    ...(subcommand !== undefined ? { subcommand } : {}),
    arg: subcommandArg(subcommand, valueArgs),
    valueArgs,
    inlineJson,
    dryRun,
    yes,
    input,
    ...(unexpectedArgs !== undefined ? { unexpectedArgs } : {})
  };
}

function parseMemorySubcommand(token: string, valueArgs: readonly string[]): MemorySubcommand | undefined {
  if (token !== "/memory" && token !== "/memories") {
    return undefined;
  }
  const head = valueArgs[0]?.toLowerCase();
  if (head === "search") {
    return "search";
  }
  if (head === "ops" || head === "operations") {
    return "ops";
  }
  if (head === "conflicts") {
    return "conflicts";
  }
  if (head === "conflict" && valueArgs[1]?.toLowerCase() === "policy") {
    return "conflict-policy";
  }
  if (head === "policy") {
    return "policy";
  }
  return undefined;
}

function subcommandArg(subcommand: MemorySubcommand | undefined, valueArgs: readonly string[]): string {
  if (subcommand === undefined) {
    return valueArgs.join(" ").trim();
  }
  if (subcommand === "conflict-policy") {
    return valueArgs.slice(2).join(" ").trim();
  }
  return valueArgs.slice(1).join(" ").trim();
}

function parseUnexpectedTransparencyArgs(
  token: string,
  args: readonly string[],
  valueArgs: readonly string[]
): string | undefined {
  if (token === "/memory" || token === "/memories") {
    const subcommand = parseMemorySubcommand(token, valueArgs);
    if (subcommand === "search") {
      return undefined;
    }
    if (subcommand === "ops") {
      return valueArgs.length > 2 ? args.join(" ") : undefined;
    }
    if (subcommand === "conflicts") {
      return validMemoryConflictReviewArgs(valueArgs) ? undefined : args.join(" ");
    }
    if (subcommand === "conflict-policy") {
      return validMemoryConflictPolicyArgs(valueArgs) ? undefined : args.join(" ");
    }
    if (subcommand === "policy") {
      return valueArgs.length === 1 ? undefined : args.join(" ");
    }
    return valueArgs.length > 0 ? args.join(" ") : undefined;
  }
  if (token === "/learned") {
    return valueArgs.length > 0 ? args.join(" ") : undefined;
  }
  if (token === "/audit" || token === "/rollback") {
    return valueArgs.length > 1 ? args.join(" ") : undefined;
  }
  if (token === "/remember" || token === "/forget") {
    return undefined;
  }
  if (token === "/recall") {
    return undefined;
  }
  return undefined;
}

function validMemoryConflictReviewArgs(valueArgs: readonly string[]): boolean {
  if (valueArgs[0]?.toLowerCase() !== "conflicts") {
    return false;
  }
  return valueArgs.slice(1).every((arg) => arg === "--include-resolved");
}

function validMemoryConflictPolicyArgs(valueArgs: readonly string[]): boolean {
  if (valueArgs[0]?.toLowerCase() !== "conflict" || valueArgs[1]?.toLowerCase() !== "policy") {
    return false;
  }
  for (let index = 2; index < valueArgs.length; index += 1) {
    const arg = valueArgs[index];
    if (arg === "--strict" || arg === "--include-resolved") {
      continue;
    }
    if (arg === "--reviewed-cluster") {
      if ((valueArgs[index + 1] ?? "").length === 0 || valueArgs[index + 1]?.startsWith("--")) {
        return false;
      }
      index += 1;
      continue;
    }
    return false;
  }
  return true;
}

function parseMemoryConflictReviewOptions(valueArgs: readonly string[]): { readonly includeResolved: boolean } {
  return { includeResolved: valueArgs.includes("--include-resolved") };
}

function parseMemoryConflictPolicyOptions(valueArgs: readonly string[]): {
  readonly includeResolved: boolean;
  readonly policy: MemoryConflictPolicyReviewOptions;
} {
  const reviewedClusterIds: string[] = [];
  for (let index = 2; index < valueArgs.length; index += 1) {
    const clusterId = valueArgs[index + 1];
    if (valueArgs[index] === "--reviewed-cluster" && clusterId !== undefined) {
      reviewedClusterIds.push(clusterId);
      index += 1;
    }
  }
  return {
    includeResolved: valueArgs.includes("--include-resolved"),
    policy: {
      mode: valueArgs.includes("--strict") ? "strict" : "review",
      ...(reviewedClusterIds.length > 0 ? { reviewedClusterIds } : {}),
      reviewerId: "chat-operator",
      metadata: { surface: MEMORY_TRANSPARENCY_SURFACE }
    }
  };
}

export async function recallProjectMemoryRecords(ctx: ChatMemoryTransparencyStatusInput): Promise<MemoryRecord[]> {
  return listProjectMemoryRecords(ctx.memory, transparencyScope(ctx));
}

export async function inspectChatMemoryTransparencyStatus(
  ctx: ChatMemoryTransparencyStatusInput,
): Promise<ChatMemoryTransparencyStatusSnapshot> {
  const records = await recallProjectMemoryRecords(ctx);
  return {
    records,
    status: memoryStatus(records, ctx),
  };
}

function transparencyScope(ctx: ChatMemoryTransparencyStatusInput): MemoryProjectScope {
  return { projectId: ctx.projectId, sessionId: ctx.sessionId, agentId: ctx.agentId, ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}), ...(ctx.files !== undefined ? { files: ctx.files } : {}) };
}

function recordBelongsToProject(record: MemoryRecord, ctx: ChatMemoryTransparencyStatusInput): boolean {
  return recordBelongsToSharedProject(record, transparencyScope(ctx));
}

async function handleMemoryInspect(input: string, ctx: TransparencyContext): Promise<void> {
  const records = await recallProjectMemoryRecords(ctx);
  const status = memoryStatus(records, ctx);
  const workflow = memoryWorkflowCockpit(ctx);
  const livingMemory = ctx.getLivingMemoryTelemetry?.();
  if (ctx.json) {
    const views = records.map((record) => toMemoryRecordView(record));
    writeOut(
      ctx.io,
      formatMemoryTransparencyReceipt("memory", input, ctx, {
        summary: status.summary,
        recordCount: status.recordCount,
        learnedCount: status.learnedCount,
        scopes: status.scopes,
        capabilities: status.capabilities,
        ...(livingMemory !== undefined ? { livingMemory } : {}),
        ...(workflow !== undefined ? { workflow } : {}),
        records: views
      }, false)
    );
    return;
  }
  writeOut(ctx.io, renderMemoryTable(records, ctx.projectId, status, {
    ...transparencyStyleOptions(ctx),
    ...(livingMemory !== undefined ? { livingMemory } : {}),
    ...(workflow !== undefined ? { workflow } : {})
  }));
}

async function handleMemoryPolicy(input: string, ctx: TransparencyContext): Promise<void> {
  const scopes = ctx.memoryPolicy?.scopes ?? [
    "workspace" as const,
    ...(ownField(ctx, "userId") !== undefined ? ["user" as const] : []),
    "session" as const
  ];
  const kinds = ctx.memoryPolicy?.kinds ?? ["working", "episodic", "semantic", "procedural", "preference"] as const;
  const body = {
    configured: ctx.memoryPolicy !== undefined,
    policy: {
      scopes: [...scopes],
      kinds: [...kinds]
    },
    source: ctx.memoryPolicy === undefined ? "chat defaults" : "chat config"
  };
  if (ctx.json) {
    writeOut(ctx.io, formatMemoryTransparencyReceipt("memory-policy", input, ctx, body, false));
    return;
  }
  writeOut(ctx.io,
    `\n  Memory policy · ${body.source}\n` +
    `  scopes: ${body.policy.scopes.length > 0 ? body.policy.scopes.join(", ") : "none"}\n` +
    `  kinds : ${body.policy.kinds.length > 0 ? body.policy.kinds.join(", ") : "none"}\n` +
    "  Edit `memoryPolicy` in chat.config.json; this policy only narrows recall.\n"
  );
}

async function handleRemember(fact: string, input: string, ctx: TransparencyContext): Promise<void> {
  if (fact.length === 0) {
    await handleMemoryInspect(input, ctx);
    return;
  }
  const result = await rememberVerifiedUserFact(ctx.memory, fact, transparencyScope(ctx), "slash-remember");
  writeOut(ctx.io, formatRememberReceipt({
    input,
    ctx,
    ok: result.ok,
    content: result.content,
    ...(result.masked !== undefined ? { masked: result.masked } : {}),
    ...(result.ok && result.id !== undefined
      ? { id: result.id, ...(result.checkedAgainst !== undefined ? { checkedAgainst: result.checkedAgainst } : {}) }
      : { reason: rememberFailureReason(result.failure) })
  }));
}

/**
 * Why a `/remember` did not stick, in the user's terms.
 *
 * "not-durable" is the one worth spelling out: the store took the write, said it succeeded, and then
 * could not read it back. Reporting that as a refusal would tell the user nothing was ever claimed to
 * be saved, when in fact the product's own write path claimed success and then lost the fact.
 */
function rememberFailureReason(failure: "empty" | "rejected" | "not-durable" | "poison-blocked" | undefined): string {
  if (failure === "not-durable") return "write reported success but the fact is not in the store";
  if (failure === "empty") return "there was nothing to remember";
  if (failure === "poison-blocked") {
    return "memory store refused instruction-shaped content; state it as a fact instead (for example, \"prefers pnpm\")";
  }
  return "memory store rejected the write";
}

async function handleForget(
  query: string,
  input: string,
  ctx: TransparencyContext,
  yes: boolean,
  forgetState: ForgetSessionState
): Promise<void> {
  if (query.length === 0) {
    writeOut(ctx.io, formatForgetMissingArgumentError(input, ctx));
    return;
  }
  const scope = transparencyScope(ctx);
  const lower = query.trim().toLowerCase();
  if (lower === "undo") {
    if (forgetState.lastSnapshots.length === 0) {
      writeOut(ctx.io, ctx.json
        ? formatMemoryTransparencyReceipt("forget", input, ctx, { action: "undo", ok: false, restored: [], reason: "nothing_to_undo" }, false)
        : "\n  Nothing to undo from /forget.\n");
      return;
    }
    const { restored, failed } = await restoreForgottenRecords(ctx.memory, forgetState.lastSnapshots, scope);
    if (restored.length > 0 && failed.length === 0) {
      forgetState.lastSnapshots = [];
    }
    writeOut(ctx.io, ctx.json
      ? formatMemoryTransparencyReceipt("forget", input, ctx, { action: "undo", ok: failed.length === 0, restored, failed }, restored.length > 0)
      : `\n  Restored ${restored.length} forgotten fact${restored.length === 1 ? "" : "s"}:\n${restored.map((r) => `    • ${r.content}`).join("\n")}\n`);
    return;
  }
  if (lower === "cancel") {
    forgetState.pendingQuery = undefined;
    writeOut(ctx.io, ctx.json
      ? formatMemoryTransparencyReceipt("forget", input, ctx, { action: "cancel", ok: true }, false)
      : "\n  Cancelled pending /forget; nothing was erased.\n");
    return;
  }
  let effectiveQuery = query;
  let confirmed = yes;
  if (lower === "confirm") {
    if (forgetState.pendingQuery === undefined) {
      writeOut(ctx.io, ctx.json
        ? formatMemoryTransparencyReceipt("forget", input, ctx, { action: "confirm", ok: false, reason: "no_pending_forget" }, false)
        : "\n  No pending /forget to confirm. Run /forget <query> first.\n");
      return;
    }
    effectiveQuery = forgetState.pendingQuery;
    forgetState.pendingQuery = undefined;
    confirmed = true;
  }
  if (!confirmed) {
    const plan = await planForgetTargets(ctx.memory, effectiveQuery, scope);
    if (plan.all.length === 0) {
      writeOut(ctx.io, formatForgetReceipt({ input, ctx, query: effectiveQuery, erased: [], failed: [] }));
      return;
    }
    const files = await eraseForgottenFiles(plan.all, ctx.memory, ctx.files, true);
    const previewLines = [
      ...plan.all.map((r) => `    • ${r.content}${plan.derived.some((d) => d.id === r.id) ? " [derived]" : ""}`), ...files.lines.map((line) => `  ${line}`)
    ];
    if (typeof ctx.io.confirm === "function" && !ctx.json) {
      writeOut(ctx.io, `\n  /forget preview (${plan.all.length} match${plan.all.length === 1 ? "" : "es"}):\n${previewLines.join("\n")}\n`);
      const ok = await ctx.io.confirm({
        command: `/forget ${effectiveQuery}`,
        detail: `Erase ${plan.all.length} remembered record${plan.all.length === 1 ? "" : "s"}?`,
        risk: "moderate",
        grants: []
      });
      if (!ok) {
        writeOut(ctx.io, "\n  Cancelled; nothing was forgotten.\n");
        return;
      }
      confirmed = true;
    } else {
      forgetState.pendingQuery = effectiveQuery;
      writeOut(ctx.io, ctx.json
        ? formatMemoryTransparencyReceipt("forget", input, ctx, {
            query: effectiveQuery,
            requiresConfirmation: true,
            count: 0,
            erased: [],
            preview: plan.all.map((r) => ({ id: r.id, content: r.content, derived: plan.derived.some((d) => d.id === r.id), ...(files.receipts.has(r.id) ? { mediaFiles: files.receipts.get(r.id)! } : {}) })),
            next: `/forget ${effectiveQuery} --yes`
          }, false)
        : `\n  /forget preview — ${plan.all.length} match${plan.all.length === 1 ? "" : "es"} (nothing erased yet):\n${previewLines.join("\n")}\n  Confirm with \`/forget confirm\` or \`/forget ${effectiveQuery} --yes\`, or \`/forget cancel\`.\n`);
      return;
    }
  }
  const { erased, failed, snapshots, fileLines } = await forgetUserFactsReport(ctx.memory, effectiveQuery, scope);
  if (snapshots !== undefined && snapshots.length > 0) {
    forgetState.lastSnapshots = [...snapshots];
  }
  forgetState.pendingQuery = undefined;
  writeOut(ctx.io, formatForgetReceipt({
    input,
    ctx,
    query: effectiveQuery,
    erased, ...(fileLines !== undefined ? { fileLines } : {}),
    failed
  }));
}

async function handleMemorySearch(query: string, input: string, ctx: TransparencyContext): Promise<void> {
  if (query.length === 0) {
    writeOut(ctx.io, formatMemorySubcommandMissingArgumentError("search", input, "missing memory search query", ctx));
    return;
  }
  if (typeof ctx.memory.search !== "function") {
    writeOut(ctx.io, formatMemorySearchGuidanceReceipt(query, input, ctx, "memory store does not expose search()"));
    return;
  }
  let results: MemorySearchResult[] = [];
  try {
    results = await ctx.memory.search({
      text: query,
      ...userScopedQuery(["workspace", "session"] as const, ctx),
      workspaceId: ctx.projectId,
      agentId: ctx.agentId,
      sessionId: ctx.sessionId,
      limit: MEMORY_SEARCH_LIMIT
    });
  } catch {
    writeOut(ctx.io, formatMemorySearchGuidanceReceipt(query, input, ctx, "memory search failed for the current chat store"));
    return;
  }
  const scoped = results.filter((result) => recordBelongsToProject(result.record, ctx));
  if (ctx.json) {
    writeOut(
      ctx.io,
      formatMemoryTransparencyReceipt("memory-search", input, ctx, {
        sourceCommand: input,
        query,
        count: scoped.length,
        commandOnly: true,
        topLevelCommand: memorySearchTopLevelCommand(query, ctx),
        bridge: memorySearchBridge(query, input, ctx, "searched"),
        contentPolicy: memorySearchContentPolicy(scoped.length),
        next: memorySearchNext(query, ctx),
        safety: memorySearchSafety(),
        results: scoped.map((result) => toMemorySearchResultView(result))
      }, false)
    );
    return;
  }
  writeOut(ctx.io, renderMemorySearchResults(query, scoped, ctx));
}

async function handleMemoryOps(id: string, input: string, ctx: TransparencyContext): Promise<void> {
  if (id.length === 0) {
    writeOut(ctx.io, formatMemorySubcommandMissingArgumentError("ops", input, "missing memory record id", ctx));
    return;
  }
  const record = (await recallProjectMemoryRecords(ctx)).find((candidate) => candidate.id === id);
  if (record === undefined) {
    writeOut(ctx.io, formatMemorySubcommandNotFoundError("ops", input, id, `No memory record with id '${id}' in project ${ctx.projectId}.`, ctx));
    return;
  }
  const connector = ctx.memory as Partial<MemoryConnector>;
  if (typeof connector.listOperations !== "function") {
    writeOut(ctx.io, formatMemoryOpsGuidanceReceipt(id, input, ctx, "current chat memory store does not expose MemoryConnector.listOperations"));
    return;
  }
  let ops: MemoryOperation[] = [];
  try {
    ops = await connector.listOperations({ memoryId: id, limit: 25 });
  } catch {
    writeOut(ctx.io, formatMemoryOpsGuidanceReceipt(id, input, ctx, "memory operation log failed for the current chat store"));
    return;
  }
  const sorted = [...ops].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  if (ctx.json) {
    writeOut(
      ctx.io,
      formatMemoryTransparencyReceipt("memory-ops", input, ctx, {
        id,
        operationLogSupported: true,
        count: sorted.length,
        contentSnapshotsIncluded: false,
        topLevelCommand: memoryOpsTopLevelCommand(id),
        ops: sorted.map((op) => toMemoryOperationView(op))
      }, false)
    );
    return;
  }
  writeOut(ctx.io, renderMemoryOps(id, sorted, ctx));
}

async function handleMemoryConflicts(
  input: string,
  ctx: TransparencyContext,
  options: { readonly includeResolved: boolean }
): Promise<void> {
  const connector = memoryConflictConnector(ctx.memory);
  if (connector === undefined) {
    writeOut(ctx.io, formatMemoryConflictGuidanceReceipt("memory-conflicts", input, ctx, "current chat memory store does not expose MemoryConnector.listBlocks/listLinks"));
    return;
  }
  const scoped = await memoryConflictReviewInput(connector, ctx);
  const review = createMemoryConflictReview({
    ...scoped,
    includeResolved: options.includeResolved
  });
  if (ctx.json) {
    writeOut(
      ctx.io,
      formatMemoryTransparencyReceipt("memory-conflicts", input, ctx, {
        conflictReviewSupported: true,
        includeResolved: options.includeResolved,
        contentBehavior: "existing-memory-content-previews-only",
        counts: {
          records: scoped.records.length,
          blocks: scoped.blocks.length,
          links: scoped.links.length,
          conflicts: review.stats.total,
          clusters: review.stats.clusters
        },
        topLevelCommand: memoryConflictsTopLevelCommand(ctx, options.includeResolved),
        policyCommand: "/memory conflict policy --json",
        review: memoryConflictReviewToJson(review),
        next: {
          policy: "/memory conflict policy --json",
          strictPolicy: "/memory conflict policy --strict --json",
          topLevel: memoryConflictsTopLevelCommand(ctx, options.includeResolved)
        }
      }, false)
    );
    return;
  }
  writeOut(ctx.io, renderMemoryConflicts(review.stats, ctx, options.includeResolved));
}

async function handleMemoryConflictPolicy(
  input: string,
  ctx: TransparencyContext,
  options: {
    readonly includeResolved: boolean;
    readonly policy: MemoryConflictPolicyReviewOptions;
  }
): Promise<void> {
  const connector = memoryConflictConnector(ctx.memory);
  if (connector === undefined) {
    writeOut(ctx.io, formatMemoryConflictGuidanceReceipt("memory-conflict-policy", input, ctx, "current chat memory store does not expose MemoryConnector.listBlocks/listLinks"));
    return;
  }
  const scoped = await memoryConflictReviewInput(connector, ctx);
  const review = createMemoryConflictReview({
    ...scoped,
    includeResolved: options.includeResolved
  });
  const policy = createMemoryConflictPolicyReview(review, options.policy);
  if (ctx.json) {
    writeOut(
      ctx.io,
      formatMemoryTransparencyReceipt("memory-conflict-policy", input, ctx, {
        conflictReviewSupported: true,
        includeResolved: options.includeResolved,
        contentBehavior: "existing-memory-content-previews-only",
        counts: {
          records: scoped.records.length,
          blocks: scoped.blocks.length,
          links: scoped.links.length,
          conflicts: review.stats.total,
          clusters: review.stats.clusters
        },
        topLevelCommand: memoryConflictPolicyTopLevelCommand(ctx, options),
        review: memoryConflictReviewToJson(review),
        policy: memoryConflictPolicyReviewToJson(policy),
        next: {
          conflicts: "/memory conflicts --json",
          strictPolicy: "/memory conflict policy --strict --json",
          topLevel: memoryConflictPolicyTopLevelCommand(ctx, options)
        }
      }, false)
    );
    return;
  }
  writeOut(ctx.io, renderMemoryConflictPolicy(policy.status, policy.risk, policy.gates.length, review.stats.total, ctx));
}

async function handleLearnedInspect(input: string, ctx: TransparencyContext): Promise<void> {
  const learned = (await recallProjectMemoryRecords(ctx)).filter(isLearnedConvention);
  if (ctx.json) {
    const views = learned.map((record) => toLearnedView(record));
    writeOut(ctx.io, formatMemoryTransparencyReceipt("learned", input, ctx, { conventions: views }, false));
    return;
  }
  writeOut(ctx.io, renderLearnedTable(learned, ctx.projectId, transparencyStyleOptions(ctx)));
}

async function handleAudit(id: string, input: string, ctx: TransparencyContext): Promise<void> {
  if (id.length === 0) {
    writeOut(ctx.io, formatTransparencyMissingArgumentError("/audit", input, "missing memory record id", ctx));
    return;
  }
  const record = (await recallProjectMemoryRecords(ctx)).find((candidate) => candidate.id === id);
  if (record === undefined) {
    if (ctx.json) {
      writeOut(ctx.io, formatTransparencyCommandError("/audit", input, id, "not-found", `No memory record with id '${id}' in project ${ctx.projectId}.`, ctx));
      return;
    }
    writeOut(ctx.io, auditNotFound(id, ctx));
    return;
  }
  const ops = await projectRecordOps(ctx.memory, id);
  if (ctx.json) {
    const view = toAuditView(record, ops);
    writeOut(ctx.io, formatMemoryTransparencyReceipt("audit", input, ctx, { audit: view }, false));
    return;
  }
  writeOut(ctx.io, renderAuditCard(record, ops));
}

async function handleRollback(id: string, input: string, ctx: TransparencyContext, dryRun: boolean): Promise<void> {
  if (id.length === 0) {
    writeOut(ctx.io, formatTransparencyMissingArgumentError("/rollback", input, "missing stored-convention id", ctx));
    return;
  }
  const record = (await recallProjectMemoryRecords(ctx)).find((candidate) => candidate.id === id);
  if (record === undefined) {
    if (ctx.json) {
      writeOut(ctx.io, formatTransparencyCommandError("/rollback", input, id, "not-found", `No stored convention with id '${id}' in project ${ctx.projectId}.`, ctx));
      return;
    }
    writeOut(ctx.io, `\n  \u26a0 cannot roll back ${id}: no stored convention with that id in project ${ctx.projectId}.\n`);
    return;
  }
  if (!isLearnedConvention(record)) {
    if (ctx.json) {
      writeOut(ctx.io, formatTransparencyCommandError("/rollback", input, id, "not-learned", `Memory record '${id}' is not a convention record.`, ctx));
      return;
    }
    writeOut(ctx.io, `\n  \u26a0 cannot roll back ${id}: no stored convention with that id in project ${ctx.projectId}.\n`);
    return;
  }
  const actor: MemoryOperationActor = { agentId: ctx.agentId, userId: ROLLBACK_ACTOR_USER };
  if (dryRun) {
    if (ctx.json) {
      writeOut(ctx.io, formatRollbackDryRunReceipt(id, input, ctx, record, actor));
      return;
    }
    writeOut(ctx.io, renderRollbackDryRun(record, actor, ctx));
    return;
  }
  let removed = false;
  try {
    removed = await ctx.memory.delete(id, { actor, identity: record }); // as the record's own owner: it removes that record and no other
  } catch {
    removed = false;
  }
  if (ctx.json) {
    writeOut(
      ctx.io,
      formatMemoryTransparencyReceipt("rollback", input, ctx, {
        id,
        rolledBack: removed,
        contentIncluded: false,
        conventionIncluded: false,
        next: {
          audit: `/audit ${id} --json`,
          learned: "/learned --json"
        }
      }, removed)
    );
    return;
  }
  if (!removed) {
    writeOut(ctx.io, `\n  \u26a0 rollback of ${id} did not apply (already removed?). Nothing changed.\n`);
    return;
  }
  writeOut(
    ctx.io,
    `\n  \u2713 rolled back ${id} \u2014 "${truncateText(record.content, 60)}". Removed from project memory.` +
      `\n     delete actor ${actor.userId}; use /audit for available history or /correct to submit it again.\n`
  );
}

async function projectRecordOps(memory: MemoryStore, recordId: string): Promise<MemoryOperation[]> {
  const connector = memory as Partial<MemoryConnector>;
  if (typeof connector.listOperations !== "function") {
    return [];
  }
  try {
    const ops = await connector.listOperations({ memoryId: recordId });
    return [...ops].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  } catch {
    return [];
  }
}

function memoryConflictConnector(memory: MemoryStore): Pick<MemoryConnector, "listBlocks" | "listLinks"> | undefined {
  const connector = memory as Partial<MemoryConnector>;
  if (typeof connector.listBlocks !== "function" || typeof connector.listLinks !== "function") {
    return undefined;
  }
  return {
    listBlocks: connector.listBlocks.bind(connector),
    listLinks: connector.listLinks.bind(connector)
  };
}

async function memoryConflictReviewInput(
  connector: Pick<MemoryConnector, "listBlocks" | "listLinks">,
  ctx: TransparencyContext
): Promise<{ readonly records: readonly MemoryRecord[]; readonly blocks: readonly MemoryBlock[]; readonly links: readonly MemoryLink[] }> {
  const [records, blocks, links] = await Promise.all([
    recallProjectMemoryRecords(ctx),
    connector.listBlocks(),
    connector.listLinks()
  ]);
  return {
    records,
    blocks: blocks.filter((block) => memoryBlockBelongsToChatScope(block, ctx)),
    links
  };
}

function memoryBlockBelongsToChatScope(block: MemoryBlock, ctx: Pick<TransparencyContext, "projectId" | "agentId">): boolean {
  if (block.workspaceId !== undefined) {
    return block.workspaceId === ctx.projectId;
  }
  if (block.agentIds.includes(ctx.agentId)) {
    return true;
  }
  return block.scope === "workspace" && block.workspaceId === ctx.projectId;
}

function toMemoryRecordView(record: MemoryRecord): ChatMemoryRecordView & {
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly source?: JsonObject;
} {
  const source = recordSourceMetadata(record);
  return {
    id: record.id,
    scope: record.scope,
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
    ...(record.workspaceId !== undefined ? { workspaceId: record.workspaceId, projectId: record.workspaceId } : {}),
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    createdAt: record.createdAt,
    content: record.content,
    tags: record.tags,
    learned: isLearnedConvention(record),
    ...(source !== undefined ? { source } : {})
  };
}

function toLearnedView(record: MemoryRecord): ChatLearnedView & {
  readonly sessionId?: string;
  readonly source?: JsonObject;
} {
  const meta = record.metadata ?? {};
  const source = recordSourceMetadata(record);
  return {
    id: record.id,
    convention: record.content,
    ...(record.workspaceId !== undefined ? { projectId: record.workspaceId } : {}),
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    createdAt: record.createdAt,
    provenanceClass: provenanceClass(record),
    ...(typeof meta.via === "string" ? { via: meta.via } : {}),
    ...(typeof meta.gateDecision === "string" ? { gateDecision: meta.gateDecision } : {}),
    ...(typeof meta.gateFingerprint === "string" ? { gateFingerprint: meta.gateFingerprint } : {}),
    ...(source !== undefined ? { source } : {})
  };
}

function toAuditView(record: MemoryRecord, ops: readonly MemoryOperation[]): ChatAuditView & {
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly source?: JsonObject;
} {
  const source = recordSourceMetadata(record);
  return {
    id: record.id,
    scope: record.scope,
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
    ...(record.workspaceId !== undefined ? { projectId: record.workspaceId } : {}),
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    content: record.content,
    createdAt: record.createdAt,
    learned: isLearnedConvention(record),
    provenance: recordProvenance(record),
    ...(source !== undefined ? { source } : {}),
    ops: ops.map((op) => ({
      kind: op.kind,
      at: op.createdAt,
      ...(op.actorAgentId !== undefined || op.actorUserId !== undefined
        ? {
            actor: {
              ...(op.actorAgentId !== undefined ? { agentId: op.actorAgentId } : {}),
              ...(op.actorUserId !== undefined ? { userId: op.actorUserId } : {})
            }
          }
        : {})
    }))
  };
}

function toMemorySearchResultView(result: MemorySearchResult): Record<string, unknown> {
  return {
    score: Number(result.score.toFixed(4)),
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    // The named retrieval law, carried into the `--json` receipt. `/memory search` is the surface a
    // user reaches for when a result surprised them, so the law that ranked it and the words that
    // chose it belong in the answer rather than in the ranking code.
    ...(result.strategy !== undefined
      ? {
          strategy: {
            name: result.strategy.strategy,
            selection: result.strategy.selection,
            why: result.strategy.why,
            matched: [...result.strategy.matched]
          }
        }
      : {}),
    record: toMemoryRecordView(result.record)
  };
}

function toMemoryOperationView(op: MemoryOperation): Record<string, unknown> {
  return {
    id: op.id,
    kind: op.kind,
    createdAt: op.createdAt,
    ...(op.memoryId !== undefined ? { memoryId: op.memoryId } : {}),
    ...(op.blockId !== undefined ? { blockId: op.blockId } : {}),
    ...(op.linkId !== undefined ? { linkId: op.linkId } : {}),
    ...(op.actorAgentId !== undefined || op.actorUserId !== undefined
      ? {
          actor: {
            ...(op.actorAgentId !== undefined ? { agentId: op.actorAgentId } : {}),
            ...(op.actorUserId !== undefined ? { userId: op.actorUserId } : {})
          }
        }
      : {}),
    snapshotSummary: {
      beforePresent: op.before !== undefined,
      afterPresent: op.after !== undefined,
      contentIncluded: false
    }
  };
}

function toRollbackDryRunTarget(record: MemoryRecord): JsonObject {
  const provenance = recordProvenance(record);
  const source = recordSourceMetadata(record);
  return {
    id: record.id,
    scope: record.scope,
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
    ...(record.workspaceId !== undefined ? { projectId: record.workspaceId } : {}),
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    ...(record.agentId !== undefined ? { agentId: record.agentId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    learned: isLearnedConvention(record),
    contentIncluded: false,
    tagsIncluded: false,
    provenance,
    ...(source !== undefined ? { source } : {})
  };
}

function memoryStatus(records: readonly MemoryRecord[], ctx: ChatMemoryTransparencyStatusInput): MemoryStatus {
  const workspaceCount = records.filter((record) => record.scope === "workspace").length;
  const sessionCount = records.filter((record) => record.scope === "session").length;
  const learnedCount = records.filter(isLearnedConvention).length;
  const connector = ctx.memory as Partial<MemoryConnector>;
  const capabilities: MemoryCapabilityStatus = {
    searchSupported: typeof ctx.memory.search === "function",
    opsSupported: typeof connector.listOperations === "function",
    rollbackSupported: typeof ctx.memory.delete === "function",
    rollbackMode: "learned-conventions-only",
    safety: {
      noSecretReads: true,
      noModelTurn: true,
      noNetwork: true,
      noServerStart: true,
      contentBehavior: "existing-memory-content-only"
    }
  };
  const scopes: MemoryScopeStatus = {
    visible: ["workspace", "session"],
    labels: {
      workspace: "project",
      session: "session"
    },
    counts: {
      workspace: workspaceCount,
      session: sessionCount
    },
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    isolation: "fail-closed"
  };
  const backends = chatMemoryBackendStatuses(ctx.memory);
  return {
    summary: renderMemoryStatusSummary(records.length, learnedCount, scopes, capabilities),
    recordCount: records.length,
    learnedCount,
    scopes,
    capabilities,
    ...(backends.length > 0 ? { backends } : {})
  };
}

function renderMemoryStatusSummary(
  recordCount: number,
  learnedCount: number,
  scopes: MemoryScopeStatus,
  capabilities: MemoryCapabilityStatus
): string {
  return [
    `${countLabel(recordCount, "record")} (${countLabel(learnedCount, "convention")})`,
    `scopes project ${scopes.counts.workspace} / session ${scopes.counts.session}`,
    `search ${supportLabel(capabilities.searchSupported)}`,
    `ops ${supportLabel(capabilities.opsSupported)}`,
    `rollback ${supportLabel(capabilities.rollbackSupported)}`,
    "no secret reads",
    "no model turn",
    "no network"
  ].join(" \u00b7 ");
}

function renderMemoryStatusLines(status: MemoryStatus, style: ChatStyle): string {
  const backendLine = status.backends === undefined
    ? ""
    : `\n  ${style.muted(`backends: ${status.backends.map((backend) => `${backend.path || "default"} [${backend.embedder}]`).join(" · ")}`)}`;
  return (
    `  ${style.muted(`status : ${countLabel(status.recordCount, "record")} (${countLabel(status.learnedCount, "convention")}) ` +
      `\u00b7 scopes project ${status.scopes.counts.workspace} / session ${status.scopes.counts.session}`)}\n` +
    `  ${style.muted(`support: search ${supportLabel(status.capabilities.searchSupported)} \u00b7 ops ${supportLabel(status.capabilities.opsSupported)} ` +
      `\u00b7 rollback ${supportLabel(status.capabilities.rollbackSupported)} \u00b7 no secret reads \u00b7 no model turn \u00b7 no network`)}${backendLine}`
  );
}

function supportLabel(supported: boolean): "yes" | "no" {
  return supported ? "yes" : "no";
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function formatRollbackDryRunReceipt(
  id: string,
  input: string,
  ctx: TransparencyContext,
  record: MemoryRecord,
  actor: MemoryOperationActor
): string {
  return formatMemoryTransparencyReceipt("rollback", input, ctx, {
    id,
    dryRun: true,
    writes: false,
    deleteCalled: false,
    rolledBack: false,
    applied: false,
    contentIncluded: false,
    operationSnapshotsIncluded: false,
    rollbackIntent: {
      operation: "record.delete",
      target: toRollbackDryRunTarget(record),
      actor: {
        ...(actor.agentId !== undefined ? { agentId: actor.agentId } : {}),
        ...(actor.userId !== undefined ? { userId: actor.userId } : {})
      },
      boundary: {
        mode: "dry-run",
        writes: false,
        deleteCalled: false
      }
    },
    next: {
      apply: `/rollback ${id} --json`,
      audit: `/audit ${id} --json`
    }
  }, false);
}

function recordProvenance(record: MemoryRecord): JsonObject {
  const meta = record.metadata ?? {};
  const provenance: JsonObject = {};
  for (const key of ["learned", "via", "gateDecision", "gateFingerprint", "gateId", "runId", "sourceRunId", "sessionId", "projectId"]) {
    const value = meta[key];
    if (value !== undefined) {
      provenance[key] = value;
    }
  }
  return provenance;
}

function recordSourceMetadata(record: MemoryRecord): JsonObject | undefined {
  const source: JsonObject = {};
  if (record.workspaceId !== undefined) {
    source.projectId = record.workspaceId;
  }
  if (record.sessionId !== undefined) {
    source.recordSessionId = record.sessionId;
  }
  const meta = record.metadata ?? {};
  for (const key of RECORD_SOURCE_METADATA_KEYS) {
    const value = meta[key];
    if (value !== undefined) {
      source[key] = value;
    }
  }
  return Object.keys(source).length > 0 ? source : undefined;
}

function formatMemoryTransparencyReceipt(
  command: TransparencyCommandName,
  input: string,
  ctx: TransparencyContext,
  body: Record<string, unknown>,
  writes: boolean
): string {
  return `${JSON.stringify({
    protocol: MEMORY_TRANSPARENCY_PROTOCOL,
    command,
    project: ctx.projectId,
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    agentId: ctx.agentId,
    modelTurn: false,
    scope: memoryTransparencyScope(ctx),
    source: memoryTransparencySource(input),
    safety: memoryTransparencySafety(writes),
    ...body
  })}\n`;
}

function memoryTransparencyScope(ctx: TransparencyContext): JsonObject {
  return {
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    agentId: ctx.agentId,
    records: "workspace records for this project plus current-session records",
    isolation: "fail-closed"
  };
}

function memoryTransparencySource(input: string): JsonObject {
  return {
    surface: MEMORY_TRANSPARENCY_SURFACE,
    input,
    data: "governed-memory-store",
    metadata: "allowlisted"
  };
}

function memoryTransparencySafety(writes: boolean): JsonObject {
  return {
    writes,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false
  };
}

function memoryTransparencyCommandErrorMetadata(input: string, ctx: TransparencyContext, writes: boolean): JsonObject {
  return {
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    agentId: ctx.agentId,
    modelTurn: false,
    scope: memoryTransparencyScope(ctx),
    source: memoryTransparencySource(input),
    safety: memoryTransparencySafety(writes)
  };
}

function provenanceClass(record: MemoryRecord): "corrected" | "from a" | "from outcome" {
  const via = record.metadata?.via;
  if (via === "command" || via === "lead-in") {
    return "corrected";
  }
  return "from a";
}

interface TransparencyStyleOptions {
  readonly color: boolean;
  readonly width?: number;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly livingMemory?: LivingMemoryTelemetry;
}

/** Derive the color + terminal-width styling decision for a human transparency list from the chat io. */
function transparencyStyleOptions(ctx: TransparencyContext): TransparencyStyleOptions {
  const width = chatOutputColumns(ctx.io);
  return { color: resolveChatColor(ctx.io), ...(width !== undefined ? { width } : {}) };
}

/** Match the `/sessions` exemplar: a section rule that fills toward, but never past, a 60-column cap. */
function transparencyRuleWidth(width: number | undefined): number {
  return Math.min(width ?? 60, 60);
}

function renderMemoryTable(
  records: readonly MemoryRecord[],
  projectId: string,
  status: MemoryStatus,
  options: TransparencyStyleOptions
): string {
  const style = chatStyle(options.color);
  const width = transparencyRuleWidth(options.width);
  const statusLines = renderMemoryStatusLines(status, style);
  const livingMemoryLine = options.livingMemory !== undefined
    ? `  ${style.muted(formatLivingMemoryStatusLine(options.livingMemory))}`
    : undefined;
  const workflowLine = options.workflow !== undefined
    ? `  ${style.muted(`workflow: ${formatWorkflowCockpitSummary(options.workflow)}`)}`
    : undefined;
  if (records.length === 0) {
    return [
      "",
      `  ${sectionRule(`memory \u00b7 ${projectId}`, width, style)}`,
      statusLines,
      ...(livingMemoryLine !== undefined ? [livingMemoryLine] : []),
      ...(workflowLine !== undefined ? [workflowLine] : []),
      `  ${style.muted("no memory yet for this project.")}`,
      ""
    ].join("\n");
  }
  const idWidth = Math.min(Math.max(...records.map((record) => record.id.length)), 18);
  const body = records
    .map((record) => {
      const id = style.muted(padCol(record.id, idWidth));
      const meta = style.muted(`${padCol(relativeTime(record.createdAt), 11)} ${padCol(scopeLabel(record), 9)}`);
      const content = style.accent(truncateText(oneLine(record.content), 48));
      return `   ${id}  ${meta}  ${content}`;
    })
    .join("\n");
  return [
    "",
    `  ${sectionRule(`memory \u00b7 ${records.length}`, width, style)}`,
    statusLines,
    ...(livingMemoryLine !== undefined ? [livingMemoryLine] : []),
    ...(workflowLine !== undefined ? [workflowLine] : []),
    body,
    "",
    `  ${style.muted("/memory search <q>  \u00b7  /audit <id>  \u00b7  /learned")}`,
    ""
  ].join("\n");
}

function memoryWorkflowCockpit(ctx: TransparencyContext): ChatWorkflowCockpitSummary | undefined {
  return ctx.getLastWorkflowReceipt !== undefined
    ? buildWorkflowCockpitSummary(ctx.getLastWorkflowReceipt())
    : undefined;
}

function renderLearnedTable(
  records: readonly MemoryRecord[],
  projectId: string,
  options: TransparencyStyleOptions
): string {
  const style = chatStyle(options.color);
  const width = transparencyRuleWidth(options.width);
  if (records.length === 0) {
    return [
      "",
      `  ${sectionRule(`conventions \u00b7 ${projectId}`, width, style)}`,
      `  ${style.muted("no stored conventions — /correct or /learn:\n  line mode can save; capture is on by default.\n  --no-learning turns capture off.\n  Full-screen sends a message; no convention capture.")}`,
      ""
    ].join("\n");
  }
  const idWidth = Math.min(Math.max(...records.map((record) => record.id.length)), 18);
  const body = records
    .map((record) => {
      const id = style.muted(padCol(record.id, idWidth));
      const meta = style.muted(`${padCol(provenanceClass(record), 11)} ${padCol(appliedLabel(record), 9)}`);
      const convention = style.accent(truncateText(oneLine(record.content), 44));
      return `   ${id}  ${meta}  ${convention}`;
    })
    .join("\n");
  return [
    "",
    `  ${sectionRule(`conventions \u00b7 ${records.length}`, width, style)}`,
    body,
    "",
    `  ${style.muted("/audit <id>  \u00b7  /rollback <id>  \u00b7  /correct <text>")}`,
    ""
  ].join("\n");
}

function renderAuditCard(record: MemoryRecord, ops: readonly MemoryOperation[]): string {
  const meta = record.metadata ?? {};
  const via = typeof meta.via === "string" ? meta.via : undefined;
  const decision = typeof meta.gateDecision === "string" ? meta.gateDecision : undefined;
  const fingerprint = typeof meta.gateFingerprint === "string" ? meta.gateFingerprint : undefined;
  const origin = isLearnedConvention(record)
    ? `user correction (${via ?? "stated"}) in session ${meta.sessionId ?? "?"} (${relativeTime(record.createdAt)})`
    : `stated in session ${meta.sessionId ?? "?"} (${relativeTime(record.createdAt)})`;
  const promoted = decision !== undefined
    ? `governed gate \u00b7 ${decision}${fingerprint !== undefined ? ` \u00b7 ${fingerprint.slice(0, 12)}` : ""} \u00b7 scope=${record.scope}`
    : `scope=${record.scope}`;
  const opLine = ops.length > 0
    ? ops.map((op) => `${auditOpVerb(op.kind)}${auditOpActor(op)}(${relativeTime(op.createdAt)})`).join(" \u00b7 ")
    : "\u2014";
  return (
    `\n  \u250c\u2500 audit \u00b7 ${record.id} "${truncateText(oneLine(record.content), 40)}" \u2500\u2510\n` +
    `  \u2502  origin   : ${origin}\n` +
    `  \u2502  promoted : ${promoted}\n` +
    `  \u2502  op log   : ${opLine}\n` +
    `  \u2502  /rollback ${record.id} to request removal from project memory\n` +
    `  \u2514\u2500\n`
  );
}

function renderMemorySearchResults(query: string, results: readonly MemorySearchResult[], ctx: TransparencyContext): string {
  const header = `\n  \u250c\u2500 memory search \u00b7 project: ${ctx.projectId} \u00b7 "${truncateText(oneLine(query), 36)}" \u2500\u2510\n`;
  if (results.length === 0) {
    return `${header}  \u2502  no scoped memory matched.\n  \u2502  top-level: ${memorySearchTopLevelCommand(query, ctx)}\n  \u2514\u2500\n`;
  }
  const rows = results
    .map((result) => {
      const record = result.record;
      return `  \u2502  ${padCol(result.score.toFixed(2), 6)} ${padCol(record.id, 10)} ${padCol(scopeLabel(record), 9)} ${truncateText(oneLine(record.content), 42)}`;
    })
    .join("\n");
  return `${header}${memorySearchStrategyLine(results)}  \u2502  ${padCol("score", 6)} ${padCol("id", 10)} ${padCol("scope", 9)} content\n${rows}\n  \u2502  /memory ops <id> --json for operation log\n  \u2514\u2500\n`;
}

/**
 * ONE line naming, in user terms, the ranking that ordered these results and the words that chose it.
 *
 * Above the table rather than per row, because the law is a property of the query: every row was
 * ranked by the same one. Empty when the results carry no law (a caller who asked for
 * `retrieval.strategy: "off"`, or a store that predates the field), so this can never invent an
 * explanation for a ranking it did not observe.
 */
function memorySearchStrategyLine(results: readonly MemorySearchResult[]): string {
  const strategy = results[0]?.strategy;
  if (strategy === undefined) {
    return "";
  }
  // the ranking in user terms, such as `ranked as a single-answer question (picked from the query's wording)`;
  // the `--json` receipt keeps the strategy fields.
  const phrase = memoryRankingPhrase(strategy, "set by the caller");
  return `  \u2502  ${truncateText(oneLine(phrase), 100)}\n`;
}

function renderMemoryOps(id: string, ops: readonly MemoryOperation[], ctx: TransparencyContext): string {
  const header = `\n  \u250c\u2500 memory ops \u00b7 ${id} \u00b7 project: ${ctx.projectId} \u2500\u2510\n`;
  if (ops.length === 0) {
    return `${header}  \u2502  no operation-log entries for this record.\n  \u2502  content snapshots are omitted from chat output.\n  \u2514\u2500\n`;
  }
  const rows = ops
    .map((op) => `  \u2502  ${padCol(relativeTime(op.createdAt), 11)} ${padCol(op.kind, 16)} ${auditOpActor(op) || ""}`)
    .join("\n");
  return `${header}  \u2502  ${padCol("when", 11)} ${padCol("operation", 16)} actor\n${rows}\n  \u2502  content snapshots are omitted from chat output.\n  \u2514\u2500\n`;
}

function renderMemoryConflicts(
  stats: { readonly total: number; readonly contradictions: number; readonly supersessions: number; readonly missingEndpoints: number; readonly clusters: number },
  ctx: TransparencyContext,
  includeResolved: boolean
): string {
  return [
    `\n  \u250c\u2500 memory conflicts \u00b7 project: ${ctx.projectId} \u2500\u2510`,
    `  \u2502  status   : ${stats.total} open \u00b7 contradictions=${stats.contradictions} \u00b7 updates=${stats.supersessions} \u00b7 missing=${stats.missingEndpoints}`,
    `  \u2502  clusters : ${stats.clusters}`,
    `  \u2502  resolved : ${includeResolved ? "included" : "hidden"}`,
    "  \u2502  policy   : /memory conflict policy --json",
    "  \u2502  safety   : no writes \u00b7 no model turn \u00b7 no network",
    "  \u2514\u2500\n"
  ].join("\n");
}

function renderMemoryConflictPolicy(
  status: string,
  risk: string,
  gateCount: number,
  conflictCount: number,
  ctx: TransparencyContext
): string {
  return [
    `\n  \u250c\u2500 memory conflict policy \u00b7 project: ${ctx.projectId} \u2500\u2510`,
    `  \u2502  status   : ${status} \u00b7 risk=${risk}`,
    `  \u2502  conflicts: ${conflictCount} \u00b7 gates=${gateCount}`,
    "  \u2502  inspect  : /memory conflicts --json",
    "  \u2502  strict   : /memory conflict policy --strict --json",
    "  \u2502  safety   : no writes \u00b7 no model turn \u00b7 no network",
    "  \u2514\u2500\n"
  ].join("\n");
}

function formatMemoryConflictGuidanceReceipt(
  command: "memory-conflicts" | "memory-conflict-policy",
  input: string,
  ctx: TransparencyContext,
  reason: string
): string {
  const topLevelCommand = command === "memory-conflicts"
    ? memoryConflictsTopLevelCommand(ctx, false)
    : memoryConflictPolicyTopLevelCommand(ctx, { includeResolved: false, policy: { mode: "review" } });
  return formatMemoryTransparencyReceipt(command, input, ctx, {
    conflictReviewSupported: false,
    reason,
    topLevelCommand,
    next: {
      topLevel: topLevelCommand,
      memory: "/memory --json"
    }
  }, false);
}

function memoryConflictsTopLevelCommand(ctx: TransparencyContext, includeResolved: boolean): string {
  return [
    "omega memory conflicts",
    `--workspace-id ${ctx.projectId}`,
    includeResolved ? "--include-resolved" : undefined,
    "--json"
  ].filter((part): part is string => part !== undefined).join(" ");
}

function memoryConflictPolicyTopLevelCommand(
  ctx: TransparencyContext,
  options: {
    readonly includeResolved: boolean;
    readonly policy: MemoryConflictPolicyReviewOptions;
  }
): string {
  const reviewed = options.policy.reviewedClusterIds?.flatMap((clusterId) => ["--reviewed-cluster", clusterId]) ?? [];
  return [
    "omega memory conflict policy",
    `--workspace-id ${ctx.projectId}`,
    options.policy.mode === "strict" ? "--strict" : undefined,
    options.includeResolved ? "--include-resolved" : undefined,
    ...reviewed,
    "--json"
  ].filter((part): part is string => part !== undefined).join(" ");
}

function renderRollbackDryRun(record: MemoryRecord, actor: MemoryOperationActor, ctx: TransparencyContext): string {
  const target = [
    `id=${record.id}`,
    `scope=${record.scope}`,
    record.workspaceId !== undefined ? `project=${record.workspaceId}` : undefined,
    record.sessionId !== undefined ? `session=${record.sessionId}` : undefined
  ].filter((part): part is string => part !== undefined).join(" ");
  return (
    `\n  \u250c\u2500 rollback preview \u00b7 ${record.id} \u00b7 project: ${ctx.projectId} \u2500\u2510\n` +
    `  \u2502  writes   : false (dry-run; delete not called)\n` +
    `  \u2502  target   : ${target}\n` +
    `  \u2502  op       : record.delete by ${actor.userId ?? "operator"}\n` +
    `  \u2502  content  : omitted from preview\n` +
    `  \u2502  apply    : /rollback ${record.id} --json\n` +
    `  \u2514\u2500\n`
  );
}

function auditNotFound(id: string, ctx: TransparencyContext): string {
  return `\n  \u250c\u2500 audit \u00b7 ${id} \u2500\u2510\n  \u2502  not found in project ${ctx.projectId} (unknown id or a different project's record).\n  \u2514\u2500\n`;
}

function formatRememberReceipt(input: {
  readonly input: string;
  readonly ctx: TransparencyContext;
  readonly ok: boolean;
  readonly content: string;
  readonly id?: string;
  readonly checkedAgainst?: string;
  readonly masked?: NonNullable<Awaited<ReturnType<typeof rememberVerifiedUserFact>>["masked"]>;
  readonly reason?: string;
}): string {
  const workflow = memoryWorkflowCockpit(input.ctx);
  if (input.ctx.json) {
    return formatMemoryTransparencyReceipt("remember", input.input, input.ctx, {
      ok: input.ok,
      content: input.content,
      ...(input.id !== undefined ? { id: input.id } : {}),
      ...(input.checkedAgainst !== undefined ? { checkedAgainst: input.checkedAgainst } : {}),
      ...(input.masked !== undefined ? { masked: input.masked } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(workflow !== undefined ? { workflow } : {}),
      next: input.ok
        ? ["/memory --json", "/forget <what>", "/recall"]
        : ["/memory --json", "/remember <fact>"]
    }, input.ok);
  }
  if (!input.ok) {
    return [
      "",
      `  Not stored: ${input.reason ?? "could not persist that fact"}.`,
      "  Try again, or run /memory to inspect what is already saved.",
      ""
    ].join("\n");
  }
  return [
    "",
    `  remembered: “${truncateText(input.content, 180)}”`,
    ...(input.masked !== undefined
      ? [`  memory: masked ${input.masked.kinds.join(", ")} in saved fact. ${input.masked.optIn}`]
      : []),
    input.ctx.userId !== undefined ? `  Scoped to your memory in project ${input.ctx.projectId} (user ${input.ctx.userId}). Use /memory to see everything, /forget to erase (with proof).` : "  Scoped to this project. Use /memory to see everything, /forget to erase (with proof).", // a user's fact
    ""
  ].join("\n");
}

function formatForgetMissingArgumentError(input: string, ctx: TransparencyContext): string {
  const valid = ["/forget <what>", "/forget <what> --json"];
  const examples = ["/forget my name --json"];
  if (ctx.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token: "/forget",
        reason: "missing-arguments",
        detail: "missing memory query",
        project: ctx.projectId,
        ...memoryTransparencyCommandErrorMetadata(input, ctx, false),
        valid,
        examples,
        next: {
          help: "/help forget",
          commandsJson: "/commands forget --json",
          memoryJson: "/memory --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    "  /forget <what> — erase a remembered fact (with deletion proof).",
    "  Example: /forget my name",
    "  See what's stored: /memory",
    ""
  ].join("\n");
}

function formatForgetReceipt(input: {
  readonly input: string;
  readonly ctx: TransparencyContext;
  readonly query: string;
  readonly erased: readonly ForgottenFact[]; readonly fileLines?: readonly string[];
  readonly failed: readonly ForgetFailure[];
}): string {
  const workflow = memoryWorkflowCockpit(input.ctx);
  const failedLines = input.failed.map((item) => `    ! NOT forgotten, still stored: ${truncateText(item.content, 120)} (${truncateText(item.reason, 120)})`);
  if (input.ctx.json) {
    return formatMemoryTransparencyReceipt("forget", input.input, input.ctx, {
      ok: input.failed.length === 0,
      query: input.query,
      count: input.erased.length,
      erased: input.erased,
      ...(input.failed.length > 0 ? { failed: input.failed.map((item) => ({ id: item.id, content: item.content, reason: item.reason })) } : {}),
      ...(workflow !== undefined ? { workflow } : {}),
      next: ["/memory --json", "/remember <fact>", "/recall"]
    }, input.erased.length > 0);
  }
  if (input.erased.length === 0 && input.failed.length > 0) {
    return ["", `  forget FAILED for ${input.failed.length} fact(s):`, ...failedLines, ""].join("\n");
  }
  if (input.erased.length === 0) {
    return [
      "",
      `  Nothing matching “${truncateText(input.query, 80)}” in remembered user-facts.`,
      "  Try: /memory",
      ""
    ].join("\n");
  }
  return [
    "",
    `  forgot ${input.erased.length} fact(s):`,
    ...input.erased.map((item) => {
      const proof = item.proofSha256.length > 0 ? ` sha256=${item.proofSha256.slice(0, 12)}…` : "";
      const verified = item.verified ? " verified" : " unverified";
      return `    • ${truncateText(item.content, 120)}${verified}${proof}`;
    }),
    ...(input.fileLines ?? []).map((line) => `  ${line}`),
    ...(failedLines.length > 0 ? [`  ${input.failed.length} fact(s) could NOT be forgotten:`, ...failedLines] : []),
    "  Use /memory to see what remains.",
    ""
  ].join("\n");
}

function formatUnexpectedTransparencyArgs(
  token: string,
  input: string,
  args: string,
  ctx: TransparencyContext
): string {
  const detail = unexpectedArgsDetail(token, args);
  const valid = token === "/rollback"
    ? ["/rollback <id>", "/rollback <id> --dry-run --json", "/rollback <id> --json"]
    : token === "/audit"
      ? [`${token} <id>`, `${token} <id> --json`]
    : token === "/memory" && args.trim().toLowerCase().startsWith("conflict policy")
      ? ["/memory conflict policy", "/memory conflict policy --strict --json", "/memory conflict policy --reviewed-cluster <cluster-id> --json"]
    : token === "/memory" && args.trim().toLowerCase().startsWith("conflicts")
      ? ["/memory conflicts", "/memory conflicts --include-resolved --json"]
    : token === "/memory" && args.trim().toLowerCase().startsWith("ops ")
      ? ["/memory ops <id>", "/memory ops <id> --json"]
    : [token, `${token} --json`];
  const examples = token === "/rollback"
    ? ["/rollback mem_123 --dry-run --json"]
    : token === "/audit"
      ? [`${token} mem_123 --json`]
    : token === "/memory" && args.trim().toLowerCase().startsWith("conflict policy")
      ? ["/memory conflict policy --strict --json"]
    : token === "/memory" && args.trim().toLowerCase().startsWith("conflicts")
      ? ["/memory conflicts --json"]
    : token === "/memory" && args.trim().toLowerCase().startsWith("ops ")
      ? ["/memory ops mem_123 --json"]
    : [`${token} --json`];
  if (ctx.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token,
        reason: "unexpected-arguments",
        args,
        detail,
        project: ctx.projectId,
        ...memoryTransparencyCommandErrorMetadata(input, ctx, false),
        valid,
        examples,
        next: {
          help: `/help ${token.slice(1)}`,
          commandsJson: `/commands ${token.slice(1)} --json`,
          memoryJson: "/memory --json",
          learnedJson: "/learned --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${detail}`,
    `  Extra arguments: ${args}`,
    `  Try: ${examples[0]}`,
    `  Search: /help ${token.slice(1)}`,
    ""
  ].join("\n");
}

function unexpectedArgsDetail(token: string, args: string): string {
  if (token === "/rollback") {
    return "/rollback accepts one record id plus optional --dry-run and --json.";
  }
  if (token === "/audit") {
    return `${token} accepts one record id and optional --json.`;
  }
  if (token === "/memory" && args.trim().toLowerCase().startsWith("ops ")) {
    return "/memory ops accepts one record id and optional --json.";
  }
  if (token === "/memory" && args.trim().toLowerCase().startsWith("conflict policy")) {
    return "/memory conflict policy accepts --strict, --include-resolved, repeated --reviewed-cluster <cluster-id>, and --json.";
  }
  if (token === "/memory" && args.trim().toLowerCase().startsWith("conflicts")) {
    return "/memory conflicts accepts optional --include-resolved and --json.";
  }
  if (token === "/recall") {
    return "/recall lists project memory; /recall <query> searches (same as /memory search).";
  }
  return `${token} accepts only --json, search <query> --json, or ops <id> --json.`;
}

function formatTransparencyCommandError(
  token: "/audit" | "/rollback",
  input: string,
  id: string,
  reason: "not-found" | "not-learned",
  detail: string,
  ctx: TransparencyContext
): string {
  return `${JSON.stringify({
    commandError: {
      protocol: COMMAND_ERROR_PROTOCOL,
      input,
      token,
      reason,
      detail,
      project: ctx.projectId,
      ...memoryTransparencyCommandErrorMetadata(input, ctx, false),
      ...(id.length > 0 ? { id } : {}),
      next: {
        help: `/help ${token.slice(1)}`,
        commandsJson: `/commands ${token.slice(1)} --json`,
        memoryJson: "/memory --json",
        learnedJson: "/learned --json"
      }
    }
  })}\n`;
}

function formatTransparencyMissingArgumentError(
  token: "/audit" | "/rollback",
  input: string,
  detail: string,
  ctx: TransparencyContext
): string {
  const args = input.trim().split(/\s+/).slice(1).join(" ");
  const valueName = token === "/audit" ? "id" : "learned-id";
  const valid = token === "/rollback"
    ? ["/rollback <learned-id>", "/rollback <learned-id> --dry-run --json", "/rollback <learned-id> --json"]
    : [`${token} <${valueName}>`, `${token} <${valueName}> --json`];
  const examples = token === "/rollback"
    ? ["/rollback mem_123 --dry-run --json"]
    : [`${token} mem_123 --json`];
  if (ctx.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token,
        reason: "missing-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail,
        project: ctx.projectId,
        ...memoryTransparencyCommandErrorMetadata(input, ctx, false),
        valid,
        examples,
        next: {
          help: `/help ${token.slice(1)}`,
          commandsJson: `/commands ${token.slice(1)} --json`,
          memoryJson: "/memory --json",
          learnedJson: "/learned --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${valid.join(" | ")}`,
    `  Try: ${examples[0]}`,
    `  Search: /help ${token.slice(1)}`,
    ""
  ].join("\n");
}

function formatMemorySubcommandMissingArgumentError(
  subcommand: MemorySubcommand,
  input: string,
  detail: string,
  ctx: TransparencyContext
): string {
  const valid = subcommand === "search"
    ? ["/memory search <query>", "/memory search <query> --json"]
    : ["/memory ops <id>", "/memory ops <id> --json"];
  const examples = subcommand === "search"
    ? ["/memory search command palette --json"]
    : ["/memory ops mem_123 --json"];
  if (ctx.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token: "/memory",
        subcommand,
        reason: "missing-arguments",
        detail,
        project: ctx.projectId,
        ...memoryTransparencyCommandErrorMetadata(input, ctx, false),
        valid,
        examples,
        next: {
          help: "/help memory",
          commandsJson: "/commands memory --json",
          memoryJson: "/memory --json",
          learnedJson: "/learned --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: /memory ${subcommand} ${detail}.`,
    `  Valid: ${valid.join(" | ")}`,
    `  Try: ${examples[0]}`,
    "  Search: /help memory",
    ""
  ].join("\n");
}

function formatMemorySubcommandNotFoundError(
  subcommand: MemorySubcommand,
  input: string,
  id: string,
  detail: string,
  ctx: TransparencyContext
): string {
  if (ctx.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token: "/memory",
        subcommand,
        reason: "not-found",
        detail,
        project: ctx.projectId,
        ...memoryTransparencyCommandErrorMetadata(input, ctx, false),
        id,
        next: {
          help: "/help memory",
          commandsJson: "/commands memory --json",
          memoryJson: "/memory --json",
          learnedJson: "/learned --json"
        }
      }
    })}\n`;
  }
  return `\n  \u26a0 ${detail}\n`;
}

function formatMemorySearchGuidanceReceipt(
  query: string,
  input: string,
  ctx: TransparencyContext,
  reason: string
): string {
  const topLevelCommand = memorySearchTopLevelCommand(query, ctx);
  const body = {
    sourceCommand: input,
    query,
    searchSupported: false,
    commandOnly: true,
    topLevelCommand,
    bridge: memorySearchBridge(query, input, ctx, "unsupported", reason),
    contentPolicy: memorySearchContentPolicy(0),
    next: memorySearchNext(query, ctx),
    safety: memorySearchSafety(),
    guidance: {
      reason,
      exactCommands: [
        topLevelCommand,
        `omega memory list --workspace-id ${quoteCliArg(ctx.projectId)} --provenance --json`
      ]
    }
  };
  if (ctx.json) {
    return formatMemoryTransparencyReceipt("memory-search", input, ctx, body, false);
  }
  return [
    "",
    `  Memory search is not available in the current chat store: ${reason}.`,
    `  Try: ${body.guidance.exactCommands[0]}`,
    ""
  ].join("\n");
}

function memorySearchBridge(
  query: string,
  input: string,
  ctx: TransparencyContext,
  status: "searched" | "unsupported",
  reason?: string
): JsonObject {
  return {
    protocol: MEMORY_SEARCH_BRIDGE_PROTOCOL,
    command: "/memory search <query> --json",
    sourceCommand: input,
    status,
    query,
    scopes: ["workspace", "session"],
    workspaceId: ctx.projectId,
    agentId: ctx.agentId,
    sessionId: ctx.sessionId,
    resultLimit: MEMORY_SEARCH_LIMIT,
    topLevelCommand: memorySearchTopLevelCommand(query, ctx),
    topLevelCommandNotRun: true,
    mode: "scoped-chat-memory-search",
    ...(reason !== undefined ? { reason } : {})
  };
}

function memorySearchContentPolicy(resultCount: number): JsonObject {
  return {
    resultCount,
    existingMemoryContentIncluded: resultCount > 0,
    operationSnapshotsIncluded: false,
    rawConnectorRecordsIncluded: false,
    secretValuesIncluded: false,
    filteredToProjectAndSession: true
  };
}

function memorySearchSafety(): JsonObject {
  return {
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false,
    commandExecution: false,
    topLevelCommandNotRun: true
  };
}

function memorySearchNext(query: string, ctx: TransparencyContext): readonly string[] {
  return [
    "/memory --json",
    `/memory search ${query} --json`,
    "/memory conflicts --json",
    "/memory conflict policy --json",
    "/commands memory --json",
    memorySearchTopLevelCommand(query, ctx)
  ];
}

function formatMemoryOpsGuidanceReceipt(
  id: string,
  input: string,
  ctx: TransparencyContext,
  reason: string
): string {
  const body = {
    id,
    operationLogSupported: false,
    count: 0,
    contentSnapshotsIncluded: false,
    guidance: {
      reason,
      exactCommands: [
        memoryOpsTopLevelCommand(id),
        `omega memory list --workspace-id ${quoteCliArg(ctx.projectId)} --provenance --json`
      ]
    }
  };
  if (ctx.json) {
    return formatMemoryTransparencyReceipt("memory-ops", input, ctx, body, false);
  }
  return [
    "",
    `  Memory operation log is not available in the current chat store: ${reason}.`,
    `  Try: ${body.guidance.exactCommands[0]}`,
    ""
  ].join("\n");
}

function memorySearchTopLevelCommand(query: string, ctx: TransparencyContext): string {
  return [
    "omega memory search",
    `--query ${quoteCliArg(query)}`,
    "--scope workspace",
    "--scope session",
    `--workspace-id ${quoteCliArg(ctx.projectId)}`,
    `--agent-id ${quoteCliArg(ctx.agentId)}`,
    `--session-id ${quoteCliArg(ctx.sessionId)}`,
    "--limit 8",
    "--json"
  ].join(" ");
}

function memoryOpsTopLevelCommand(id: string): string {
  return `omega memory operations --memory-id ${quoteCliArg(id)} --limit 25 --json`;
}

function quoteCliArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function auditOpVerb(kind: MemoryOperation["kind"]): string {
  switch (kind) {
    case "record.put":
      return "created";
    case "record.delete":
      return "rolled-back";
    default:
      return kind;
  }
}

function auditOpActor(op: MemoryOperation): string {
  const who = op.actorUserId ?? op.actorAgentId;
  return who !== undefined ? `[${who}]` : "";
}

function appliedLabel(record: MemoryRecord): string {
  const via = record.metadata?.via;
  return typeof via === "string" ? `via ${via}` : "stored";
}

function scopeLabel(record: MemoryRecord): string {
  if (record.scope === "workspace") {
    return "project";
  }
  if (record.scope === "session") {
    return "session*";
  }
  return record.scope;
}

function padCol(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) {
    return "?";
  }
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 45) {
    return "just now";
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}d ago`;
  }
  return `${Math.floor(days / 7)}w ago`;
}

/**
 * (b): the reader chat `/context` lists memory blocks with. It returns the blocks of the chat's project (the
 * `/memory conflicts` matcher above), or `undefined` when the store has no `listBlocks`: such a store cannot say how
 * many blocks it keeps, so `/context` reports it as not readable instead of as 0 blocks.
 */
export function chatScopeMemoryBlockReader(
  memory: MemoryStore,
  scope: () => Pick<TransparencyContext, "projectId" | "agentId">
): () => Promise<readonly MemoryBlock[] | undefined> {
  return async () => {
    const connector = memory as Partial<MemoryConnector>;
    if (typeof connector.listBlocks !== "function") {
      return undefined;
    }
    const ctx = scope();
    const blocks = await connector.listBlocks.call(memory);
    return blocks.filter((block) => memoryBlockBelongsToChatScope(block, ctx));
  };
}
