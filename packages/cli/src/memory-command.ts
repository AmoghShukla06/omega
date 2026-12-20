import { parseStrictFlags, refuseStrictFlags } from "./strict-flags.js";
import * as strictFlagTables from "./strict-flag-tables.js";
import {
  memoryScopeBindingRefusal,
  memoryScopeReachability,
  memoryScopeUnboundQueryRefusal,
  type MemoryScopeRefusal,
  type MemoryScopeBindings
} from "./memory-scope-binding.js";
import { renderCommandHelp, renderExample } from "./cli-option-table.js";
import { MEMORY_PUT_USAGE } from "./memory-put-usage.js";
import { MEMORY_EVENT_LOG_REPAIR_USAGE, MEMORY_EVENT_LOG_VERIFY_USAGE, memoryEventLogCommand } from "./memory-event-log-command.js";
import { requestsHelp } from "./cli-command-help.js"; import { MEMORY_LIST_ALL_TENANTS_LINE, MEMORY_LIST_HELP_NOTE } from "./memory-list-tenants.js";
import { memoryPutProvenance } from "./memory-put-provenance.js"; import { memoryRankingLine } from "./memory-ranking-words.js";
import { approveRestCyclePlan, fileMemoryStoreConsolidationPort, restCyclePlanMismatches } from "./memory-rest-cycle-apply.js";
import { memoryTeamCommand } from "./memory-team-command.js";
import { memoryDreamCommand } from "./memory-dream-command.js";
import {
  MEMORY_DREAM_HISTORY_USAGE,
  MEMORY_DREAM_ROLLBACK_USAGE,
  MEMORY_DREAM_RUN_USAGE,
  MEMORY_DREAM_SCHEDULE_USAGE,
  MEMORY_DREAM_STATUS_USAGE
} from "./memory-dream-usage.js";
import { operationalLessonStats, renderExpiredPurge, renderLessonStats } from "./memory-lessons-report.js";
import { memoryPortableCommand } from "./memory-portable-command.js";
import { ensureMemoryStoreMigrated, needsPlaintextMemoryMigration } from "./user-data-migration.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  MemoryRestCycleRunner,
  readBitemporalEnvelope,
  createTenantScopedMemoryStore, maskedMemoryWrite, memoryCallerMayDelete, resolveMemoryTenancy,
  type MemoryScopeIdentity, type MemoryTenancy,
  type MemoryStore,
  RestCyclePlanMismatchError,
  type ConsolidationApplyPort,
  type ConsolidationApplyReceipt,
  type RestCycleSchedulerDecision,
  type RestCycleTickReceipt,
  type MemoryRestCyclePressure,
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  assembleContextPack,
  createMemoryConsolidationRollbackApplyProofReceipt,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  createMemoryRestCyclePressureFromBundle,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  createMemoryConflictPolicyReview,
  createMemoryConflictReview,
  createMemorySnapshotMigrationReview,
  diffMemorySnapshotBundles,
  evaluateMemorySnapshotMigrationApply,
  FileOmegaProofReceiptStore,
  FileMemoryConsolidationReceiptStore,
  FileMemoryConsolidationRollbackApplyStore,
  FileMemoryStore,
  MemorySnapshotBundleStore,
  memoryConsolidationApplyResultToJson,
  memoryConsolidationApplyRehearsalToJson,
  memoryConsolidationCycleResultToJson,
  memoryConsolidationPlanToJson,
  memoryConsolidationReceiptToJson,
  memoryConsolidationRollbackApplyResultToJson,
  memoryConsolidationUndoRehearsalToJson,
  memoryRestCyclePressureToJson,
  memoryConflictPolicyReviewToJson,
  memoryConflictReviewToJson,
  memorySnapshotBundleDiffToJson,
  memorySnapshotMigrationApplyDecisionToJson,
  memorySnapshotBundleToJson,
  memorySnapshotMigrationReviewToJson,
  planOperationalLessonSweep,
  purgeExpired,
  runMemoryMaintenance,
  sweepLegacyOperationalLessons,
  renderContextPack,
  stampMemoryProvenance,
  summarizeMemoryProvenance,
  verifiablyDeleteMemory,
  memoryDeletionReceiptToJson,
  summarizeMemoryDeletionReceipt,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  runMemoryConsolidationCycle,
  summarizeContextPack,
  summarizeMemoryConsolidationApplyResult,
  summarizeMemoryConsolidationApplyRehearsal,
  summarizeMemoryConsolidationRollbackApplyResult,
  summarizeMemoryConsolidationUndoRehearsal,
  type AgentSpec,
  type JsonObject,
  type MemoryBlockCreateInput,
  type MemoryBlockFilter,
  type MemoryBlockUpdateInput,
  type MemoryConsolidationOptions,
  type MemoryConsolidationApplyMode,
  type MemoryConsolidationApplyOptions,
  type MemoryConsolidationApplyResult,
  type MemoryConsolidationApplyRehearsal,
  type MemoryConsolidationApplyRehearsalOptions,
  type MemoryConsolidationPlan,
  type MemoryConsolidationReceipt,
  type MemoryConsolidationReceiptFilter,
  type MemoryConsolidationReceiptOptions,
  type MemoryConsolidationReviewStatus,
  type MemoryConsolidationRollbackApplyFilter,
  type MemoryConsolidationRollbackApplyMode,
  type MemoryConsolidationRollbackApplyOptions,
  type MemoryConsolidationRollbackApplyResult,
  type MemoryConsolidationUndoRehearsal,
  type MemoryConsolidationUndoRehearsalOptions,
  type MemoryRestCyclePressureOptions,
  type MemoryConflict,
  type MemoryConflictPolicyReviewOptions,
  type MemoryConflictResolutionAction,
  type MemoryKind,
  type MemoryLinkCreateInput,
  type MemoryLinkKind,
  type MemoryOperationActor,
  type MemoryOperationFilter,
  MEMORY_OPERATION_KINDS,
  type MemoryOperationKind,
  type MemoryProjectionOptions,
  type MemoryQuery,
  type MemoryRecord,
  MEMORY_RETRIEVAL_STRATEGIES,
  type MemoryRetrievalStrategyRequest,
  type MemoryScope,
  type MemorySnapshotBundle,
  type MemorySnapshotExportOptions,
  type MemorySnapshotMigrationReviewOptions,
  type MemorySnapshotRestoreOptions,
  type OmegaEvidenceProofReceipt,
  type OmegaProofReceiptRecord
} from "@omega/core";

export interface MemoryCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
  readonly stderr?: {
    write(chunk: string): unknown;
  };
  readonly stdin: AsyncIterable<Buffer | string>;
  /**
   * Optional store port injected for `rest-cycle --apply`. When absent, `--apply` binds the apply
   * step to the `--store` file (default .omega/memory.json). The plan must still be `ready` — from the
   * shell that means `--approved-by <reviewer>` — or the apply is blocked with zero mutations.
   */
  readonly restCycleApplyPort?: ConsolidationApplyPort;
}

const DEFAULT_MEMORY_STORE = ".omega/memory.json";
const DEFAULT_MEMORY_CONSOLIDATION_RECEIPT_STORE = ".omega/memory-consolidation-receipts.json";
const DEFAULT_MEMORY_CONSOLIDATION_ROLLBACK_APPLY_STORE = ".omega/memory-consolidation-rollbacks.json";
const MEMORY_SCOPES = ["global", "org", "workspace", "agent", "user", "session"] as const;
const MEMORY_KINDS = ["working", "episodic", "semantic", "procedural", "preference"] as const;
const MEMORY_LINK_KINDS = ["about", "supports", "contradicts", "updates", "derived_from", "part_of", "next", "custom"] as const;
// `MEMORY_OPERATION_KINDS` is imported from @omega/core, not restated here: this parser is what an
// operator types at `memory ops --kind`, and a copy of the list silently refuses any kind the store
// has learned since the copy was made.

type Mutable<T> = {
  -readonly [Key in keyof T]: T[Key];
};

export async function memoryCommand(args: string[], io: MemoryCommandIo = { stdout: process.stdout, stdin: process.stdin }): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMemoryHelp(io);
    return 0;
  }

  if (command !== "key" && command !== "keys" && !commandArgs.includes("--help") && !commandArgs.includes("-h")) {
    const targetStore = storePathFromArgs(commandArgs);
    if (needsPlaintextMemoryMigration(targetStore, process.env)) {
      await ensureMemoryStoreMigrated(targetStore, {
        env: process.env,
        notice: (line) => {
          process.stderr.write(`${line}\n`);
        }
      });
    }
  }

  const validateVerbFlags = (
    verbArgs: string[],
    tableKey: keyof typeof strictFlagTables,
    commandLabel?: string
  ): { readonly ok: true; readonly args: string[] } | { readonly ok: false; readonly exitCode: number } => {
    if (verbArgs.includes("--help") || verbArgs.includes("-h")) {
      return { ok: true, args: verbArgs };
    }
    const baseTable = strictFlagTables[tableKey];
    const table = commandLabel !== undefined ? { ...baseTable, command: commandLabel } : baseTable;
    const parsed = parseStrictFlags(verbArgs, table);
    if (!parsed.ok) {
      return {
        ok: false,
        exitCode: refuseStrictFlags(io.stdout, verbArgs.includes("--json"), parsed, io.stderr ?? process.stderr)
      };
    }
    return { ok: true, args: parsed.args };
  };

  if (command === "put") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_PUT_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    await memoryPut(checked.args, io);
    return 0;
  }

  if (command === "list") { // an unread flag is refused, not dropped: `--workspace=ws_1` used to list every workspace
    const strict = await import("./strict-flags.js"), parsed = strict.parseStrictFlags(commandArgs, (await import("./strict-flag-tables.js")).MEMORY_LIST_FLAG_TABLE);
    if (!parsed.ok) return strict.refuseStrictFlags(io.stdout, commandArgs.includes("--json"), parsed, io.stderr ?? process.stderr); const read = memoryReadSelectors(parsed.args); return "refusal" in read ? refuseMemoryReadSelectors(io, parsed.args, read.refusal) : memoryList(read.args, io).then(() => 0); // user and project read selectors
  }

  if (command === "search") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_SEARCH_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    // GATE-CT-012 — the refusal path returns a non-zero code of its own; do not flatten it to 0.
    const read = memoryReadSelectors(checked.args); return "refusal" in read ? refuseMemoryReadSelectors(io, checked.args, read.refusal) : memorySearch(read.args, io); // user and project read selectors
  }

  if (command === "delete") {
    const deleteCode = await memoryDelete(commandArgs, io); // --erase / --verify exit by the receipt
    return deleteCode;
  }

  if (command === "block" || command === "blocks") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_BLOCK_FLAG_TABLE", `omega memory ${command}`);
    if (!checked.ok) return checked.exitCode;
    return memoryBlock(checked.args, io);
  }

  if (command === "link" || command === "links") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_LINK_FLAG_TABLE", `omega memory ${command}`);
    if (!checked.ok) return checked.exitCode;
    return memoryLink(checked.args, io);
  }

  if (command === "conflict" || command === "conflicts") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_CONFLICTS_FLAG_TABLE", `omega memory ${command}`);
    if (!checked.ok) return checked.exitCode;
    return memoryConflicts(checked.args, io);
  }

  if (command === "operations" || command === "ops") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_OPERATIONS_FLAG_TABLE", `omega memory ${command}`);
    if (!checked.ok) return checked.exitCode;
    await memoryOperations(checked.args, io);
    return 0;
  }

  if (command === "reindex") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_REINDEX_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryReindex(checked.args, io);
  }

  if (command === "project") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_PROJECT_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    await memoryProject(checked.args, io);
    return 0;
  }

  if (command === "snapshot") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_SNAPSHOT_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memorySnapshot(checked.args, io);
  }

  if (command === "consolidation" || command === "consolidate") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_CONSOLIDATION_FLAG_TABLE", `omega memory ${command}`);
    if (!checked.ok) return checked.exitCode;
    return memoryConsolidation(checked.args, io);
  }

  if (command === "rest-cycle") {
    if (!commandArgs.includes("--help") && !commandArgs.includes("-h")) {
      const parsed = parseStrictFlags(commandArgs, strictFlagTables.MEMORY_REST_CYCLE_FLAG_TABLE);
      if (!parsed.ok) {
        const onlyMissingInterval =
          parsed.problems.length > 0 &&
          parsed.problems.every((p) => p.kind === "missing-value" && p.flag === "--interval-ms");
        if (!onlyMissingInterval) {
          return refuseStrictFlags(io.stdout, commandArgs.includes("--json"), parsed, io.stderr ?? process.stderr);
        }
      } else {
        return memoryRestCycle(parsed.args, io);
      }
    }
    return memoryRestCycle(commandArgs, io);
  }

  if (command === "event-log") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_EVENT_LOG_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryEventLogCommand(checked.args, io);
  }

  if (command === "lessons" || command === "lesson") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_LESSONS_FLAG_TABLE", `omega memory ${command}`);
    if (!checked.ok) return checked.exitCode;
    return memoryLessons(checked.args, io);
  }

  if (command === "export" || command === "import") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_PORTABLE_FLAG_TABLE", `omega memory ${command}`);
    if (!checked.ok) return checked.exitCode;
    return memoryPortableCommand(command, checked.args, io, storePathFromArgs(checked.args));
  }

  if (command === "team") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_TEAM_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryTeamCommand(checked.args, io);
  }
  if (command === "dream") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_DREAM_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryDreamCommand(checked.args, io);
  }
  if (command === "multimodal") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_MULTIMODAL_FLAG_TABLE", "omega memory multimodal");
    if (!checked.ok) return checked.exitCode;
    return (await import("./memory-multimodal.js")).memoryMultimodalCommand(checked.args, io);
  }
  if (command === "ingest") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_MULTIMODAL_FLAG_TABLE", "omega memory ingest");
    if (!checked.ok) return checked.exitCode;
    return (await import("./memory-multimodal.js")).memoryMultimodalCommand(["ingest", ...checked.args], io);
  }
  if (command === "brief") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_LIVING_FLAG_TABLE", "omega memory brief");
    if (!checked.ok) return checked.exitCode;
    return (await import("./memory-living-command.js")).memoryBriefCommand(checked.args, io);
  }
  if (command === "doctor") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_LIVING_FLAG_TABLE", "omega memory doctor");
    if (!checked.ok) return checked.exitCode;
    return (await import("./memory-living-command.js")).memoryDoctorCommand(checked.args, io);
  }
  if (command === "mcp") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_LIVING_FLAG_TABLE", "omega memory mcp");
    if (!checked.ok) return checked.exitCode;
    return (await import("./memory-living-command.js")).memoryMcpCommand(checked.args, io);
  }
  if (command === "proxy") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_LIVING_FLAG_TABLE", "omega memory proxy");
    if (!checked.ok) return checked.exitCode;
    return (await import("./memory-living-command.js")).memoryProxyCommand(checked.args, io);
  }
  if (command === "evolve") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_LIVING_FLAG_TABLE", "omega memory evolve");
    if (!checked.ok) return checked.exitCode;
    return (await import("./memory-living-command.js")).evolveCommand(checked.args, io);
  }
  if (command === "audit-global") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_AUDIT_GLOBAL_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryAuditGlobalCommand(checked.args, io);
  }
  if (command === "key") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_KEY_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryKeyCommand(checked.args, io);
  }
  if (command === "quarantine") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_QUARANTINE_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryQuarantineCommand(checked.args, io);
  }
  if (command === "status") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_CONSOLIDATION_FLAG_TABLE", "omega memory status");
    if (!checked.ok) return checked.exitCode;
    return memoryConsolidation(["status", ...checked.args], io);
  }
  if (command === "repair-tenant-ids") {
    const checked = validateVerbFlags(commandArgs, "MEMORY_REPAIR_TENANT_IDS_FLAG_TABLE");
    if (!checked.ok) return checked.exitCode;
    return memoryRepairTenantIdsCommand(checked.args, io);
  }
  if (command === "erase") return (await import("./memory-erase-command.js")).memoryEraseCommand(commandArgs, io); // read-only (S4b, ruling 58(a)); a dry run unless --apply (S4c round 2)
  const knownMemoryCommands = ["put", "search", "list", "get", "delete", "consolidate", "export", "import", "inspect", "doctor", "reindex", "mcp", "proxy", "evolve", "audit-global", "key", "quarantine", "status", "repair-tenant-ids", "erase", "help"];
  const levenshtein = (a: string, b: string): number => {
    const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i += 1) {
      let prev = dp[0]!;
      dp[0] = i;
      for (let j = 1; j <= b.length; j += 1) {
        const tmp = dp[j]!;
        dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
        prev = tmp;
      }
    }
    return dp[b.length]!;
  };
  let best: string | undefined;
  let bestDist = 3;
  for (const candidate of knownMemoryCommands) {
    const d = levenshtein(command.toLowerCase(), candidate);
    if (d < bestDist) {
      bestDist = d;
      best = candidate;
    }
  }
  throw new Error(best !== undefined ? `Unknown memory command: ${command}. Did you mean: ${best}?` : `Unknown memory command: ${command}`);
}

function printMemoryHelp(io: MemoryCommandIo = { stdout: process.stdout, stdin: process.stdin }): void {
  io.stdout.write(`omega memory

Commands:
${renderCommandHelp(MEMORY_PUT_USAGE)}
  omega memory list [--store .omega/memory.json] [--scope workspace] [--user id] [--project id] [--workspace-id ws] [--org-id org] [--tenancy single-org|multi-tenant] [--provenance] [--json]${MEMORY_LIST_HELP_NOTE}
  omega memory search --query "..." [--scope workspace] [--user id] [--project id] [--org-id org] [--kind semantic] [--limit 8] [--strategy auto|focused|entity|relational|temporal|aggregate|off] [--tenancy single-org|multi-tenant] [--include-quarantined] [--json]
      Ranking law. Default: auto — the query's shape selects one of five named laws and the
      chosen law is printed with the words that chose it. "off" restores the pre-strategy law.
  omega memory delete <memoryId> [--verify|--erase] [--no-cascade] [--reason "..."] [--requested-by who] [--receipt-out receipt.json] [--tenancy single-org|multi-tenant] [--json]\n  ${MEMORY_ERASE_USAGE}\n${MEMORY_ERASE_HELP_NOTE}\n  ${MEMORY_AUDIT_GLOBAL_USAGE}\n  ${MEMORY_REPAIR_TENANT_IDS_USAGE}\n  ${MEMORY_KEY_EXPORT_USAGE}\n  ${MEMORY_STATUS_USAGE}\n      Reports quarantine: present if the store has damaged tombstone entries.\n  ${MEMORY_QUARANTINE_CLEAR_USAGE}\n      Removes damaged tombstone entries. --dry-run counts them without removing them.
  omega memory block create --label "core" --content "..." --scope user [--namespace personal] [--agent-id agent] [--limit <n>] [--truncate] [--read-only] [--json]
  omega memory block list [--workspace-id ws] [--namespace personal] [--json]
  omega memory block update <blockId> [--content "..."] [--label "core"] [--tag policy] [--limit <n>] [--truncate] [--json]
  omega memory block attach <blockId> --agent-id agent [--json]
  omega memory block detach <blockId> --agent-id agent [--json]\n  ${MEMORY_BLOCK_DELETE_USAGE}\n${MEMORY_BLOCK_DELETE_HELP_NOTE}
  omega memory link create --source-id <memoryOrBlockId> --target-id <memoryOrBlockId> --kind updates [--json]
  omega memory link list [--json]
  omega memory link delete <linkId> [--json]
  omega memory conflicts [--workspace-id ws] [--include-resolved] [--json]
  omega memory conflict policy [--workspace-id ws] [--strict] [--reviewed-cluster <clusterId>] [--json]
  omega memory conflict resolve <linkId> --action accept-target [--reason "..."] [--json]
  omega memory operations [--kind snapshot.restore] [--limit 25] [--json]
  omega memory reindex [--store .omega/memory.json] [--dry-run] [--json]
      Re-embeds every record with the configured embedder; --dry-run reports the work without calling it.
  omega memory project [--workspace-id ws] [--namespace personal] [--no-operations] [--json]
  omega memory snapshot create [--label baseline] [--workspace-id ws] [--json]
  omega memory snapshot export --out .omega/memory/baseline.json [--label baseline] [--workspace-id ws] [--json]
  omega memory snapshot diff --from .omega/memory/baseline.json [--to .omega/memory/current.json] [--workspace-id ws] [--json]
  omega memory snapshot review --from .omega/memory/baseline.json [--to .omega/memory/current.json] [--reviewed-gate high_importance_reviewed] [--json]
  omega memory snapshot replay --bundle .omega/memory/baseline.json --query "..." [--workspace-id ws] [--shared-block-id block] [--json]
  omega memory snapshot apply --from .omega/memory/baseline.json --to .omega/memory/candidate.json --reviewed-gate high_importance_reviewed [--json]
  omega memory snapshot restore --bundle .omega/memory/baseline.json [--replace-operations] [--allow-fingerprint-mismatch] [--allow-org-rehome --actor-user-id <id>] [--json]
  omega memory export --out bundle.json [--probe "query"] [--seal-key-env VAR [--seal-key-id id]] [--exporter-id id] [--note "..."] [--json]
  omega memory import --bundle bundle.json [--preserve-ids] [--seal-key-env VAR] [--dry-run] [--json]
  omega memory consolidation plan [--bundle .omega/memory/baseline.json] [--out .omega/memory/consolidation-plan.json] [--json]
  omega memory consolidation pressure [--bundle .omega/memory/baseline.json] [--schedule-id nightly-memory] [--out .omega/memory/rest-pressure.json] [--json]
  omega memory consolidation cycle --schedule-id nightly-memory [--interval-ms 86400000] [--force] [--json]
  omega memory consolidation receipt create --plan .omega/memory/consolidation-plan.json [--review-status approved] [--eval-ref eval:retrieval] [--json]
  omega memory consolidation receipt rehearse --receipt <receiptId|receipt.json> [--rehearsal-ref rehearsal:dry-run] [--rehearsed-action all] [--json]
  omega memory consolidation receipt apply --receipt <receiptId|receipt.json> --bundle .omega/memory/baseline.json [--rehearsal rehearsal.json] [--mode dry_run|apply] [--json]
  omega memory consolidation receipt list [--receipt-store .omega/memory-consolidation-receipts.json] [--status ready] [--json]
  omega memory consolidation receipt get <receiptId> [--json]
  omega memory consolidation rollback rehearse --receipt <receiptId|receipt.json> [--apply-result apply.json] [--rehearsal-ref rehearsal:rollback] [--json]
  omega memory consolidation rollback apply --receipt <receiptId|receipt.json> --rollback-bundle .omega/memory/baseline.json [--undo-rehearsal undo.json] [--apply-result apply.json] [--mode dry_run|apply] [--approval-ref approval:id] [--proof-out proof.json] [--proof-store .omega/proof-receipts.json|--save-proof] [--json]
  omega memory consolidation rollback list [--rollback-store .omega/memory-consolidation-rollbacks.json] [--receipt-id id] [--status applied] [--json]
  omega memory consolidation rollback get <rollbackApplyId> [--json]
  omega memory rest-cycle --pressure <pressure.json> [--store .omega/memory.json] [--apply --approved-by <reviewer>] [--json]
  omega memory rest-cycle --watch [--interval-ms 60000] [--store .omega/memory.json] [--json]
      Watch fresh store pressure in dry-run only; interval must be an integer >= 1000 ms.
  ${MEMORY_EVENT_LOG_VERIFY_USAGE}
  ${MEMORY_EVENT_LOG_REPAIR_USAGE}
      Cut a failed log back to its last verified event; a file is copied to <file>.pre-repair-<timestamp> first and nothing is deleted. --dry-run only reports and exits 1 when a repair is needed.
  omega memory lessons plan [--store .omega/chat-memory.json] [--json]
  omega memory lessons sweep --agent-id <agent> [--store .omega/chat-memory.json] [--json]
  omega memory lessons stats [--store .omega/chat-memory.json] [--json]
  omega memory lessons purge-expired [--apply] [--no-decay-eviction] [--limit n] [--store .omega/chat-memory.json] [--json]
  omega memory team tree [--root .omega] [--json]
  omega memory team add <path> [--root .omega] [--as admin] [--json]
  omega memory team grant <path> <principal> --rights read,write [--no-inherit] [--root .omega] [--as admin] [--json]
  omega memory team revoke <path> <principal> [--rights write] [--root .omega] [--as admin] [--json]
  omega memory team grants <path> [--root .omega] [--json]
  omega memory team access <path> <principal> --right read [--root .omega] [--json]
  ${MEMORY_DREAM_RUN_USAGE}
  ${MEMORY_DREAM_SCHEDULE_USAGE}
  ${MEMORY_DREAM_STATUS_USAGE}
  ${MEMORY_DREAM_HISTORY_USAGE}
  ${MEMORY_DREAM_ROLLBACK_USAGE}
  omega memory brief [--store .omega/memory.json] [--out OMEGA-MEMORY.md] [--max-tokens <n>] [--json]
  omega memory doctor [--store .omega/memory.json] [--fix] [--json]
  omega memory evolve [--store .omega/memory.json] [--dry-run] [--apply] [--json]
  omega memory ingest <file> [--store .omega/memory.json] [--org-id org] [--workspace-id ws] [--json]
  omega memory mcp [--store .omega/memory.json] [--http [--port <n>]]
  omega memory multimodal <inspect|ingest|recall|erase> [options] [--json]
  omega memory proxy [--port <n>] [--upstream <url>] [--store .omega/memory.json]

The default store is .omega/memory.json. Use repeated --tag, --agent-id, --scope, and --kind flags or comma-separated --tags, --agent-ids, --scopes, and --kinds values.
`);
}

/** `--no-redact-pii`: the store's write gate keeps personal data as written and still refuses a detected secret pattern. */
const KEEP_PERSONAL_DATA = { redactPii: false } as const;
/** The opt-in a masked `memory put` names (masking is never silent). */
const CLI_KEEP_PERSONAL_DATA = "Pass --no-redact-pii to keep personal data as written; a detected secret pattern is still refused.";
const CLI_UNGATED_WARNING = "WARNING: --no-write-gate bypasses secret, personal-data, and poison screening; content is stored as given.";

async function memoryPut(args: string[], io: MemoryCommandIo): Promise<void> {
  const ungated = args.includes("--no-write-gate");
  const store = new FileMemoryStore(
    storePathFromArgs(args),
    ungated ? { writeGate: false } : args.includes("--no-redact-pii") ? { writeGate: KEEP_PERSONAL_DATA } : {}
  );
  const content = await contentFromArgs(args, io);
  const kind = kindFromArgs(args);
  const ownerId = ownerIdFromArgs(args);
  const orgId = valueAfter(args, "--org-id");
  const explicitScope = valueAfter(args, "--scope");
  const scope = scopeFromArgs(args, "workspace");
  const explicitWorkspaceId = valueAfter(args, "--workspace-id") ?? valueAfter(args, "--project");
  const workspaceId =
    explicitWorkspaceId ??
    (explicitScope === undefined && scope === "workspace"
      ? (path.basename(process.cwd()) || "workspace")
      : undefined);
  const agentId = valueAfter(args, "--agent-id");
  const sessionId = valueAfter(args, "--session-id");
  const metadata = metadataFromArgs(args);
  const input: Mutable<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">> = {
    content,
    scope,
    tags: tagsFromArgs(args),
    // O6 (closed 2026-07-28). This read `numberFromArgs(args, "--importance", 0.5)`, which FABRICATED the
    // one ranking input `MemoryStore.put` refuses to fabricate — the docs state twice that importance is
    // "required and never defaulted", and the shipped operator surface defaulted it. A missing importance
    // is now a refusal that names the flag, matching the library exactly.
    importance: requiredImportanceFromArgs(args)
  };
  if (kind !== undefined) input.kind = kind;
  if (ownerId !== undefined) input.ownerId = ownerId;
  if (orgId !== undefined) input.orgId = orgId;
  if (workspaceId !== undefined) input.workspaceId = workspaceId;
  if (agentId !== undefined) input.agentId = agentId;
  if (sessionId !== undefined) input.sessionId = sessionId;
  if (metadata !== undefined) input.metadata = metadata;
  // GATE-RW-207. The operator surface wrote straight to the store and skipped the provenance stamp the
  // runtime applies to its own writes, so every record an operator taught the agent persisted with no
  // attribution and `memory list --provenance` had nothing to print. Stamp the write that is happening.
  const stamped = stampMemoryProvenance(
    input,
    memoryPutProvenance({
      source: valueAfter(args, "--provenance-source"),
      note: valueAfter(args, "--provenance-note"), ungated
    })
  );
  const { record, deduplicated } = await putMemoryRecordForCli(store, stamped, !args.includes("--allow-duplicate"));
  // Masking is never silent: say which fields and kinds were masked (never the values) and how to keep them.
  const masked = maskedMemoryWrite(record, CLI_KEEP_PERSONAL_DATA);
  const ungatedWarning = ungated ? CLI_UNGATED_WARNING : undefined;
  output(io, args, {
    store: storePathFromArgs(args), record,
    ...(deduplicated ? { deduplicated: true } : {}),
    ...(masked !== undefined ? { masked } : {}),
    ...(ungatedWarning !== undefined ? { warning: ungatedWarning } : {})
  }, [
    ...(ungatedWarning !== undefined ? [ungatedWarning] : []),
    `memory ${record.id} ${deduplicated ? "already stored" : "stored"} (${record.scope}${record.kind ? `/${record.kind}` : ""}) ${summarizeMemoryProvenance(record)}`,
    // The workspace a put took from the folder's name is named, with the flag that reads it back from anywhere else.
    ...(explicitWorkspaceId === undefined && workspaceId !== undefined
      ? [`workspace ${maskEchoedValue(workspaceId)} (this folder's name); read it back elsewhere with --workspace-id ${maskEchoedValue(workspaceId)}`]
      : []),
    ...(masked !== undefined
      ? [`masked personal data in ${masked.fields.join(", ")} (${masked.kinds.join(", ")}). ${masked.optIn}`]
      : [])
  ]);
}

async function memoryList(args: string[], io: MemoryCommandIo): Promise<void> {
  const tenancy = memoryReadTenancyFromArgs(args, "list"), store = memoryStoreFromArgs(args); // --tenancy multi-tenant: the tenant flags are checked before the store is opened
  const ownerId = ownerIdFromArgs(args);
  const orgId = valueAfter(args, "--org-id");
  const workspaceId = valueAfter(args, "--workspace-id");
  const agentId = valueAfter(args, "--agent-id");
  const sessionId = valueAfter(args, "--session-id");
  const kinds = kindsFromArgs(args);
  const tags = tagsFromArgs(args);
  const listed = await store.list(scopeOptionalFromArgs(args)), marks = memorySupersessionMarks(listed), records = listed.filter((record) => { // marks over every listed record, one tenant per link
    return (
      (kinds.length === 0 || (record.kind !== undefined && kinds.includes(record.kind))) &&
      (ownerId === undefined || record.ownerId === ownerId) &&
      (orgId === undefined || record.orgId === orgId) &&
      (workspaceId === undefined || record.workspaceId === workspaceId) &&
      (agentId === undefined || record.agentId === agentId) &&
      (sessionId === undefined || record.sessionId === sessionId) &&
      (tags.length === 0 || tags.every((tag) => record.tags.includes(tag)))
    );
  });
  const showProvenance = args.includes("--provenance"), allTenants = [ownerId, orgId, workspaceId, agentId, sessionId].every((id) => id === undefined); // no tenant flag: the operator view, which says so (memory-list-tenants.ts)
  output(
    io,
    args,
    { store: storePathFromArgs(args), allTenants, count: records.length, records },
    [...(allTenants ? [MEMORY_LIST_ALL_TENANTS_LINE] : []), ...(records.length === 0 ? memoryListEmptyLine(args) : []), ...records.map((record) => {
      const base = `${record.id} ${record.scope}${record.kind ? `/${record.kind}` : ""} ${record.content}${replacedByText(marks.get(record.id))}`;
      return showProvenance ? `${base}\n    ${summarizeMemoryProvenance(record)}` : base;
    })]
  );
}

async function memorySearch(args: string[], io: MemoryCommandIo): Promise<number> {
  const tenancy = memoryReadTenancyFromArgs(args, "search"), store = memoryStoreFromArgs(args); // --tenancy multi-tenant: the tenant flags are checked before the store is opened
  const query = valueAfter(args, "--query") ?? valueAfter(args, "-q") ?? firstPositionalArg(args, MEMORY_SEARCH_VALUE_FLAGS);
  if (!query) {
    throw new Error("Usage: omega memory search --query \"...\"");
  }
  const kinds = kindsFromArgs(args);
  const ownerId = ownerIdFromArgs(args);
  const orgId = valueAfter(args, "--org-id");
  // A search naming no tenant and no scope reads the workspace a plain `memory put` in this folder writes to (the
  // folder's name), when the store holds a record of it, and says so; otherwise the unnamed-tenant refusal stands.
  const folderWorkspace = tenancy === "single-org" && flagList(args, "--scope", "--scopes").length === 0 &&
    Object.values(memoryScopeBindingsFromArgs(args)).every((id) => id === undefined) ? path.basename(process.cwd()) || "workspace" : undefined;
  const inferredWorkspace = folderWorkspace !== undefined && (await store.list("workspace"))
    .some((record) => Object.hasOwn(record, "workspaceId") && record.workspaceId === folderWorkspace) ? folderWorkspace : undefined;
  const workspaceId = valueAfter(args, "--workspace-id") ?? inferredWorkspace;
  const agentId = valueAfter(args, "--agent-id");
  const sessionId = valueAfter(args, "--session-id");
  const tags = tagsFromArgs(args);
  const limit = optionalInt(args, "--limit");
  const eqAsOfToken = args.find((a) => a.startsWith("--as-of="));
  const rawAsOf = valueAfter(args, "--as-of") ?? (eqAsOfToken !== undefined ? eqAsOfToken.slice("--as-of=".length) : undefined);
  let asOfIso: string | undefined;
  if (args.includes("--as-of") || eqAsOfToken !== undefined) {
    if (!rawAsOf || rawAsOf.trim().length === 0 || Number.isNaN(Date.parse(rawAsOf))) {
      const msg = `Invalid --as-of date "${rawAsOf ?? ""}". Pass a valid ISO-8601 timestamp or date (e.g. 2026-01-01).`;
      if (args.includes("--json")) {
        io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      } else {
        (io.stderr ?? process.stderr).write(`${msg}\n`);
      }
      return 2;
    }
    asOfIso = new Date(rawAsOf).toISOString();
  }
  const queryInput: Mutable<MemoryQuery> = {
    text: query,
    scopes: scopesFromArgs(args)
  };
  if (asOfIso !== undefined) setOwn(queryInput, "asOf", { validTime: asOfIso, transactionTime: asOfIso });
  if (kinds.length) queryInput.kinds = kinds;
  if (ownerId !== undefined) queryInput.ownerId = ownerId;
  if (orgId !== undefined) queryInput.orgId = orgId;
  if (workspaceId !== undefined) queryInput.workspaceId = workspaceId;
  if (agentId !== undefined) queryInput.agentId = agentId;
  if (sessionId !== undefined) queryInput.sessionId = sessionId;
  if (tags.length) queryInput.tags = tags;
  // Apply --limit after --as-of filtering so newer records outside the cutoff cannot crowd out historical matches.
  if (limit !== undefined && asOfIso === undefined) queryInput.limit = limit;
  // Quarantined memory (written but not endorsed by a review) is outside recall by
  // default. An operator inspecting the shelf asks for it explicitly.
  if (hasFlag(args, "--include-quarantined")) setOwn(queryInput, "includeQuarantined", true); // an own field, past any inherited setter (P-POLL)
  // `--strategy` OVERRIDES the law; omitting it takes the product default ("auto": classify the
  // query's shape and pick). `--strategy off` restores the pre-strategy composed law, which is what an
  // operator reproducing an archived ranking needs and the only way to get the old behaviour back
  // without editing code.
  const strategy = memoryRetrievalStrategyFromArgs(args);
  if (strategy !== undefined) queryInput.retrieval = { strategy };
  // Symmetric with `memory put`: an explicitly requested tenant-bound scope with no tenant id is a
  // query that cannot match anything, so it is refused by name instead of returning a silent zero.
  const bindings = { ...memoryScopeBindingsFromArgs(args), ...(inferredWorkspace !== undefined ? { workspace: inferredWorkspace } : {}) };
  const refusal = memoryScopeBindingRefusal({
    command: "memory search",
    explicitScopes: flagList(args, "--scope", "--scopes"),
    bindings
  });
  if (refusal !== undefined) {
    return refuseScopeQuery(io, args, "memory search", refusal);
  }
  const rawResults = await store.search(tenancy === "multi-tenant" ? memoryCallerQuery(queryInput, tenancy) : queryInput); // the multi-tenant gate's copy, so an org-less record is no organization's
  const asOfMs = asOfIso !== undefined ? Date.parse(asOfIso) : undefined;
  const filteredResults = asOfMs !== undefined
    ? rawResults.filter((hit) => {
        const createdMs = Date.parse(hit.record.createdAt);
        if (Number.isNaN(createdMs) || createdMs > asOfMs) return false;
        try {
          const env = readBitemporalEnvelope(hit.record.metadata);
          if (env !== undefined) {
            const recordedMs = Date.parse(env.recordedAt);
            if (Number.isFinite(recordedMs) && recordedMs > asOfMs) return false;
            const validFromMs = Date.parse(env.validFrom);
            if (Number.isFinite(validFromMs) && validFromMs > asOfMs) return false;
            if (env.validTo !== undefined) {
              const validToMs = Date.parse(env.validTo);
              if (Number.isFinite(validToMs) && validToMs <= asOfMs) return false;
            }
            if (env.invalidatedAt !== undefined) {
              const invalidatedMs = Date.parse(env.invalidatedAt);
              if (Number.isFinite(invalidatedMs) && invalidatedMs <= asOfMs) return false;
            }
          }
        } catch {
          // ignore malformed bitemporal metadata
        }
        return true;
      })
    : rawResults;
  const results = asOfMs !== undefined && limit !== undefined ? filteredResults.slice(0, limit) : filteredResults;
  // The law is printed ABOVE the rows, once, because it is a property of the query and identical for
  // every row. Silent when the store reported none (`--strategy off`), so the human output never
  // names a law that did not run.
  const law = results[0]?.strategy;
  const lawLine = law === undefined
    ? []
    : [memoryRankingLine(law, `set by --strategy ${law.strategy}`)]; // user terms; --json keeps the strategy fields
  // An empty recall result is a legitimate answer, but never an unexplained one: when the store holds
  // records this query could not reach because it named no tenant, say which flag would reach them.
  const reachability = results.length === 0
    ? memoryScopeReachability({ records: (await store.list()).filter((record) => tenancy === "single-org" || record.orgId === orgId), bindings }) // multi-tenant: only the named organization's records
    : undefined;
  // GATE-CT-006 / QA-0165 — an empty result caused by an UNNAMED tenant is not an answer about the
  // data, so it is refused rather than returned as a successful zero. A query that named any tenant,
  // or declared its own scope, keeps exit 0 and the explanation below.
  const unboundRefusal = memoryScopeUnboundQueryRefusal({
    command: "memory search",
    explicitScopes: flagList(args, "--scope", "--scopes"),
    bindings,
    reachability
  });
  if (unboundRefusal !== undefined) {
    return refuseScopeQuery(io, args, "memory search", unboundRefusal);
  }
  output(
    io,
    args,
    {
      store: storePathFromArgs(args),
      query,
      count: results.length,
      results,
      ...(inferredWorkspace !== undefined ? { inferredWorkspaceId: inferredWorkspace } : {}),
      ...(reachability !== undefined
        ? { unreachableScopes: reachability.unreachable, hint: reachability.message }
        : {})
    },
    [
      ...(inferredWorkspace !== undefined
        ? [`searched workspace ${maskEchoedValue(inferredWorkspace)} (this folder's name); --workspace-id picks another`]
        : []),
      ...lawLine,
      ...results.map((result) => `${result.score.toFixed(2)} ${result.record.id} ${result.record.content}${memorySearchTurnLabel(result.record)}`),
      ...(reachability !== undefined ? [reachability.message] : results.length === 0 ? memorySearchEmptyLine(args) : []) // an empty result says so
    ]
  );
  return 0;
}

/** The tenant ids this argv supplied, in the shape the scope-binding law reads. */
function memoryScopeBindingsFromArgs(args: string[]): MemoryScopeBindings {
  return {
    workspace: valueAfter(args, "--workspace-id"),
    agent: valueAfter(args, "--agent-id"),
    user: ownerIdFromArgs(args),
    org: valueAfter(args, "--org-id"),
    session: valueAfter(args, "--session-id")
  };
}

/**
 * Parse `--strategy`, rejecting anything that is not a real setting.
 *
 * Validated rather than cast: an unrecognised value passed through as a "strategy" would be planned
 * against, `OVERRIDES[unknown]` would be `undefined`, and the query would silently run under a law
 * with no weights at all — a typo that changes the ranking and says nothing. A wrong flag has to be a
 * loud error, not a quiet third behaviour.
 */
function memoryRetrievalStrategyFromArgs(args: readonly string[]): MemoryRetrievalStrategyRequest | undefined {
  const raw = valueAfter([...args], "--strategy");
  if (raw === undefined) {
    return undefined;
  }
  const allowed: readonly string[] = [...MEMORY_RETRIEVAL_STRATEGIES, "auto", "off"];
  if (!allowed.includes(raw)) {
    throw new Error(`Unknown --strategy "${raw}". Expected one of: ${allowed.join(", ")}.`);
  }
  return raw as MemoryRetrievalStrategyRequest;
}

async function memoryDelete(args: string[], io: MemoryCommandIo): Promise<number> {
  // A delete that names a tenant (--owner-id or --user-id, --org-id, --workspace-id, --agent-id or --agent-ids,
  // --session-id, with --org-id beside any of the others) removes only that tenant's own records; any other goes
  // through the tenant view, which refuses it: one the identity cannot see reads as an unknown id, a shared one it
  // sees (a global record) is kept and reported as not deleted. An unflagged delete stays the operator path in single-org (multi-tenant
  // refuses it), the only one that deletes a shared record. The arguments are checked first, before the store is opened: an argument the
  // delete would not read is refused, so a misspelt or valueless tenant flag cannot turn the call into the administrator's.
  const { tenant, tenancy } = memoryDeleteTenantFromArgs(args); // --tenancy: single-org (the default) or multi-tenant
  const id = firstPositionalArg(args, MEMORY_DELETE_VALUE_FLAGS) ?? valueAfter(args, "--id");
  if (!id) {
    throw new Error("Usage: omega memory delete <memoryId>");
  }
  const rawStore = new FileMemoryStore(storePathFromArgs(args)); // the operator's: --tenancy rules the view and the check below
  if (args.includes("--all-tenants")) { await memoryDeleteAcrossTenants(rawStore, id, tenant, args, io); return 0; }
  // No tenant flag (single-org: multi-tenant refused it above): the administrator's delete, as for a record the tenant owns; else the view.
  let store: MemoryStore = rawStore;
  const view = Object.keys(tenant).length > 0 ? createTenantScopedMemoryStore(rawStore, tenant, { tenancy }) : undefined;
  // The record as the named tenant sees it; undefined when it may not see it, or when no tenant is named.
  const seen = view === undefined ? undefined : (await rawStore.list(undefined, { identity: tenant })).find((record) => record.id === id); // the file as the named tenant reads it, so a kept org-less record still names --all-tenants
  if (view !== undefined && !memoryCallerMayDelete(seen, { identity: tenant }, tenancy)) store = view;
  // `--verify` (a.k.a. `--erase`): right-to-be-forgotten erasure — cascade referencing links, redact
  // the audit content (keep a proof hash), and re-read to verify nothing remains, returning a receipt.
  if (args.includes("--verify") || args.includes("--erase")) {
    const reason = valueAfter(args, "--reason");
    const requestedBy = valueAfter(args, "--requested-by");
    const receipt = await verifiablyDeleteMemory(store, id, {
      cascadeLinks: !args.includes("--no-cascade"), ...(store === rawStore ? {} : { verifyAttempts: 1 }),
      ...(reason !== undefined ? { reason } : {}),
      ...(requestedBy !== undefined ? { requestedBy } : {})
    });
    const receiptJson = memoryDeletionReceiptToJson(receipt);
    // `--receipt-out` keeps the erasure proof as a file an auditor can archive, instead of only printing it.
    const receiptOut = valueAfter(args, "--receipt-out");
    if (receiptOut !== undefined) {
      await writeJsonFile(receiptOut, receiptJson);
    }
    output(io, args, {
      store: storePathFromArgs(args),
      receipt: receiptJson,
      ...(receiptOut !== undefined ? { receiptOut } : {})
    }, [summarizeMemoryDeletionReceipt(receipt), ...(receiptOut !== undefined ? [`receipt written to ${receiptOut}`] : [])]);
    return memoryDeleteEraseExitCode(receipt);
  }
  const deleted = await store.delete(id);
  output(io, args, { store: storePathFromArgs(args), id, deleted }, [`memory ${id} ${deleted ? "deleted" : store !== rawStore && seen !== undefined ? memoryDeleteKeptReason(seen, tenancy) : "not found"}`]); return 0; // a plain delete exits 0, an unknown id included
}

async function memoryBlock(args: string[], io: MemoryCommandIo): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMemoryHelp(io);
    return 0;
  }
  if (command === "create") {
    const code = await memoryBlockCreate(commandArgs, io);
    return code;
  }
  if (command === "list") {
    await memoryBlockList(commandArgs, io);
    return 0;
  }
  if (command === "update") {
    const code = await memoryBlockUpdate(commandArgs, io);
    return code;
  }
  if (command === "attach") {
    await memoryBlockAttach(commandArgs, io);
    return 0;
  }
  if (command === "detach") {
    await memoryBlockDetach(commandArgs, io);
    return 0;
  }
  if (command === "delete") return memoryBlockDelete(commandArgs, io); throw new Error(`Unknown memory block command: ${command}`); // block delete, on this line so no line below moves
}

async function memoryBlockCreate(args: string[], io: MemoryCommandIo): Promise<number> {
  const store = memoryStoreFromArgs(args);
  const label = valueAfter(args, "--label") ?? firstPositionalArg(args, MEMORY_BLOCK_CREATE_VALUE_FLAGS);
  if (!label) {
    throw new Error("Usage: omega memory block create --label <label> --content \"...\" --scope <scope>");
  }
  const description = valueAfter(args, "--description");
  const namespace = valueAfter(args, "--namespace");
  const ownerId = ownerIdFromArgs(args);
  const workspaceId = valueAfter(args, "--workspace-id");
  const agentIds = agentIdsFromArgs(args);
  const limit = optionalInt(args, "--limit");
  const metadata = metadataFromArgs(args);
  const input: Mutable<MemoryBlockCreateInput> = {
    label,
    content: await contentFromArgs(args, io),
    scope: scopeFromArgs(args, "workspace"),
    tags: tagsFromArgs(args),
    readOnly: hasFlag(args, "--read-only")
  };
  if (description !== undefined) input.description = description;
  if (namespace !== undefined) input.namespace = namespace;
  if (ownerId !== undefined) input.ownerId = ownerId;
  if (workspaceId !== undefined) input.workspaceId = workspaceId;
  if (agentIds.length) input.agentIds = agentIds;
  if (limit !== undefined) input.limit = limit;
  if (metadata !== undefined) input.metadata = metadata;
  // content over the limit is refused with nothing written, unless --truncate asks for the cut.
  return writeMemoryBlockWithinLimit(io, args, { verb: "created", label, sent: input.content, limit }, () => store.createBlock(input, actorFromArgs(args)));
}

async function memoryBlockList(args: string[], io: MemoryCommandIo): Promise<void> {
  const store = memoryStoreFromArgs(args);
  const filter: Mutable<MemoryBlockFilter> = {};
  const scope = scopeOptionalFromArgs(args);
  const ownerId = ownerIdFromArgs(args);
  const workspaceId = valueAfter(args, "--workspace-id");
  const agentId = valueAfter(args, "--agent-id");
  const namespace = valueAfter(args, "--namespace");
  const tags = tagsFromArgs(args);
  if (scope !== undefined) filter.scope = scope;
  if (ownerId !== undefined) filter.ownerId = ownerId;
  if (workspaceId !== undefined) filter.workspaceId = workspaceId;
  if (agentId !== undefined) filter.agentId = agentId;
  if (namespace !== undefined) filter.namespace = namespace;
  if (tags.length) filter.tags = tags;
  const blocks = await store.listBlocks(filter);
  output(io, args, { store: storePathFromArgs(args), count: blocks.length, blocks }, blocks.map((block) => `${block.id} ${block.scope}/${block.label} v${block.version} ${block.content}`));
}

async function memoryBlockUpdate(args: string[], io: MemoryCommandIo): Promise<number> {
  const target = await memoryBlockUpdateTarget(args, io, firstPositionalArg(args, MEMORY_BLOCK_UPDATE_VALUE_FLAGS) ?? valueAfter(args, "--id")); if (typeof target === "number") return target;
  const id = target.id; if (!id) {
    throw new Error("Usage: omega memory block update <blockId> [--content \"...\"] [--label <label>]");
  }
  const content = hasContentArgs(args) ? await contentFromArgs(args, io) : undefined;
  const store = memoryStoreFromArgs(args);
  const label = target.selected ? undefined : valueAfter(args, "--label"); // a selecting --label renames nothing
  const description = valueAfter(args, "--description");
  const namespace = valueAfter(args, "--namespace");
  const ownerId = ownerIdFromArgs(args);
  const workspaceId = target.selected ? undefined : valueAfter(args, "--workspace-id"); // a selecting --workspace-id moves nothing
  const agentIds = agentIdsFromArgs(args);
  const limit = optionalInt(args, "--limit");
  const metadata = metadataFromArgs(args);
  const patch: Mutable<MemoryBlockUpdateInput> = {};
  if (label !== undefined) patch.label = label;
  if (content !== undefined) patch.content = content;
  if (description !== undefined) patch.description = description;
  if (namespace !== undefined) patch.namespace = namespace;
  if (ownerId !== undefined) patch.ownerId = ownerId;
  if (workspaceId !== undefined) patch.workspaceId = workspaceId;
  if (agentIds.length) patch.agentIds = agentIds;
  if (tagsWereProvided(args)) patch.tags = tagsFromArgs(args);
  if (hasFlag(args, "--read-only")) patch.readOnly = true;
  if (hasFlag(args, "--writable")) patch.readOnly = false;
  if (limit !== undefined) patch.limit = limit;
  if (metadata !== undefined) patch.metadata = metadata;
  // content (sent, or the current one) over the limit (set, or the current one) is refused, unless --truncate.
  return updateMemoryBlockWithinLimit(io, args, store, id, patch);
}

async function memoryBlockAttach(args: string[], io: MemoryCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MEMORY_BLOCK_ATTACH_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const agentId = valueAfter(args, "--agent-id") ?? valueAfter(args, "--agent");
  if (!id || !agentId) {
    throw new Error("Usage: omega memory block attach <blockId> --agent-id <agentId>");
  }
  const store = memoryStoreFromArgs(args);
  const block = await store.attachBlock(await resolveMemoryBlockId(store, id), agentId, actorFromArgs(args));
  output(io, args, { store: storePathFromArgs(args), block }, [`block ${block.id} attached to ${agentId}`]);
}

async function memoryBlockDetach(args: string[], io: MemoryCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MEMORY_BLOCK_ATTACH_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const agentId = valueAfter(args, "--agent-id") ?? valueAfter(args, "--agent");
  if (!id || !agentId) {
    throw new Error("Usage: omega memory block detach <blockId> --agent-id <agentId>");
  }
  const store = memoryStoreFromArgs(args);
  const block = await store.detachBlock(await resolveMemoryBlockId(store, id), agentId, actorFromArgs(args));
  output(io, args, { store: storePathFromArgs(args), block }, [`block ${block.id} detached from ${agentId}`]);
}

async function memoryLink(args: string[], io: MemoryCommandIo): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMemoryHelp(io);
    return 0;
  }
  if (command === "create") {
    await memoryLinkCreate(commandArgs, io);
    return 0;
  }
  if (command === "list") {
    await memoryLinkList(commandArgs, io);
    return 0;
  }
  if (command === "delete") {
    await memoryLinkDelete(commandArgs, io);
    return 0;
  }
  throw new Error(`Unknown memory link command: ${command}`);
}

async function memoryLinkCreate(args: string[], io: MemoryCommandIo): Promise<void> {
  const sourceId = valueAfter(args, "--source-id") ?? valueAfter(args, "--source");
  const targetId = valueAfter(args, "--target-id") ?? valueAfter(args, "--target");
  if (!sourceId || !targetId) {
    throw new Error("Usage: omega memory link create --source-id <id> --target-id <id> [--kind updates]");
  }
  const store = memoryStoreFromArgs(args);
  const label = valueAfter(args, "--label");
  const metadata = metadataFromArgs(args);
  const input: Mutable<MemoryLinkCreateInput> = {
    sourceId,
    targetId,
    kind: linkKindFromArgs(args),
    weight: numberFromArgs(args, "--weight", 1)
  };
  if (label !== undefined) input.label = label;
  if (metadata !== undefined) input.metadata = metadata;
  const link = await store.createLink(await validateMemoryLinkCreateInput(store, input), actorFromArgs(args));
  output(io, args, { store: storePathFromArgs(args), link }, [`link ${link.id} ${link.sourceId} -${link.kind}-> ${link.targetId}`]);
}

async function memoryLinkList(args: string[], io: MemoryCommandIo): Promise<void> {
  const store = memoryStoreFromArgs(args);
  const links = await store.listLinks();
  output(io, args, { store: storePathFromArgs(args), count: links.length, links }, links.map((link) => `${link.id} ${link.sourceId} -${link.kind}-> ${link.targetId}`));
}

async function memoryLinkDelete(args: string[], io: MemoryCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MEMORY_LINK_DELETE_VALUE_FLAGS) ?? valueAfter(args, "--id");
  if (!id) {
    throw new Error("Usage: omega memory link delete <linkId>");
  }
  const store = memoryStoreFromArgs(args);
  const deleted = await store.deleteLink(id, actorFromArgs(args));
  output(io, args, { store: storePathFromArgs(args), id, deleted }, [`link ${id} ${deleted ? "deleted" : "not found"}`]);
}

async function memoryConflicts(args: string[], io: MemoryCommandIo): Promise<number> {
  if (requestsHelp(args) || args[0] === "help") {
    io.stdout.write("Usage:\n  omega memory conflicts [--workspace-id ws] [--include-resolved] [--json]\n  omega memory conflict policy [--workspace-id ws] [--strict] [--reviewed-cluster <clusterId>] [--json]\n  omega memory conflict resolve <linkId> --action accept-target [--reason \"...\"] [--json]\n\nUse --store <path> to select the memory store. Help does not open it.\n");
    return 0;
  }
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "list" || command === "review" || command.startsWith("--")) {
    await memoryConflictList(command === "list" || command === "review" ? commandArgs : args, io);
    return 0;
  }
  if (command === "resolve") {
    await memoryConflictResolve(commandArgs, io);
    return 0;
  }
  if (command === "policy") {
    await memoryConflictPolicy(commandArgs, io);
    return 0;
  }
  throw new Error(`Unknown memory conflict command: ${command}`);
}

async function memoryConflictList(args: string[], io: MemoryCommandIo): Promise<void> {
  const store = memoryStoreFromArgs(args);
  const review = createMemoryConflictReview({
    records: await store.list(),
    blocks: await store.listBlocks(),
    links: await store.listLinks(),
    options: projectionOptionsFromArgs(args),
    includeResolved: hasFlag(args, "--include-resolved")
  });
  output(io, args, { store: storePathFromArgs(args), review: memoryConflictReviewToJson(review) }, [
    `memory conflicts: ${review.stats.total} open (${review.stats.contradictions} contradictions, ${review.stats.supersessions} updates)`,
    ...review.conflicts.map((conflict) => `${conflict.linkId} ${conflict.kind}/${conflict.severity} ${conflict.source.label} -> ${conflict.target.label}`)
  ]);
}

async function memoryConflictPolicy(args: string[], io: MemoryCommandIo): Promise<void> {
  const store = memoryStoreFromArgs(args);
  const review = createMemoryConflictReview({
    records: await store.list(),
    blocks: await store.listBlocks(),
    links: await store.listLinks(),
    options: projectionOptionsFromArgs(args),
    includeResolved: hasFlag(args, "--include-resolved")
  });
  const policy = createMemoryConflictPolicyReview(review, conflictPolicyOptionsFromArgs(args));
  const pending = policy.gates.filter((gate) => gate.status === "pending").length;
  const failed = policy.gates.filter((gate) => gate.status === "failed").length;
  output(io, args, {
    store: storePathFromArgs(args),
    review: memoryConflictReviewToJson(review),
    policy: memoryConflictPolicyReviewToJson(policy)
  }, [
    `memory conflict policy: ${policy.status} (${policy.risk}); ${pending} pending gates, ${failed} failed gates, ${review.stats.clusters} clusters`
  ]);
}

async function memoryConflictResolve(args: string[], io: MemoryCommandIo): Promise<void> {
  const linkId = firstPositionalArg(args, MEMORY_CONFLICT_RESOLVE_VALUE_FLAGS) ?? valueAfter(args, "--link-id") ?? valueAfter(args, "--id");
  if (!linkId) {
    throw new Error("Usage: omega memory conflict resolve <linkId> --action accept-target");
  }
  const store = memoryStoreFromArgs(args);
  const review = createMemoryConflictReview({
    records: await store.list(),
    blocks: await store.listBlocks(),
    links: await store.listLinks(),
    options: projectionOptionsFromArgs(args),
    includeResolved: true
  });
  const conflict = review.conflicts.find((item) => item.linkId === linkId);
  if (conflict === undefined) {
    throw new Error(`No memory conflict found for link ${linkId}.`);
  }
  const action = conflictResolutionActionFromArgs(args);
  if (!conflict.suggestedActions.includes(action)) {
    throw new Error(`Action ${action} is not valid for ${conflict.kind}.`);
  }
  let deleted: boolean;
  if (linkId.startsWith("implicit_")) {
    const winnerId = action === "accept_target" ? conflict.link.targetId : conflict.link.sourceId;
    const loserId = action === "accept_target" ? conflict.link.sourceId : conflict.link.targetId;
    const loser = await store.get(loserId);
    const winner = await store.get(winnerId);
    if (loser !== undefined) {
      await store.update(loserId, {
        metadata: {
          ...(loser.metadata ?? {}),
          conflict_resolved: true,
          resolved_in_favor_of: winnerId
        }
      });
    }
    if (winner !== undefined && action !== "dismiss") {
      await store.update(winnerId, {
        metadata: {
          ...(winner.metadata ?? {}),
          supersedes: loserId
        }
      });
    }
    deleted = true;
  } else {
    deleted = await store.deleteLink(linkId, conflictResolutionActorFromArgs(args, conflict, action));
  }
  const nextReview = createMemoryConflictReview({
    records: await store.list(),
    blocks: await store.listBlocks(),
    links: await store.listLinks(),
    options: projectionOptionsFromArgs(args)
  });
  output(io, args, {
    store: storePathFromArgs(args),
    conflict,
    action,
    deleted,
    review: memoryConflictReviewToJson(nextReview)
  }, [`memory conflict ${linkId} resolved with ${action}`]);
}

async function memoryOperations(args: string[], io: MemoryCommandIo): Promise<void> {
  const store = memoryStoreFromArgs(args);
  const filter: Mutable<MemoryOperationFilter> = {};
  const kind = operationKindFromArgs(args);
  const actorAgentId = valueAfter(args, "--actor-agent-id");
  const actorUserId = valueAfter(args, "--actor-user-id");
  const memoryId = valueAfter(args, "--memory-id");
  const blockId = valueAfter(args, "--block-id");
  const linkId = valueAfter(args, "--link-id");
  const limit = optionalInt(args, "--limit");
  if (kind !== undefined) filter.kind = kind;
  if (actorAgentId !== undefined) filter.actorAgentId = actorAgentId;
  if (actorUserId !== undefined) filter.actorUserId = actorUserId;
  if (memoryId !== undefined) filter.memoryId = memoryId;
  if (blockId !== undefined) filter.blockId = blockId;
  if (linkId !== undefined) filter.linkId = linkId;
  if (limit !== undefined) filter.limit = limit;
  const operations = await store.listOperations(filter);
  output(io, args, { store: storePathFromArgs(args), count: operations.length, operations }, operations.map((operation) => `${operation.createdAt} ${operation.kind} ${operation.memoryId ?? operation.blockId ?? operation.linkId ?? operation.id}`));
}

/** Rebuild the store's retrieval index through the same concrete-store API used by the SDK. */
async function memoryReindex(args: string[], io: MemoryCommandIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    io.stdout.write("omega memory reindex [--store <path>] [--dry-run] [--json]\n");
    return 0;
  }
  const store = memoryStoreFromArgs(args);
  const totalRecords = (await store.list()).length;
  const dryRun = hasFlag(args, "--dry-run");
  if (dryRun) {
    output(io, args, {
      store: storePathFromArgs(args),
      dryRun: true,
      totalRecords,
      recordsToIndex: totalRecords
    }, [`memory reindex: ${totalRecords} record(s) would be re-embedded`]);
    return 0;
  }

  const indexedRecords = await store.refreshRetrievalIndex();
  const warning = totalRecords > 0 && indexedRecords === 0
    ? "No vectors were produced; configure an embedder and check provider credentials or limits."
    : undefined;
  output(io, args, {
    store: storePathFromArgs(args),
    dryRun: false,
    totalRecords,
    indexedRecords,
    ...(warning === undefined ? {} : { warning })
  }, [
    `memory reindex: indexed ${indexedRecords}/${totalRecords} record(s)`,
    ...(warning === undefined ? [] : [`WARNING: ${warning}`])
  ]);
  return 0;
}

/**
 * D4 RESIDUAL — the operator surface for the junk already on disk.
 *
 * `sweepLegacyOperationalLessons` existed with no way to invoke it, which is the same defect as not having
 * it: an attack read the owner's own live store hours after the write-path fix landed and found it still
 * 31.8% machine chatter, still `workspace`-scoped, still at importance 0.9 — the highest-ranked content in
 * a real store. `plan` writes nothing so the migration can be inspected before it is run.
 */
async function memoryLessons(args: string[], io: MemoryCommandIo): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  // `omega memory lessons --help` asked for help and got `Unknown memory lessons command: --help`.
  // Help is a CLI-wide convention at every depth, so the group answers with the family help.
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    printMemoryHelp(io);
    return 0;
  }
  const store = memoryStoreFromArgs(commandArgs);

  if (command === "plan") {
    const plan = await planOperationalLessonSweep(store);
    output(
      io,
      commandArgs,
      {
        store: storePathFromArgs(commandArgs),
        inspected: plan.inspected,
        alreadyMigrated: plan.alreadyMigrated,
        protectedHuman: plan.protectedHuman,
        ambiguous: plan.ambiguous.map(({ record, reasons }) => ({ id: record.id, reasons })),
        candidates: plan.candidates.map((candidate) => ({
          id: candidate.record.id,
          scope: candidate.record.scope,
          importance: candidate.record.importance,
          content: candidate.record.content,
          reasons: candidate.reasons
        }))
      },
      [
        `memory lessons plan: ${plan.candidates.length} legacy lesson(s) of ${plan.inspected} record(s); ${plan.alreadyMigrated} already migrated`,
        `  ${plan.ambiguous.length} ambiguous record(s) left unchanged; ${plan.protectedHuman} explicitly human-authored record(s) protected`,
        ...plan.ambiguous.map(({ record, reasons }) => `  SKIPPED ${record.id}: ${reasons.join("; ")}`),
        ...plan.candidates.map((candidate) => `  ${candidate.record.id} ${candidate.record.scope}/${candidate.record.importance}: ${candidate.reasons.join("; ")}`)
      ]
    );
    return 0;
  }

  if (command === "sweep") {
    const fallbackAgentId = valueAfter(commandArgs, "--agent-id");
    if (fallbackAgentId === undefined) {
      // An operational lesson MUST be agent-bound, and a legacy `workspace`-scoped one carries no
      // `agentId`. There is no safe default to invent here, so the command refuses rather than guessing.
      throw new Error(
        "memory lessons sweep requires --agent-id <agent>: a legacy workspace-scoped lesson carries no " +
          "agent identity, and an operational lesson must be bound to one."
      );
    }
    const result = await sweepLegacyOperationalLessons(store, { fallbackAgentId });
    output(
      io,
      commandArgs,
      {
        store: storePathFromArgs(commandArgs),
        inspected: result.inspected,
        alreadyMigrated: result.alreadyMigrated,
        protectedHuman: result.protectedHuman,
        ambiguous: result.ambiguous.map(({ record, reasons }) => ({ id: record.id, reasons })),
        candidates: result.candidates.length,
        migrated: result.migrated,
        distinctAfter: result.distinctAfter,
        failures: result.failures
      },
      [
        `memory lessons sweep: migrated ${result.migrated}/${result.candidates.length} into ${result.distinctAfter} distinct lesson(s); ${result.failures.length} failure(s)`,
        `  ${result.ambiguous.length} ambiguous record(s) left unchanged; ${result.protectedHuman} explicitly human-authored record(s) protected`,
        ...result.failures.map((failure) => `  FAILED ${failure.id}: ${failure.error}`)
      ]
    );
    return result.failures.length > 0 ? 1 : 0;
  }

  if (command === "stats") {
    // The measurement half of the lesson-hygiene migration. `plan` says what the migration WOULD do; this says what the
    // store IS, before and after, so "the sweep worked" is a diff of two histograms rather than a claim.
    const stats = await operationalLessonStats(store);
    output(io, commandArgs, { store: storePathFromArgs(commandArgs), ...stats }, renderLessonStats(stats, storePathFromArgs(commandArgs)));
    return 0;
  }

  if (command === "purge-expired") {
    // A TTL was invisibility, never deletion: an elapsed lesson stayed on disk and in every linear
    // scan forever. `--apply` is required, and its absence is a dry run rather than an error, so the
    // safe call is the short one.
    const result = await purgeExpired(store, {
      apply: hasFlag(commandArgs, "--apply"),
      ...(optionalInt(commandArgs, "--limit") !== undefined ? { limit: optionalInt(commandArgs, "--limit")! } : {})
    });
    // The maintenance sweep rides the same `--apply`: decay eviction (a soft delete, ON unless `--no-decay-eviction`), then the purge of tombstones past retention.
    const sweep = hasFlag(commandArgs, "--apply") ? await runMemoryMaintenance(store, { decayEviction: !hasFlag(commandArgs, "--no-decay-eviction") }) : undefined;
    output(io, commandArgs, { store: storePathFromArgs(commandArgs), ...result, ...(sweep === undefined ? {} : { maintenance: { evicted: sweep.eviction.evicted, tombstonesPurged: sweep.tombstonesPurged } }) }, [...renderExpiredPurge(result, storePathFromArgs(commandArgs)), ...(sweep === undefined ? [] : [`memory maintenance: evicted ${String(sweep.eviction.evicted.length)} decayed memor${sweep.eviction.evicted.length === 1 ? "y" : "ies"} (recoverable), purged ${String(sweep.tombstonesPurged)} expired tombstone(s)`])]);
    return result.failures.length > 0 ? 1 : 0;
  }

  throw new Error(`Unknown memory lessons command: ${String(command)}`);
}

async function memoryProject(args: string[], io: MemoryCommandIo): Promise<void> {
  const store = memoryStoreFromArgs(args);
  const projection = await store.project(projectionOptionsFromArgs(args));
  output(io, args, { store: storePathFromArgs(args), projection }, [
    `memory projection: ${projection.nodes.length} nodes, ${projection.edges.length} edges, ${projection.timeline.length} timeline items`
  ]);
}

async function memorySnapshot(args: string[], io: MemoryCommandIo): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMemoryHelp(io);
    return 0;
  }
  if (command === "create") {
    await memorySnapshotCreate(commandArgs, io);
    return 0;
  }
  if (command === "export") {
    await memorySnapshotExport(commandArgs, io);
    return 0;
  }
  if (command === "diff") {
    await memorySnapshotDiff(commandArgs, io);
    return 0;
  }
  if (command === "review") {
    await memorySnapshotReview(commandArgs, io);
    return 0;
  }
  if (command === "replay") {
    return memorySnapshotReplay(commandArgs, io);
  }
  if (command === "apply") {
    await memorySnapshotApply(commandArgs, io);
    return 0;
  }
  if (command === "restore") {
    await memorySnapshotRestore(commandArgs, io);
    return 0;
  }
  throw new Error(`Unknown memory snapshot command: ${command}`);
}

async function memorySnapshotCreate(args: string[], io: MemoryCommandIo): Promise<void> {
  const store = memoryStoreFromArgs(args);
  const snapshot = await store.snapshot(snapshotOptionsFromArgs(args));
  output(io, args, { store: storePathFromArgs(args), snapshot }, [`snapshot ${snapshot.id} created (${String(snapshot.stats.records)} records, ${String(snapshot.stats.blocks)} blocks)`]);
}

async function memorySnapshotExport(args: string[], io: MemoryCommandIo): Promise<void> {
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--bundle-out");
  if (!out) {
    throw new Error("Usage: omega memory snapshot export --out <bundle.json>");
  }
  const store = memoryStoreFromArgs(args);
  const bundle = await store.exportSnapshot(snapshotExportOptionsFromArgs(args));
  const bundleJson = memorySnapshotBundleToJson(bundle);
  await writeJsonFile(out, bundleJson);
  output(io, args, { store: storePathFromArgs(args), out, bundle: bundleJson }, [`snapshot bundle ${bundle.id} exported to ${out}`]);
}

async function memorySnapshotDiff(args: string[], io: MemoryCommandIo): Promise<void> {
  const fromPath = valueAfter(args, "--from") ?? valueAfter(args, "--bundle");
  if (!fromPath) {
    throw new Error("Usage: omega memory snapshot diff --from <baseline.json> [--to <candidate.json>]");
  }
  const from = await readMemorySnapshotBundle(fromPath);
  const toPath = valueAfter(args, "--to");
  const to = toPath !== undefined ? await readMemorySnapshotBundle(toPath) : await memoryStoreFromArgs(args).exportSnapshot(snapshotExportOptionsFromArgs(args));
  const diff = diffMemorySnapshotBundles(from, to);
  const diffJson = memorySnapshotBundleDiffToJson(diff);
  const stats = diff.stats.total as JsonObject;
  output(io, args, { store: storePathFromArgs(args), from: fromPath, ...(toPath !== undefined ? { to: toPath } : {}), diff: diffJson }, [
    `memory snapshot diff: +${String(stats.added ?? 0)} -${String(stats.removed ?? 0)} ~${String(stats.changed ?? 0)} unchanged ${String(stats.unchanged ?? 0)}`
  ]);
}

async function memorySnapshotReview(args: string[], io: MemoryCommandIo): Promise<void> {
  const fromPath = valueAfter(args, "--from") ?? valueAfter(args, "--bundle");
  if (!fromPath) {
    throw new Error("Usage: omega memory snapshot review --from <baseline.json> [--to <candidate.json>]");
  }
  const from = await readMemorySnapshotBundle(fromPath);
  const toPath = valueAfter(args, "--to");
  const to = toPath !== undefined ? await readMemorySnapshotBundle(toPath) : await memoryStoreFromArgs(args).exportSnapshot(snapshotExportOptionsFromArgs(args));
  const diff = diffMemorySnapshotBundles(from, to);
  const review = createMemorySnapshotMigrationReview(diff, snapshotMigrationReviewOptionsFromArgs(args));
  const pending = review.gates.filter((gate) => gate.status === "pending").length;
  const failed = review.gates.filter((gate) => gate.status === "failed").length;
  output(io, args, {
    store: storePathFromArgs(args),
    from: fromPath,
    ...(toPath !== undefined ? { to: toPath } : {}),
    diff: memorySnapshotBundleDiffToJson(diff),
    review: memorySnapshotMigrationReviewToJson(review)
  }, [
    `memory migration review: ${review.status} (${review.risk}); ${pending} pending gates, ${failed} failed gates, ${review.findings.length} findings`
  ]);
}

async function memorySnapshotReplay(args: string[], io: MemoryCommandIo): Promise<number> {
  const bundlePath = valueAfter(args, "--bundle") ?? valueAfter(args, "--in");
  const query = valueAfter(args, "--query") ?? valueAfter(args, "--input");
  if (!bundlePath || !query) {
    throw new Error("Usage: omega memory snapshot replay --bundle <bundle.json> --query <text>");
  }
  const bundle = await readMemorySnapshotBundle(bundlePath);
  const memory = new MemorySnapshotBundleStore(bundle);
  const replayBindings = memoryScopeBindingsFromArgs(args);
  const replayRefusal = memoryScopeBindingRefusal({
    command: "memory snapshot replay",
    explicitScopes: flagList(args, "--scope", "--scopes"),
    bindings: replayBindings
  });
  if (replayRefusal !== undefined) {
    return refuseScopeQuery(io, args, "memory snapshot replay", replayRefusal);
  }
  const agent = replayAgentFromArgs(args);
  const ownerId = ownerIdFromArgs(args);
  const orgId = valueAfter(args, "--org-id");
  const workspaceId = valueAfter(args, "--workspace-id");
  const sessionId = valueAfter(args, "--session-id") ?? "snapshot-replay";
  const pack = await assembleContextPack({
    memory,
    agent,
    input: {
      input: query,
      ...(ownerId !== undefined ? { userId: ownerId } : {}),
      ...(orgId !== undefined ? { orgId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      sessionId
    },
    context: {
      runId: "run_snapshot_replay",
      traceId: "trace_snapshot_replay",
      agent,
      sessionId,
      ...(ownerId !== undefined ? { userId: ownerId } : {}),
      ...(orgId !== undefined ? { orgId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {})
    },
    options: {
      ...(kindsFromArgs(args).length ? { kinds: kindsFromArgs(args) } : {}),
      ...(tagsFromArgs(args).length ? { tags: tagsFromArgs(args) } : {})
    }
  });
  const rendered = renderContextPack(pack);
  const replayReachability = !replayRecalledAnyMemory(pack) && pack.omitted === 0
    ? memoryScopeReachability({ records: await memory.list(), bindings: replayBindings })
    : undefined;
  // GATE-CT-006 / QA-0165 — the read side of the binding law, symmetric with `memory search` above:
  // replaying a bundle without naming a tenant reached nothing at all, and reported that as success.
  // The bundle is an exported artifact with no ambient workspace to fall back on, so the honest
  // answer is to refuse and name the tenant the bundle actually carries.
  const replayUnboundRefusal = memoryScopeUnboundQueryRefusal({
    command: "memory snapshot replay",
    explicitScopes: flagList(args, "--scope", "--scopes"),
    bindings: replayBindings,
    reachability: replayReachability
  });
  if (replayUnboundRefusal !== undefined) {
    return refuseScopeQuery(io, args, "memory snapshot replay", replayUnboundRefusal);
  }
  output(io, args, {
    bundle: bundlePath,
    memory: memory.describe(),
    context: summarizeContextPack(pack),
    rendered,
    ...(replayReachability !== undefined
      ? { unreachableScopes: replayReachability.unreachable, hint: replayReachability.message }
      : {})
  }, [
    rendered || "No replay context assembled.",
    ...(replayReachability !== undefined ? [replayReachability.message] : [])
  ]);
  return 0;
}

async function memorySnapshotApply(args: string[], io: MemoryCommandIo): Promise<void> {
  const fromPath = valueAfter(args, "--from") ?? valueAfter(args, "--baseline");
  const toPath = valueAfter(args, "--to") ?? valueAfter(args, "--candidate") ?? valueAfter(args, "--bundle");
  if (!fromPath || !toPath) {
    throw new Error("Usage: omega memory snapshot apply --from <baseline.json> --to <candidate.json>");
  }
  const store = memoryStoreFromArgs(args);
  const from = await readMemorySnapshotBundle(fromPath);
  const to = await readMemorySnapshotBundle(toPath);
  const diff = diffMemorySnapshotBundles(from, to);
  const review = createMemorySnapshotMigrationReview(diff, snapshotMigrationReviewOptionsFromArgs(args));
  const decision = evaluateMemorySnapshotMigrationApply(review);
  if (!decision.ok) {
    throw new Error(decision.message);
  }
  const restored = await store.restoreSnapshot(to, snapshotMigrationApplyRestoreOptionsFromArgs(args, review, decision));
  output(io, args, {
    store: storePathFromArgs(args),
    from: fromPath,
    to: toPath,
    diff: memorySnapshotBundleDiffToJson(diff),
    review: memorySnapshotMigrationReviewToJson(review),
    decision: memorySnapshotMigrationApplyDecisionToJson(decision),
    restored
  }, [`memory migration applied: ${review.id} -> ${restored.id}`]);
}

async function memorySnapshotRestore(args: string[], io: MemoryCommandIo): Promise<void> {
  const bundlePath = valueAfter(args, "--bundle") ?? valueAfter(args, "--in");
  if (!bundlePath) {
    throw new Error("Usage: omega memory snapshot restore --bundle <bundle.json>");
  }
  const store = memoryStoreFromArgs(args);
  const bundle = await readMemorySnapshotBundle(bundlePath);
  const restored = await store.restoreSnapshot(bundle, snapshotRestoreOptionsFromArgs(args));
  output(io, args, { store: storePathFromArgs(args), bundle: bundlePath, restored }, [`snapshot ${bundle.snapshot.id} restored as ${restored.id}`]);
}

// ---------------------------------------------------------------------------
// rest-cycle subcommand
// ---------------------------------------------------------------------------

const MEMORY_REST_CYCLE_PRESSURE_PROTOCOL = "omega-memory-rest-cycle-pressure/v0" as const;
const OMEGA_MEMORY_REST_CYCLE_RUNNER_PROTOCOL = "omega-memory-rest-cycle-runner/v1" as const;

/** Serializable tick receipt (mirrors RestCycleTickReceipt from the runner module). */
interface CliRestCycleTickReceipt {
  readonly protocol: typeof OMEGA_MEMORY_REST_CYCLE_RUNNER_PROTOCOL;
  readonly tickedAt: string;
  readonly due: boolean;
  readonly applied: boolean;
  readonly skipped: boolean;
  readonly skipReason?: string;
  readonly schedulerDecision?: RestCycleSchedulerDecision;
  readonly consolidationReceipt?: ConsolidationApplyReceipt;
  readonly rollbackRef?: unknown;
  /** The reviewer named with `--approved-by`, who attested the plan's operator-review gate. */
  readonly approvedBy?: string;
  /** Fresh pressure and recommendations included only by the foreground watcher. */
  readonly pressure?: MemoryRestCyclePressure;
}

async function memoryRestCycleWatch(args: string[], io: MemoryCommandIo): Promise<number> {
  if (hasFlag(args, "--apply")) {
    io.stdout.write("rest-cycle: --watch cannot be combined with --apply; watch mode is dry-run only.\n");
    return 2;
  }
  const rawInterval = valueAfter(args, "--interval-ms");
  const intervalMs = hasFlag(args, "--interval-ms") ? Number(rawInterval) : 60_000;
  // Node clamps overflowing timeouts to 1 ms, so guard both ends of its supported range.
  if (!Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 2_147_483_647) {
    io.stdout.write("rest-cycle: --interval-ms must be an integer from 1000 to 2147483647 ms.\n");
    return 2;
  }

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    wake?.();
  };
  // An in-flight read is drained on shutdown, but cannot emit a receipt or start another tick.
  const watchIo: MemoryCommandIo = {
    ...io,
    stdout: { write: (chunk) => { if (!stopped) return io.stdout.write(chunk); } }
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const options = memoryRestCyclePressureOptionsFromArgs(args);
    while (!stopped) {
      // Reopen on every tick to observe other writers. exportSnapshot() logs snapshot.create,
      // so use read methods and pure bundle builders to leave even the operation log unchanged.
      const store = memoryStoreFromArgs(args);
      const records = await store.list();
      if (stopped) break;
      const [blocks, links, operations] = await Promise.all([
        store.listBlocks(), store.listLinks(), store.listOperations()
      ]);
      if (stopped) break;
      const snapshot = createMemoryVersionSnapshot({ records, blocks, operations });
      const bundle = createMemorySnapshotBundle({ snapshot, records, blocks, links, operations });
      const pressure = createMemoryRestCyclePressureFromBundle(bundle, {
        ...options, now: new Date().toISOString()
      });
      const code = await memoryRestCycleTick(pressure, args, watchIo);
      if (stopped) break;
      if (code !== 0) return code;
      // Schedule only after the entire tick finishes: slow reads never cause overlapping ticks.
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, intervalMs);
      });
      timer = undefined;
      wake = undefined;
    }
    return 0;
  } catch (error) {
    if (stopped) return 0;
    const message = error instanceof Error ? error.message : String(error);
    io.stdout.write(`rest-cycle: watch error: ${maskEchoedValue(message)}\n`);
    return 1;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

/**
 * `omega memory rest-cycle --pressure <pressure.json> [--store .omega/memory.json] [--apply --approved-by <reviewer>] [--json]`
 *
 * Runs ONE rest-cycle tick through core's `MemoryRestCycleRunner`
 * and prints the tick receipt.
 *
 * DEFAULT DRY-RUN: no `--apply` flag ⇒ no mutation — honors the runner's
 * governance: `applyConsolidation` is called with `apply:false` (dry-run).
 *
 * Exit codes:
 *   0 — tick completed (due or not_due, dry-run or applied)
 *   1 — tick threw an unexpected runtime error
 *   2 — usage error (missing/unreadable/invalid pressure file), or `--apply` with a plan that does
 *       not match the store (see restCyclePlanMismatches); nothing is written
 */
async function memoryRestCycle(args: string[], io: MemoryCommandIo): Promise<number> {
  if (hasFlag(args, "--watch")) return memoryRestCycleWatch(args, io);
  const pressurePath = valueAfter(args, "--pressure") ?? valueAfter(args, "--pressure-file");
  if (!pressurePath) {
    io.stdout.write(
      "Usage: omega memory rest-cycle --pressure <pressure.json> [--store .omega/memory.json] [--apply --approved-by <reviewer>] [--json]\n" +
      "  Generate a pressure file with: omega memory consolidation pressure --out pressure.json\n"
    );
    return 2;
  }

  // --- Load and parse pressure file ----------------------------------------
  let raw: string;
  try {
    raw = await readFile(pressurePath, "utf8");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    io.stdout.write(`rest-cycle: cannot read pressure file '${maskEchoedValue(pressurePath)}': ${maskEchoedValue(msg)}\n`);
    return 2;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    io.stdout.write(`rest-cycle: '${maskEchoedSpan(pressurePath)}' is not valid JSON\n`);
    return 2;
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as Record<string, unknown>)["protocol"] !== MEMORY_REST_CYCLE_PRESSURE_PROTOCOL
  ) {
    io.stdout.write(
      `rest-cycle: '${maskEchoedSpan(pressurePath)}' does not look like a MemoryRestCyclePressure ` +
      `(expected protocol: "${MEMORY_REST_CYCLE_PRESSURE_PROTOCOL}").\n` +
      `Generate one with: omega memory consolidation pressure --out pressure.json\n`
    );
    return 2;
  }

  return memoryRestCycleTick(parsed as MemoryRestCyclePressure, args, io);
}

async function memoryRestCycleTick(pressure: MemoryRestCyclePressure, args: string[], io: MemoryCommandIo): Promise<number> {
  const applyEnabled = hasFlag(args, "--apply");
  const tickedAt = new Date().toISOString();
  const watchPressure = hasFlag(args, "--watch") ? { pressure } : {};

  // The core runner owns the tick: schedule decision, dry-run default, apply through the port. The
  // shell only supplies what is its own: the pressure it was given, the reviewer's attestation and the
  // check that the plan belongs to the --store (a plan names records by id).
  const approvedBy = valueAfter(args, "--approved-by");
  const port = applyEnabled ? io.restCycleApplyPort ?? fileMemoryStoreConsolidationPort(memoryStoreFromArgs(args)) : undefined;
  const runner = new MemoryRestCycleRunner(async () => pressure, () => tickedAt, {
    minIntervalMs: 0,
    applyEnabled,
    ...(port !== undefined ? { store: port } : {}),
    ...(approvedBy !== undefined ? { actorId: approvedBy, metadata: { approvedBy } } : {}),
    ...(approvedBy !== undefined ? { approvePlan: (plan: MemoryConsolidationPlan) => approveRestCyclePlan(plan, approvedBy) } : {}),
    ...(port !== undefined ? { verifyPlan: async (plan: MemoryConsolidationPlan) => restCyclePlanMismatches(plan, await port.listRecords()) } : {})
  });
  let tick: RestCycleTickReceipt;
  try {
    tick = await runner.tick(undefined, false);
  } catch (e) {
    if (e instanceof RestCyclePlanMismatchError) {
      io.stdout.write(
        `rest-cycle: the pressure file's plan does not match the store ${maskEchoedSpan(storePathFromArgs(args))} ` +
        `(${maskCaughtErrorText(e, e.mismatches.join("; "))}); nothing was applied.\n` +
        `Build the pressure file from this store: omega memory consolidation pressure --store ${maskEchoedSpan(storePathFromArgs(args))} --out pressure.json\n`
      );
      return 2;
    }
    const msg = e instanceof Error ? e.message : String(e);
    io.stdout.write(`rest-cycle: tick error: ${maskEchoedValue(msg)}\n`);
    return 1;
  }
  const { metadata: _metadata, ...tickFields } = tick;
  const receipt: CliRestCycleTickReceipt = {
    ...tickFields,
    ...watchPressure,
    ...(approvedBy !== undefined && tick.due ? { approvedBy } : {})
  };
  return outputRestCycleReceipt(receipt, args, io);
}

function outputRestCycleReceipt(
  receipt: CliRestCycleTickReceipt,
  args: string[],
  io: MemoryCommandIo
): number {
  const jsonFlag = hasFlag(args, "--json");

  if (jsonFlag) {
    io.stdout.write(JSON.stringify({
      ...receipt,
      ...(receipt.pressure !== undefined ? { pressure: memoryRestCyclePressureToJson(receipt.pressure) } : {})
    }) + "\n");
    return 0;
  }

  // Human-readable summary
  const lines: string[] = [];
  lines.push(`rest-cycle tick at ${receipt.tickedAt}`);

  if (receipt.skipped) {
    lines.push(`  status:      skipped`);
    lines.push(`  skip reason: ${receipt.skipReason ?? "unknown"}`);
  } else if (!receipt.due) {
    lines.push(`  status:      not due`);
    if (receipt.schedulerDecision) {
      lines.push(`  reason:      ${receipt.schedulerDecision.reason}`);
    }
  } else {
    lines.push(`  status:      due`);
    if (receipt.schedulerDecision) {
      lines.push(`  urgency:     ${receipt.schedulerDecision.urgency ?? "unknown"}`);
      lines.push(`  reason:      ${receipt.schedulerDecision.reason}`);
    }
    if (receipt.applied) {
      lines.push(`  applied:     yes`);
      if (receipt.rollbackRef !== undefined) {
        lines.push(`  rollback:    present`);
      }
    } else {
      const failedChecks = (receipt.consolidationReceipt?.checks ?? [])
        .filter((check) => check.status === "failed")
        .map((check) => check.name);
      lines.push(hasFlag(args, "--apply") && failedChecks.length > 0
        ? `  applied:     no (blocked: ${failedChecks.join(", ")})`
        : `  applied:     no (dry-run)`);
      if (receipt.consolidationReceipt) {
        lines.push(`  dry-run outcome: ${receipt.consolidationReceipt.outcome}`);
        lines.push(`  planned actions: ${receipt.consolidationReceipt.plannedActions.length}`);
      }
    }
  }

  if (receipt.pressure !== undefined) {
    for (const action of receipt.pressure.topActions) lines.push(`  action:      ${action.label}`);
    for (const recommendation of receipt.pressure.recommendedNextActions) lines.push(`  recommendation: ${recommendation}`);
  }
  io.stdout.write(lines.join("\n") + "\n");
  return 0;
}

async function memoryConsolidation(args: string[], io: MemoryCommandIo): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMemoryHelp(io);
    return 0;
  }
  if (command === "cycle" || command === "run-cycle") {
    await memoryConsolidationCycle(commandArgs, io);
    return 0;
  }
  if (command === "pressure" || command === "readiness" || command === "status") {
    await memoryConsolidationPressure(commandArgs, io);
    return 0;
  }
  if (command === "plan") {
    await memoryConsolidationPlan(commandArgs, io);
    return 0;
  }
  if (command === "receipt" || command === "receipts") {
    return memoryConsolidationReceipt(commandArgs, io);
  }
  if (command === "rollback" || command === "rollbacks" || command === "history") {
    return memoryConsolidationRollback(commandArgs, io);
  }
  throw new Error(`Unknown memory consolidation command: ${command}`);
}

async function memoryConsolidationCycle(args: string[], io: MemoryCommandIo): Promise<void> {
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--schedule") ?? "memory-maintenance";
  const receiptStore = memoryConsolidationReceiptStoreFromArgs(args);
  const lastRunAt = valueAfter(args, "--last-run-at") ?? valueAfter(args, "--last-receipt-at");
  const latestReceipt = lastRunAt === undefined ? await receiptStore.latest({ scheduleId }) : undefined;
  const cycleOptions: Mutable<Parameters<typeof runMemoryConsolidationCycle>[0]> = {
    memory: memoryStoreFromArgs(args),
    scheduleId,
    force: hasFlag(args, "--force"),
    createReceipt: !hasFlag(args, "--no-receipt"),
    includeBundle: !hasFlag(args, "--no-bundle"),
    snapshot: snapshotExportOptionsFromArgs(args),
    plan: memoryConsolidationOptionsFromArgs(args),
    receipt: memoryConsolidationReceiptOptionsFromArgs(args)
  };
  const intervalMs = optionalNumber(args, "--interval-ms");
  const resolvedLastRunAt = lastRunAt ?? latestReceipt?.generatedAt;
  const now = valueAfter(args, "--now");
  const actorId = valueAfter(args, "--actor-id") ?? valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--actor-agent-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor-user-id");
  const metadata = metadataFromArgs(args);
  if (intervalMs !== undefined) cycleOptions.intervalMs = intervalMs;
  if (resolvedLastRunAt !== undefined) cycleOptions.lastRunAt = resolvedLastRunAt;
  if (now !== undefined) cycleOptions.now = now;
  if (actorId !== undefined) cycleOptions.actorId = actorId;
  if (reviewerId !== undefined) cycleOptions.reviewerId = reviewerId;
  if (!hasFlag(args, "--dry-run") && !hasFlag(args, "--no-record")) cycleOptions.receiptStore = receiptStore;
  if (metadata !== undefined) cycleOptions.metadata = metadata;
  const result = await runMemoryConsolidationCycle(cycleOptions);
  const resultJson = memoryConsolidationCycleResultToJson(result);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--cycle-out");
  const bundleOut = valueAfter(args, "--bundle-out");
  const planOut = valueAfter(args, "--plan-out");
  const receiptOut = valueAfter(args, "--receipt-out");
  if (out !== undefined) {
    await writeJsonFile(out, resultJson);
  }
  if (bundleOut !== undefined && result.bundle !== undefined) {
    await writeJsonFile(bundleOut, memorySnapshotBundleToJson(result.bundle));
  }
  if (planOut !== undefined && result.plan !== undefined) {
    await writeJsonFile(planOut, memoryConsolidationPlanToJson(result.plan));
  }
  if (receiptOut !== undefined && result.receipt !== undefined) {
    await writeJsonFile(receiptOut, memoryConsolidationReceiptToJson(result.receipt));
  }
  output(io, args, {
    store: storePathFromArgs(args),
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    ...(out !== undefined ? { out } : {}),
    ...(bundleOut !== undefined ? { bundleOut } : {}),
    ...(planOut !== undefined ? { planOut } : {}),
    ...(receiptOut !== undefined ? { receiptOut } : {}),
    recorded: result.receipt !== undefined && !hasFlag(args, "--dry-run") && !hasFlag(args, "--no-record"),
    cycle: resultJson,
    summary: result.summary
  }, [
    result.dueState.due
      ? `memory consolidation cycle: ${result.status}; ${String(result.summary.actions ?? 0)} actions; ${String(result.summary.pendingChecks ?? 0)} pending checks`
      : `memory consolidation cycle: skipped; next ${result.dueState.nextRunAt ?? "unknown"}`
  ]);
}

async function memoryConsolidationPressure(args: string[], io: MemoryCommandIo): Promise<void> {
  const bundlePath = valueAfter(args, "--bundle") ?? valueAfter(args, "--in") ?? valueAfter(args, "--from");
  const bundle = bundlePath !== undefined
    ? await readMemorySnapshotBundle(bundlePath)
    : await memoryStoreFromArgs(args).exportSnapshot(snapshotExportOptionsFromArgs(args));
  const pressure = createMemoryRestCyclePressureFromBundle(bundle, memoryRestCyclePressureOptionsFromArgs(args));
  const pressureJson = memoryRestCyclePressureToJson(pressure); const quarantined = bundlePath === undefined && await damagedSidecarsPresent(memoryStoreFromArgs(args)); // the operator signal: a damaged tombstone file sits beside the store
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--pressure-out") ?? valueAfter(args, "--readiness-out");
  if (out !== undefined) {
    await writeJsonFile(out, pressureJson);
  }
  output(io, args, {
    store: storePathFromArgs(args),
    ...(bundlePath !== undefined ? { bundle: bundlePath } : {}),
    ...(out !== undefined ? { out } : {}),
    pressure: pressureJson,
    summary: pressure.summary, ...(quarantined ? { quarantine: "present" } : {})
  }, [
    `memory consolidation pressure: ${pressure.status}; ${pressure.plan.actions.length} actions, ${String(pressure.summary.pendingGates ?? 0)} pending gates`, ...(quarantined ? ["quarantine: present"] : [])
  ]);
}

async function memoryConsolidationPlan(args: string[], io: MemoryCommandIo): Promise<void> {
  const bundlePath = valueAfter(args, "--bundle") ?? valueAfter(args, "--in") ?? valueAfter(args, "--from");
  const bundle = bundlePath !== undefined
    ? await readMemorySnapshotBundle(bundlePath)
    : await memoryStoreFromArgs(args).exportSnapshot(snapshotExportOptionsFromArgs(args));
  const plan = createMemoryConsolidationPlanFromBundle(bundle, memoryConsolidationOptionsFromArgs(args));
  const planJson = memoryConsolidationPlanToJson(plan);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--plan-out");
  if (out !== undefined) {
    await writeJsonFile(out, planJson);
  }
  output(io, args, {
    store: storePathFromArgs(args),
    ...(bundlePath !== undefined ? { bundle: bundlePath } : {}),
    ...(out !== undefined ? { out } : {}),
    plan: planJson
  }, [
    `memory consolidation plan: ${plan.status}; ${plan.actions.length} actions, ${plan.gates.filter((gate) => gate.status === "pending").length} pending gates`
  ]);
}

async function memoryConsolidationReceipt(args: string[], io: MemoryCommandIo): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMemoryHelp(io);
    return 0;
  }
  if (command === "create") {
    await memoryConsolidationReceiptCreate(commandArgs, io);
    return 0;
  }
  if (command === "rehearse" || command === "rehearsal" || command === "apply-rehearse") {
    await memoryConsolidationReceiptRehearse(commandArgs, io);
    return 0;
  }
  if (command === "apply") {
    await memoryConsolidationReceiptApply(commandArgs, io);
    return 0;
  }
  if (command === "list") {
    await memoryConsolidationReceiptList(commandArgs, io);
    return 0;
  }
  if (command === "get") {
    await memoryConsolidationReceiptGet(commandArgs, io);
    return 0;
  }
  throw new Error(`Unknown memory consolidation receipt command: ${command}`);
}

async function memoryConsolidationRollback(args: string[], io: MemoryCommandIo): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMemoryHelp(io);
    return 0;
  }
  if (command === "rehearse" || command === "rehearsal" || command === "undo-rehearse" || command === "undo-rehearsal") {
    await memoryConsolidationRollbackRehearse(commandArgs, io);
    return 0;
  }
  if (command === "apply" || command === "dry-run" || command === "preview") {
    await memoryConsolidationRollbackApply(command === "dry-run" ? ["--dry-run", ...commandArgs] : commandArgs, io);
    return 0;
  }
  if (command === "list" || command === "history") {
    await memoryConsolidationRollbackList(commandArgs, io);
    return 0;
  }
  if (command === "get" || command === "show") {
    await memoryConsolidationRollbackGet(commandArgs, io);
    return 0;
  }
  throw new Error(`Unknown memory consolidation rollback command: ${command}`);
}

async function memoryConsolidationReceiptCreate(args: string[], io: MemoryCommandIo): Promise<void> {
  const planPath = valueAfter(args, "--plan") ?? valueAfter(args, "--in");
  if (!planPath) {
    throw new Error("Usage: omega memory consolidation receipt create --plan <plan.json>");
  }
  const plan = await readMemoryConsolidationPlan(planPath);
  const receipt = createMemoryConsolidationReceipt(plan, memoryConsolidationReceiptOptionsFromArgs(args));
  const receiptJson = memoryConsolidationReceiptToJson(receipt);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  if (out !== undefined) {
    await writeJsonFile(out, receiptJson);
  }
  let recorded = false;
  if (!hasFlag(args, "--no-record") && !hasFlag(args, "--dry-run")) {
    await memoryConsolidationReceiptStoreFromArgs(args).save(receipt);
    recorded = true;
  }
  output(io, args, {
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    plan: planPath,
    ...(out !== undefined ? { out } : {}),
    recorded,
    receipt: receiptJson,
    summary: receipt.summary
  }, [
    `memory consolidation receipt: ${receipt.status}/${receipt.applyDecision}; ${receipt.checks.filter((check) => check.status === "pending").length} pending checks${recorded ? `; recorded in ${memoryConsolidationReceiptStorePathFromArgs(args)}` : ""}`
  ]);
}

async function memoryConsolidationReceiptRehearse(args: string[], io: MemoryCommandIo): Promise<void> {
  const receipt = await memoryConsolidationReceiptFromArgs(args);
  const rehearsal = rehearseMemoryConsolidationApply(receipt, memoryConsolidationApplyRehearsalOptionsFromArgs(args, receipt));
  const rehearsalJson = memoryConsolidationApplyRehearsalToJson(rehearsal);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--rehearsal-out");
  if (out !== undefined) {
    await writeJsonFile(out, rehearsalJson);
  }
  output(io, args, {
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    ...(out !== undefined ? { out } : {}),
    rehearsal: rehearsalJson,
    summary: summarizeMemoryConsolidationApplyRehearsal(rehearsal)
  }, [
    `memory consolidation apply rehearsal: ${rehearsal.status}/${rehearsal.applyDecision}; ${rehearsal.checks.filter((check) => check.status === "pending").length} pending checks`
  ]);
}

async function memoryConsolidationReceiptApply(args: string[], io: MemoryCommandIo): Promise<void> {
  const receipt = await memoryConsolidationReceiptFromArgs(
    args,
    "Usage: omega memory consolidation receipt apply --receipt <receiptId|receipt.json> --bundle <source-bundle.json>",
    MEMORY_CONSOLIDATION_RECEIPT_APPLY_VALUE_FLAGS
  );
  const bundlePath = valueAfter(args, "--bundle") ?? valueAfter(args, "--source-bundle") ?? valueAfter(args, "--from");
  if (bundlePath === undefined) {
    throw new Error("Usage: omega memory consolidation receipt apply --receipt <receiptId|receipt.json> --bundle <source-bundle.json>");
  }
  const sourceBundle = await readMemorySnapshotBundle(bundlePath);
  const rehearsal = await memoryConsolidationApplyRehearsalFromArgs(args);
  const result = await applyMemoryConsolidationReceipt(memoryConsolidationApplyOptionsFromArgs({
    args,
    memory: memoryStoreFromArgs(args),
    sourceBundle,
    receipt,
    ...(rehearsal !== undefined ? { rehearsal } : {})
  }));
  const resultJson = memoryConsolidationApplyResultToJson(result);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--apply-out");
  if (out !== undefined) {
    await writeJsonFile(out, resultJson);
  }
  output(io, args, {
    store: storePathFromArgs(args),
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    bundle: bundlePath,
    ...(out !== undefined ? { out } : {}),
    result: resultJson,
    summary: summarizeMemoryConsolidationApplyResult(result)
  }, [
    `memory consolidation apply: ${result.status}/${result.mode}; ${result.checks.filter((check) => check.status !== "passed").length} open checks${result.applied ? `; restored ${result.restoredSnapshot?.id ?? result.candidateSnapshotId}` : ""}`
  ]);
}

async function memoryConsolidationReceiptList(args: string[], io: MemoryCommandIo): Promise<void> {
  const receipts = await memoryConsolidationReceiptStoreFromArgs(args).list(memoryConsolidationReceiptFilterFromArgs(args));
  output(io, args, {
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    count: receipts.length,
    receipts: hasFlag(args, "--full")
      ? receipts.map(memoryConsolidationReceiptToJson)
      : receipts.map((receipt) => receipt.summary)
  }, receipts.map((receipt) => `${receipt.generatedAt} ${receipt.id} ${receipt.status}/${receipt.applyDecision} ${receipt.planId}`));
}

async function memoryConsolidationReceiptGet(args: string[], io: MemoryCommandIo): Promise<void> {
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, MEMORY_CONSOLIDATION_RECEIPT_GET_VALUE_FLAGS);
  if (!id) {
    throw new Error("Usage: omega memory consolidation receipt get <receiptId>");
  }
  const receipt = await memoryConsolidationReceiptStoreFromArgs(args).get(id);
  if (receipt === undefined) {
    throw new Error(`Memory consolidation receipt not found: ${id}`);
  }
  output(io, args, {
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    receipt: memoryConsolidationReceiptToJson(receipt),
    summary: receipt.summary
  }, [`memory consolidation receipt ${receipt.id}: ${receipt.status}/${receipt.applyDecision}`]);
}

async function memoryConsolidationRollbackRehearse(args: string[], io: MemoryCommandIo): Promise<void> {
  const receipt = await memoryConsolidationReceiptFromArgs(
    args,
    "Usage: omega memory consolidation rollback rehearse --receipt <receiptId|receipt.json>",
    MEMORY_CONSOLIDATION_ROLLBACK_REHEARSE_VALUE_FLAGS
  );
  const applyResult = await memoryConsolidationApplyResultFromArgs(args);
  const rehearsal = rehearseMemoryConsolidationUndo(receipt, memoryConsolidationUndoRehearsalOptionsFromArgs({
    args,
    ...(applyResult !== undefined ? { applyResult } : {})
  }));
  const rehearsalJson = memoryConsolidationUndoRehearsalToJson(rehearsal);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--undo-out") ?? valueAfter(args, "--rehearsal-out");
  if (out !== undefined) {
    await writeJsonFile(out, rehearsalJson);
  }
  output(io, args, {
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    ...(out !== undefined ? { out } : {}),
    rehearsal: rehearsalJson,
    summary: summarizeMemoryConsolidationUndoRehearsal(rehearsal)
  }, [
    `memory consolidation rollback rehearsal: ${rehearsal.status}; ${rehearsal.checks.filter((check) => check.status !== "passed").length} open checks`
  ]);
}

async function memoryConsolidationRollbackApply(args: string[], io: MemoryCommandIo): Promise<void> {
  const receipt = await memoryConsolidationReceiptFromArgs(
    args,
    "Usage: omega memory consolidation rollback apply --receipt <receiptId|receipt.json> --rollback-bundle <bundle.json>",
    MEMORY_CONSOLIDATION_ROLLBACK_APPLY_VALUE_FLAGS
  );
  const rollbackBundlePath = valueAfter(args, "--rollback-bundle") ?? valueAfter(args, "--bundle") ?? valueAfter(args, "--from");
  if (rollbackBundlePath === undefined) {
    throw new Error("Usage: omega memory consolidation rollback apply --receipt <receiptId|receipt.json> --rollback-bundle <bundle.json>");
  }
  const rollbackBundle = await readMemorySnapshotBundle(rollbackBundlePath);
  const undoRehearsal = await memoryConsolidationUndoRehearsalFromArgs(args);
  const applyResult = await memoryConsolidationApplyResultFromArgs(args);
  const expectedCurrentBundle = await memoryConsolidationExpectedCurrentBundleFromArgs(args);
  const result = await applyMemoryConsolidationRollback(memoryConsolidationRollbackApplyOptionsFromArgs({
    args,
    memory: memoryStoreFromArgs(args),
    rollbackBundle,
    receipt,
    ...(undoRehearsal !== undefined ? { undoRehearsal } : {}),
    ...(applyResult !== undefined ? { applyResult } : {}),
    ...(expectedCurrentBundle !== undefined ? { expectedCurrentBundle } : {})
  }));
  const resultJson = memoryConsolidationRollbackApplyResultToJson(result);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--rollback-out") ?? valueAfter(args, "--apply-out");
  if (out !== undefined) {
    await writeJsonFile(out, resultJson);
  }
  const proofReceipt = createMemoryConsolidationRollbackApplyProofReceipt(result);
  const proofOut = valueAfter(args, "--proof-out") ?? valueAfter(args, "--proof-receipt-out");
  if (proofOut !== undefined) {
    await writeJsonFile(proofOut, proofReceipt);
  }
  const proofRecord = await saveMemoryConsolidationRollbackApplyProofReceipt(args, result, proofReceipt);
  let recorded = false;
  if (!hasFlag(args, "--no-record")) {
    await memoryConsolidationRollbackApplyStoreFromArgs(args).save(result);
    recorded = true;
  }
  output(io, args, {
    store: storePathFromArgs(args),
    receiptStore: memoryConsolidationReceiptStorePathFromArgs(args),
    rollbackStore: memoryConsolidationRollbackApplyStorePathFromArgs(args),
    rollbackBundle: rollbackBundlePath,
    ...(out !== undefined ? { out } : {}),
    ...(proofOut !== undefined ? { proofOut } : {}),
    recorded,
    proofReceipt,
    ...(proofRecord !== undefined ? { proofRecord } : {}),
    result: resultJson,
    summary: summarizeMemoryConsolidationRollbackApplyResult(result)
  }, [
    `memory consolidation rollback apply: ${result.status}/${result.mode}; ${result.checks.filter((check) => check.status !== "passed").length} open checks${result.applied ? `; restored ${result.restoredSnapshot?.id ?? result.rollbackSnapshotId}` : ""}${recorded ? `; recorded in ${memoryConsolidationRollbackApplyStorePathFromArgs(args)}` : ""}${proofRecord !== undefined ? `; proof ${proofRecord.id}` : ""}`
  ]);
}

async function memoryConsolidationRollbackList(args: string[], io: MemoryCommandIo): Promise<void> {
  const rollbacks = await memoryConsolidationRollbackApplyStoreFromArgs(args).list(memoryConsolidationRollbackApplyFilterFromArgs(args));
  output(io, args, {
    rollbackStore: memoryConsolidationRollbackApplyStorePathFromArgs(args),
    count: rollbacks.length,
    rollbacks: hasFlag(args, "--full")
      ? rollbacks.map(memoryConsolidationRollbackApplyResultToJson)
      : rollbacks.map(summarizeMemoryConsolidationRollbackApplyResult)
  }, rollbacks.map((result) => `${result.generatedAt} ${result.id} ${result.status}/${result.mode} receipt ${result.receiptId}`));
}

async function saveMemoryConsolidationRollbackApplyProofReceipt(
  args: string[],
  result: MemoryConsolidationRollbackApplyResult,
  proofReceipt: OmegaEvidenceProofReceipt
): Promise<OmegaProofReceiptRecord | undefined> {
  const storePath = memoryConsolidationRollbackProofStorePathFromArgs(args);
  if (storePath === undefined) {
    return undefined;
  }
  const source = valueAfter(args, "--proof-source") ?? "omega-cli";
  const extraTags = uniqueStrings([
    ...valuesAfter(args, "--proof-tag"),
    ...valuesAfter(args, "--tag")
  ]);
  return new FileOmegaProofReceiptStore(storePath).save({
    receipt: proofReceipt,
    source,
    tags: uniqueStrings([
      "memory-consolidation",
      "memory-rollback",
      "memory_consolidation_rollback_apply",
      result.status,
      result.mode,
      ...(result.releaseId !== undefined ? [result.releaseId] : []),
      ...extraTags
    ]),
    metadata: {
      command: "omega memory consolidation rollback apply",
      resultProtocol: result.protocol,
      rollbackApplyId: result.id,
      receiptId: result.receiptId,
      status: result.status,
      mode: result.mode,
      applied: result.applied,
      ...(result.releaseId !== undefined ? { releaseId: result.releaseId } : {})
    }
  });
}

async function memoryConsolidationRollbackGet(args: string[], io: MemoryCommandIo): Promise<void> {
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, MEMORY_CONSOLIDATION_ROLLBACK_GET_VALUE_FLAGS);
  if (!id) {
    throw new Error("Usage: omega memory consolidation rollback get <rollbackApplyId>");
  }
  const result = await memoryConsolidationRollbackApplyStoreFromArgs(args).get(id);
  if (result === undefined) {
    throw new Error(`Memory consolidation rollback application not found: ${id}`);
  }
  output(io, args, {
    rollbackStore: memoryConsolidationRollbackApplyStorePathFromArgs(args),
    rollback: memoryConsolidationRollbackApplyResultToJson(result),
    summary: summarizeMemoryConsolidationRollbackApplyResult(result)
  }, [`memory consolidation rollback ${result.id}: ${result.status}/${result.mode}`]);
}

/**
 * Importance is the caller's judgment of how much a fact matters and it drives ranking, so a default here
 * would quietly distort recall for anyone who did not know the flag existed. Refuse instead.
 */
function requiredImportanceFromArgs(args: string[]): number {
  const raw = valueAfter(args, "--importance");
  if (raw === undefined) {
    throw new Error(
      "memory put requires --importance <0..1>. It is the caller's judgment of how much this fact matters " +
        `and it drives ranking; Omega will not invent one for you.\nExample: ${renderExample(MEMORY_PUT_USAGE)}`
    );
  }
  const value = Number(raw);
  // The range is part of the contract the message always stated: a record stored at 5 outranks records
  // that match the query better, so an out-of-range value is refused rather than stored as given.
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`--importance must be a finite number between 0 and 1 (got ${raw}).`);
  }
  return value;
}

function memoryStoreFromArgs(args: string[]): FileMemoryStore {
  return new FileMemoryStore(storePathFromArgs(args));
}

function storePathFromArgs(args: string[]): string {
  return valueAfter(args, "--store") ?? DEFAULT_MEMORY_STORE;
}

function memoryConsolidationReceiptStoreFromArgs(args: string[]): FileMemoryConsolidationReceiptStore {
  return new FileMemoryConsolidationReceiptStore(memoryConsolidationReceiptStorePathFromArgs(args));
}

function memoryConsolidationReceiptStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--receipt-store") ?? valueAfter(args, "--consolidation-receipt-store") ?? DEFAULT_MEMORY_CONSOLIDATION_RECEIPT_STORE;
}

function memoryConsolidationRollbackApplyStoreFromArgs(args: string[]): FileMemoryConsolidationRollbackApplyStore {
  return new FileMemoryConsolidationRollbackApplyStore(memoryConsolidationRollbackApplyStorePathFromArgs(args));
}

function memoryConsolidationRollbackApplyStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--rollback-store") ??
    valueAfter(args, "--rollback-apply-store") ??
    valueAfter(args, "--consolidation-rollback-store") ??
    DEFAULT_MEMORY_CONSOLIDATION_ROLLBACK_APPLY_STORE;
}

function memoryConsolidationRollbackProofStorePathFromArgs(args: string[]): string | undefined {
  return valueAfter(args, "--proof-store") ??
    valueAfter(args, "--proof-receipt-store") ??
    (hasFlag(args, "--save-proof") || hasFlag(args, "--save-proof-receipt") ? ".omega/proof-receipts.json" : undefined);
}

function scopeFromArgs(args: string[], fallback: MemoryScope): MemoryScope {
  const scope = valueAfter(args, "--scope");
  return scope === undefined ? fallback : parseMemoryScope(scope);
}

function scopeOptionalFromArgs(args: string[]): MemoryScope | undefined {
  const scope = valueAfter(args, "--scope");
  return scope === undefined ? undefined : parseMemoryScope(scope);
}

function scopesFromArgs(args: string[]): MemoryScope[] {
  const values = flagList(args, "--scope", "--scopes");
  return values.length ? values.map(parseMemoryScope) : [...MEMORY_SCOPES];
}

function kindFromArgs(args: string[]): MemoryKind | undefined {
  const kind = valueAfter(args, "--kind");
  return kind === undefined ? undefined : parseMemoryKind(kind);
}

function kindsFromArgs(args: string[]): MemoryKind[] {
  return flagList(args, "--kind", "--kinds").map(parseMemoryKind);
}

function linkKindFromArgs(args: string[]): MemoryLinkKind {
  const kind = valueAfter(args, "--kind") ?? "about";
  if (MEMORY_LINK_KINDS.includes(kind as MemoryLinkKind)) {
    return kind as MemoryLinkKind;
  }
  throw new Error(`Unsupported memory link kind: ${kind}`);
}

function operationKindFromArgs(args: string[]): MemoryOperationKind | undefined {
  const kind = valueAfter(args, "--kind");
  if (kind === undefined) {
    return undefined;
  }
  if (MEMORY_OPERATION_KINDS.includes(kind as MemoryOperationKind)) {
    return kind as MemoryOperationKind;
  }
  throw new Error(`Unsupported memory operation kind: ${kind}`);
}

function conflictResolutionActionFromArgs(args: string[]): MemoryConflictResolutionAction {
  const raw = valueAfter(args, "--action") ?? valueAfter(args, "--resolution");
  if (raw === undefined) {
    throw new Error("Expected --action accept-source|accept-target|dismiss|superseded.");
  }
  const normalized = raw.replace(/-/g, "_");
  if (normalized === "source") {
    return "accept_source";
  }
  if (normalized === "target") {
    return "accept_target";
  }
  if (
    normalized === "accept_source" ||
    normalized === "accept_target" ||
    normalized === "dismiss" ||
    normalized === "superseded"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported memory conflict resolution action: ${raw}`);
}

function conflictPolicyOptionsFromArgs(args: string[]): MemoryConflictPolicyReviewOptions {
  const options: Mutable<MemoryConflictPolicyReviewOptions> = {};
  const maxOpenContradictions = optionalInt(args, "--max-open-contradictions");
  const maxClusterSize = optionalInt(args, "--max-cluster-size");
  const reviewedClusterIds = flagList(args, "--reviewed-cluster", "--reviewed-clusters");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor-user-id");
  const reason = valueAfter(args, "--reason");
  options.mode = hasFlag(args, "--strict") ? "strict" : "review";
  if (maxOpenContradictions !== undefined) {
    if (maxOpenContradictions < 0) {
      throw new Error("--max-open-contradictions must be non-negative.");
    }
    options.maxOpenContradictions = maxOpenContradictions;
  }
  if (maxClusterSize !== undefined) {
    if (maxClusterSize < 1) {
      throw new Error("--max-cluster-size must be positive.");
    }
    options.maxClusterSize = maxClusterSize;
  }
  if (hasFlag(args, "--allow-missing-endpoints")) options.allowMissingEndpoints = true;
  if (reviewedClusterIds.length > 0) options.reviewedClusterIds = reviewedClusterIds;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (reason !== undefined) options.reason = reason;
  return options;
}

function projectionOptionsFromArgs(args: string[]): MemoryProjectionOptions {
  const options: Mutable<MemoryProjectionOptions> = { includeOperations: !hasFlag(args, "--no-operations") };
  const scope = scopeOptionalFromArgs(args);
  const agentId = valueAfter(args, "--agent-id");
  const ownerId = ownerIdFromArgs(args);
  const workspaceId = valueAfter(args, "--workspace-id");
  const namespace = valueAfter(args, "--namespace");
  if (scope !== undefined) options.scope = scope;
  if (agentId !== undefined) options.agentId = agentId;
  if (ownerId !== undefined) options.ownerId = ownerId;
  if (workspaceId !== undefined) options.workspaceId = workspaceId;
  if (namespace !== undefined) options.namespace = namespace;
  return options;
}

function snapshotOptionsFromArgs(args: string[]): MemorySnapshotExportOptions {
  const options: Mutable<MemorySnapshotExportOptions> = { ...projectionOptionsFromArgs(args) };
  const label = valueAfter(args, "--label");
  const metadata = metadataFromArgs(args);
  if (label !== undefined) options.label = label;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function snapshotExportOptionsFromArgs(args: string[]): MemorySnapshotExportOptions {
  return {
    ...snapshotOptionsFromArgs(args),
    includeOperations: !hasFlag(args, "--no-operations")
  };
}

function snapshotRestoreOptionsFromArgs(args: string[]): MemorySnapshotRestoreOptions {
  const options: Mutable<MemorySnapshotRestoreOptions> = { replaceOperations: hasFlag(args, "--replace-operations"), ...(hasFlag(args, "--allow-org-rehome") ? { allowOrgRehome: true } : {}) };
  if (hasFlag(args, "--allow-fingerprint-mismatch")) options.allowFingerprintMismatch = true;
  const actor = actorFromArgs(args);
  const metadata = metadataFromArgs(args);
  if (actor !== undefined) options.actor = actor;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function snapshotMigrationReviewOptionsFromArgs(args: string[]): MemorySnapshotMigrationReviewOptions {
  const options: Mutable<MemorySnapshotMigrationReviewOptions> = {};
  const reviewedGates = flagList(args, "--reviewed-gate", "--reviewed-gates");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor-user-id");
  const reason = valueAfter(args, "--reason");
  const metadata = metadataFromArgs(args, "--review-metadata");
  if (reviewedGates.length > 0) options.reviewedGates = reviewedGates;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (reason !== undefined) options.reason = reason;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function snapshotMigrationApplyRestoreOptionsFromArgs(
  args: string[],
  review: ReturnType<typeof createMemorySnapshotMigrationReview>,
  decision: ReturnType<typeof evaluateMemorySnapshotMigrationApply>
): MemorySnapshotRestoreOptions {
  const options = snapshotRestoreOptionsFromArgs(args);
  const metadata: JsonObject = {
    ...(options.metadata ?? {}),
    reason: valueAfter(args, "--reason") ?? "approved memory migration apply",
    migrationReviewId: review.id,
    migrationReviewStatus: review.status,
    migrationReviewRisk: review.risk,
    migrationApplyDecision: decision.status
  };
  // A migration candidate is an edited bundle by design, and the review above is its check: the
  // fingerprint it carries describes the baseline it was copied from, not the reviewed change.
  return { ...options, allowFingerprintMismatch: true, metadata };
}

function memoryConsolidationOptionsFromArgs(args: string[]): MemoryConsolidationOptions {
  const options: Mutable<MemoryConsolidationOptions> = {};
  const now = valueAfter(args, "--now");
  const maxWorkingMemoryAgeMs = optionalNumber(args, "--max-working-memory-age-ms") ?? optionalNumber(args, "--max-working-age-ms");
  const maxEpisodicAgeMs = optionalNumber(args, "--max-episodic-age-ms") ?? optionalNumber(args, "--max-episode-age-ms");
  const lowImportanceThreshold = optionalNumber(args, "--low-importance-threshold");
  const replayImportanceThreshold = optionalNumber(args, "--replay-importance-threshold");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor-user-id");
  const reason = valueAfter(args, "--reason");
  const metadata = metadataFromArgs(args);
  if (now !== undefined) options.now = now;
  if (maxWorkingMemoryAgeMs !== undefined) options.maxWorkingMemoryAgeMs = maxWorkingMemoryAgeMs;
  if (maxEpisodicAgeMs !== undefined) options.maxEpisodicAgeMs = maxEpisodicAgeMs;
  if (lowImportanceThreshold !== undefined) options.lowImportanceThreshold = lowImportanceThreshold;
  if (replayImportanceThreshold !== undefined) options.replayImportanceThreshold = replayImportanceThreshold;
  if (hasFlag(args, "--no-prune-duplicates")) options.pruneDuplicateContent = false;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (reason !== undefined) options.reason = reason;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function memoryRestCyclePressureOptionsFromArgs(args: string[]): MemoryRestCyclePressureOptions {
  const options: Mutable<MemoryRestCyclePressureOptions> = {
    ...memoryConsolidationOptionsFromArgs(args)
  };
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--schedule");
  const intervalMs = optionalNumber(args, "--interval-ms");
  const lastRunAt = valueAfter(args, "--last-run-at") ?? valueAfter(args, "--last-receipt-at");
  if (scheduleId !== undefined) options.scheduleId = scheduleId;
  if (intervalMs !== undefined) options.intervalMs = intervalMs;
  if (lastRunAt !== undefined) options.lastRunAt = lastRunAt;
  if (hasFlag(args, "--force")) options.force = true;
  return options;
}

function memoryConsolidationReceiptOptionsFromArgs(args: string[]): MemoryConsolidationReceiptOptions {
  const options: Mutable<MemoryConsolidationReceiptOptions> = {};
  const now = valueAfter(args, "--now");
  const cycleId = valueAfter(args, "--cycle-id");
  const actorId = valueAfter(args, "--actor-id") ?? valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--actor-agent-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const reviewStatus = valueAfter(args, "--review-status");
  const reviewEvidenceRefs = flagList(args, "--review-ref", "--review-refs");
  const evalEvidenceRefs = flagList(args, "--eval-ref", "--eval-refs");
  const retrievalImpact = metadataFromArgs(args, "--retrieval-impact");
  const conflictImpact = metadataFromArgs(args, "--conflict-impact");
  const retentionImpact = metadataFromArgs(args, "--retention-impact");
  const metadata = metadataFromArgs(args);
  if (now !== undefined) options.now = now;
  if (cycleId !== undefined) options.cycleId = cycleId;
  if (actorId !== undefined) options.actorId = actorId;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (reviewStatus !== undefined) options.reviewStatus = parseMemoryConsolidationReviewStatus(reviewStatus);
  if (reviewEvidenceRefs.length > 0) options.reviewEvidenceRefs = reviewEvidenceRefs;
  if (evalEvidenceRefs.length > 0) options.evalEvidenceRefs = evalEvidenceRefs;
  if (hasFlag(args, "--require-eval-evidence")) options.requireEvalEvidence = true;
  if (retrievalImpact !== undefined) options.retrievalImpact = retrievalImpact;
  if (conflictImpact !== undefined) options.conflictImpact = conflictImpact;
  if (retentionImpact !== undefined) options.retentionImpact = retentionImpact;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function memoryConsolidationApplyRehearsalOptionsFromArgs(
  args: string[],
  receipt: MemoryConsolidationReceipt
): MemoryConsolidationApplyRehearsalOptions {
  const options: Mutable<MemoryConsolidationApplyRehearsalOptions> = {};
  const now = valueAfter(args, "--now") ?? valueAfter(args, "--rehearsed-at");
  const actorId = valueAfter(args, "--actor-id") ?? valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--actor-agent-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const evalEvidenceRefs = flagList(args, "--eval-ref", "--eval-refs");
  const rehearsalEvidenceRefs = flagList(args, "--rehearsal-ref", "--rehearsal-refs")
    .concat(flagList(args, "--rehearsal-evidence", "--rehearsal-evidence-refs"));
  const rehearsedActionValues = flagList(args, "--rehearsed-action", "--rehearsed-actions");
  const rehearsedActionIds = rehearsedActionValues.includes("all")
    ? receipt.actions.map((action) => action.id)
    : rehearsedActionValues;
  const metadata = metadataFromArgs(args);
  if (now !== undefined) options.now = now;
  if (actorId !== undefined) options.actorId = actorId;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (evalEvidenceRefs.length > 0) options.evalEvidenceRefs = evalEvidenceRefs;
  if (rehearsalEvidenceRefs.length > 0) options.rehearsalEvidenceRefs = uniqueStrings(rehearsalEvidenceRefs);
  if (rehearsedActionIds.length > 0) options.rehearsedActionIds = uniqueStrings(rehearsedActionIds);
  if (hasFlag(args, "--allow-missing-eval")) options.requireEvalEvidence = false;
  if (hasFlag(args, "--require-eval-evidence")) options.requireEvalEvidence = true;
  if (hasFlag(args, "--allow-missing-rehearsal")) options.requireRehearsalEvidence = false;
  if (hasFlag(args, "--require-rehearsal-evidence")) options.requireRehearsalEvidence = true;
  if (hasFlag(args, "--no-action-rehearsal")) options.requireActionRehearsal = false;
  if (hasFlag(args, "--require-action-rehearsal")) options.requireActionRehearsal = true;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function memoryConsolidationApplyOptionsFromArgs(input: {
  readonly args: string[];
  readonly memory: MemoryConsolidationApplyOptions["memory"];
  readonly sourceBundle: MemorySnapshotBundle;
  readonly receipt: MemoryConsolidationReceipt;
  readonly rehearsal?: MemoryConsolidationApplyRehearsal;
}): MemoryConsolidationApplyOptions {
  const { args } = input;
  const options: Mutable<MemoryConsolidationApplyOptions> = {
    memory: input.memory,
    sourceBundle: input.sourceBundle,
    receipt: input.receipt
  };
  const mode = valueAfter(args, "--mode") ??
    (hasFlag(args, "--commit") || hasFlag(args, "--apply") ? "apply" : undefined) ??
    (hasFlag(args, "--dry-run") ? "dry_run" : undefined);
  const now = valueAfter(args, "--now") ?? valueAfter(args, "--applied-at");
  const actorId = valueAfter(args, "--actor-id") ?? valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--actor-agent-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const metadata = metadataFromArgs(args);
  if (input.rehearsal !== undefined) options.rehearsal = input.rehearsal;
  if (mode !== undefined) options.mode = parseMemoryConsolidationApplyMode(mode);
  if (now !== undefined) options.now = now;
  if (actorId !== undefined) options.actorId = actorId;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (hasFlag(args, "--no-rehearsal") || hasFlag(args, "--allow-missing-rehearsal")) options.requireRehearsal = false;
  if (hasFlag(args, "--require-rehearsal")) options.requireRehearsal = true;
  if (hasFlag(args, "--allow-source-snapshot-drift")) options.allowSourceSnapshotDrift = true;
  if (hasFlag(args, "--include-candidate-bundle")) options.includeCandidateBundle = true;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function memoryConsolidationUndoRehearsalOptionsFromArgs(input: {
  readonly args: string[];
  readonly applyResult?: MemoryConsolidationApplyResult;
}): MemoryConsolidationUndoRehearsalOptions {
  const { args } = input;
  const options: Mutable<MemoryConsolidationUndoRehearsalOptions> = {};
  const now = valueAfter(args, "--now") ?? valueAfter(args, "--rehearsed-at");
  const actorId = valueAfter(args, "--actor-id") ?? valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--actor-agent-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const releaseId = valueAfter(args, "--release-id");
  const releaseEvidenceRefs = flagList(args, "--release-ref", "--release-refs")
    .concat(flagList(args, "--release-evidence", "--release-evidence-refs"));
  const rehearsalEvidenceRefs = flagList(args, "--rehearsal-ref", "--rehearsal-refs")
    .concat(flagList(args, "--rollback-ref", "--rollback-refs"))
    .concat(flagList(args, "--rollback-evidence", "--rollback-evidence-refs"));
  const metadata = metadataFromArgs(args);
  if (now !== undefined) options.now = now;
  if (actorId !== undefined) options.actorId = actorId;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (releaseId !== undefined) options.releaseId = releaseId;
  if (input.applyResult !== undefined) options.applyResult = input.applyResult;
  if (releaseEvidenceRefs.length > 0) options.releaseEvidenceRefs = uniqueStrings(releaseEvidenceRefs);
  if (rehearsalEvidenceRefs.length > 0) options.rehearsalEvidenceRefs = uniqueStrings(rehearsalEvidenceRefs);
  if (hasFlag(args, "--require-applied-result")) options.requireAppliedResult = true;
  if (hasFlag(args, "--allow-missing-applied-result") || hasFlag(args, "--no-applied-result")) options.requireAppliedResult = false;
  if (hasFlag(args, "--require-release-evidence")) options.requireReleaseEvidence = true;
  if (hasFlag(args, "--allow-missing-release-evidence") || hasFlag(args, "--no-release-evidence")) options.requireReleaseEvidence = false;
  if (hasFlag(args, "--require-rehearsal-evidence")) options.requireRehearsalEvidence = true;
  if (hasFlag(args, "--allow-missing-rehearsal") || hasFlag(args, "--allow-missing-rehearsal-evidence") || hasFlag(args, "--no-rehearsal-evidence")) options.requireRehearsalEvidence = false;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function memoryConsolidationRollbackApplyOptionsFromArgs(input: {
  readonly args: string[];
  readonly memory: MemoryConsolidationRollbackApplyOptions["memory"];
  readonly rollbackBundle: MemorySnapshotBundle;
  readonly receipt: MemoryConsolidationReceipt;
  readonly undoRehearsal?: MemoryConsolidationUndoRehearsal;
  readonly applyResult?: MemoryConsolidationApplyResult;
  readonly expectedCurrentBundle?: MemorySnapshotBundle;
}): MemoryConsolidationRollbackApplyOptions {
  const { args } = input;
  const options: Mutable<MemoryConsolidationRollbackApplyOptions> = {
    memory: input.memory,
    rollbackBundle: input.rollbackBundle,
    receipt: input.receipt
  };
  const mode = valueAfter(args, "--mode") ??
    (hasFlag(args, "--commit") || hasFlag(args, "--apply") ? "apply" : undefined) ??
    (hasFlag(args, "--dry-run") || hasFlag(args, "--preview") ? "dry_run" : undefined);
  const now = valueAfter(args, "--now") ?? valueAfter(args, "--applied-at");
  const actorId = valueAfter(args, "--actor-id") ?? valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--actor-agent-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const approvedBy = valueAfter(args, "--approved-by") ?? valueAfter(args, "--approver") ?? valueAfter(args, "--approver-id");
  const releaseId = valueAfter(args, "--release-id");
  const approvalEvidenceRefs = flagList(args, "--approval-ref", "--approval-refs")
    .concat(flagList(args, "--approval-evidence", "--approval-evidence-refs"));
  const releaseEvidenceRefs = flagList(args, "--release-ref", "--release-refs")
    .concat(flagList(args, "--release-evidence", "--release-evidence-refs"));
  const rollbackEvidenceRefs = flagList(args, "--rollback-ref", "--rollback-refs")
    .concat(flagList(args, "--rollback-evidence", "--rollback-evidence-refs"));
  const metadata = metadataFromArgs(args);
  if (input.undoRehearsal !== undefined) options.undoRehearsal = input.undoRehearsal;
  if (input.applyResult !== undefined) options.applyResult = input.applyResult;
  if (input.expectedCurrentBundle !== undefined) options.expectedCurrentBundle = input.expectedCurrentBundle;
  if (mode !== undefined) options.mode = parseMemoryConsolidationRollbackApplyMode(mode);
  if (now !== undefined) options.now = now;
  if (actorId !== undefined) options.actorId = actorId;
  if (reviewerId !== undefined) options.reviewerId = reviewerId;
  if (approvedBy !== undefined) options.approvedBy = approvedBy;
  if (releaseId !== undefined) options.releaseId = releaseId;
  if (approvalEvidenceRefs.length > 0) options.approvalEvidenceRefs = uniqueStrings(approvalEvidenceRefs);
  if (releaseEvidenceRefs.length > 0) options.releaseEvidenceRefs = uniqueStrings(releaseEvidenceRefs);
  if (rollbackEvidenceRefs.length > 0) options.rollbackEvidenceRefs = uniqueStrings(rollbackEvidenceRefs);
  if (hasFlag(args, "--allow-missing-undo-rehearsal") || hasFlag(args, "--no-undo-rehearsal")) options.requireUndoRehearsal = false;
  if (hasFlag(args, "--require-undo-rehearsal")) options.requireUndoRehearsal = true;
  if (hasFlag(args, "--allow-missing-applied-result") || hasFlag(args, "--no-applied-result")) options.requireAppliedResult = false;
  if (hasFlag(args, "--require-applied-result")) options.requireAppliedResult = true;
  if (hasFlag(args, "--allow-missing-approval") || hasFlag(args, "--allow-missing-approval-evidence") || hasFlag(args, "--no-approval-evidence")) options.requireApprovalEvidence = false;
  if (hasFlag(args, "--require-approval") || hasFlag(args, "--require-approval-evidence")) options.requireApprovalEvidence = true;
  if (hasFlag(args, "--allow-current-state-drift")) options.allowCurrentStateDrift = true;
  if (hasFlag(args, "--include-bundles")) options.includeBundles = true;
  if (metadata !== undefined) options.metadata = metadata;
  return options;
}

function memoryConsolidationReceiptFilterFromArgs(args: string[]): MemoryConsolidationReceiptFilter {
  const filter: Mutable<MemoryConsolidationReceiptFilter> = {};
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--schedule");
  const cycleId = valueAfter(args, "--cycle-id");
  const planId = valueAfter(args, "--plan-id");
  const sourceBundleId = valueAfter(args, "--source-bundle-id") ?? valueAfter(args, "--bundle-id");
  const sourceSnapshotId = valueAfter(args, "--source-snapshot-id") ?? valueAfter(args, "--snapshot-id");
  const status = valueAfter(args, "--status");
  const reviewStatus = valueAfter(args, "--review-status");
  const applyDecision = valueAfter(args, "--apply-decision");
  const actorId = valueAfter(args, "--actor-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const limit = optionalInt(args, "--limit");
  if (scheduleId !== undefined) filter.scheduleId = scheduleId;
  if (cycleId !== undefined) filter.cycleId = cycleId;
  if (planId !== undefined) filter.planId = planId;
  if (sourceBundleId !== undefined) filter.sourceBundleId = sourceBundleId;
  if (sourceSnapshotId !== undefined) filter.sourceSnapshotId = sourceSnapshotId;
  if (status !== undefined) {
    if (status !== "held" && status !== "ready" && status !== "blocked") {
      throw new Error(`Unsupported memory consolidation receipt status: ${status}`);
    }
    filter.status = status;
  }
  if (reviewStatus !== undefined) filter.reviewStatus = parseMemoryConsolidationReviewStatus(reviewStatus);
  if (applyDecision !== undefined) {
    if (applyDecision !== "hold" && applyDecision !== "apply" && applyDecision !== "blocked") {
      throw new Error(`Unsupported memory consolidation apply decision: ${applyDecision}`);
    }
    filter.applyDecision = applyDecision;
  }
  if (actorId !== undefined) filter.actorId = actorId;
  if (reviewerId !== undefined) filter.reviewerId = reviewerId;
  if (limit !== undefined) filter.limit = limit;
  return filter;
}

function memoryConsolidationRollbackApplyFilterFromArgs(args: string[]): MemoryConsolidationRollbackApplyFilter {
  const filter: Mutable<MemoryConsolidationRollbackApplyFilter> = {};
  const receiptId = valueAfter(args, "--receipt-id") ?? valueAfter(args, "--receipt");
  const undoRehearsalId = valueAfter(args, "--undo-rehearsal-id") ?? valueAfter(args, "--rehearsal-id");
  const applyResultId = valueAfter(args, "--apply-result-id");
  const releaseId = valueAfter(args, "--release-id");
  const mode = valueAfter(args, "--mode");
  const status = valueAfter(args, "--status");
  const actorId = valueAfter(args, "--actor-id");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
  const approvedBy = valueAfter(args, "--approved-by") ?? valueAfter(args, "--approver") ?? valueAfter(args, "--approver-id");
  const limit = optionalInt(args, "--limit");
  if (receiptId !== undefined) filter.receiptId = receiptId;
  if (undoRehearsalId !== undefined) filter.undoRehearsalId = undoRehearsalId;
  if (applyResultId !== undefined) filter.applyResultId = applyResultId;
  if (releaseId !== undefined) filter.releaseId = releaseId;
  if (mode !== undefined) filter.mode = parseMemoryConsolidationRollbackApplyMode(mode);
  if (status !== undefined) {
    if (status !== "ready" && status !== "applied" && status !== "blocked") {
      throw new Error(`Unsupported memory consolidation rollback status: ${status}`);
    }
    filter.status = status;
  }
  if (actorId !== undefined) filter.actorId = actorId;
  if (reviewerId !== undefined) filter.reviewerId = reviewerId;
  if (approvedBy !== undefined) filter.approvedBy = approvedBy;
  if (limit !== undefined) filter.limit = limit;
  return filter;
}

function replayAgentFromArgs(args: string[]): AgentSpec {
  const agentId = valueAfter(args, "--agent-id") ?? "snapshot-replay-agent";
  const namespace = valueAfter(args, "--namespace");
  const kinds = kindsFromArgs(args);
  const topK = optionalInt(args, "--top-k");
  const contextBudget = optionalInt(args, "--context-budget");
  const sharedBlockIds = flagList(args, "--shared-block-id", "--shared-block-ids");
  return {
    id: agentId,
    name: "Snapshot Replay Agent",
    instructions: "Replay historical context from a read-only memory snapshot bundle.",
    model: "echo",
    memory: {
      enabled: true,
      scopes: scopesFromArgs(args),
      ...(kinds.length ? { kinds } : {}),
      ...(namespace !== undefined ? { namespace } : {}),
      ...(sharedBlockIds.length ? { sharedBlockIds } : {}),
      ...(topK !== undefined ? { topK } : {}),
      ...(contextBudget !== undefined ? { contextBudget } : {})
    }
  };
}

function actorFromArgs(args: string[]): MemoryOperationActor | undefined {
  const agentId = valueAfter(args, "--actor-agent-id");
  const userId = valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--reviewer");
  const metadata = metadataFromArgs(args, "--actor-metadata");
  if (agentId === undefined && userId === undefined && metadata === undefined) {
    return undefined;
  }
  return {
    ...(agentId !== undefined ? { agentId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function conflictResolutionActorFromArgs(
  args: string[],
  conflict: MemoryConflict,
  action: MemoryConflictResolutionAction
): MemoryOperationActor {
  const actor = actorFromArgs(args);
  const resolution: JsonObject = {
    action,
    conflictId: conflict.id,
    linkId: conflict.linkId,
    kind: conflict.kind,
    resolvedAt: new Date().toISOString()
  };
  const reason = valueAfter(args, "--reason");
  const reviewerId = valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor-user-id") ?? valueAfter(args, "--user-id");
  if (reason !== undefined) resolution.reason = reason;
  if (reviewerId !== undefined) resolution.reviewerId = reviewerId;
  return {
    ...(actor ?? {}),
    metadata: {
      ...(actor?.metadata ?? {}),
      conflictResolution: resolution
    }
  };
}

function tagsFromArgs(args: string[]): string[] {
  return uniqueStrings(flagList(args, "--tag", "--tags"));
}

function tagsWereProvided(args: string[]): boolean {
  return args.includes("--tag") || args.includes("--tags");
}

function agentIdsFromArgs(args: string[]): string[] {
  return uniqueStrings(flagList(args, "--agent-id", "--agent-ids"));
}

function ownerIdFromArgs(args: string[]): string | undefined {
  return valueAfter(args, "--owner-id") ?? valueAfter(args, "--user-id");
}

async function contentFromArgs(args: string[], io: MemoryCommandIo): Promise<string> {
  const inline = valueAfter(args, "--content");
  if (inline !== undefined) {
    return inline;
  }
  const contentFile = valueAfter(args, "--content-file");
  if (contentFile === "-") {
    return readStdin(io.stdin);
  }
  if (contentFile !== undefined) {
    return readFile(contentFile, "utf8");
  }
  throw new Error("Expected --content <text> or --content-file <path|->.");
}

function hasContentArgs(args: string[]): boolean {
  return valueAfter(args, "--content") !== undefined || valueAfter(args, "--content-file") !== undefined;
}

function metadataFromArgs(args: string[], flag = "--metadata"): JsonObject | undefined {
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

async function readMemorySnapshotBundle(filePath: string): Promise<MemorySnapshotBundle> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  if (!isJsonObject(parsed) || typeof parsed.id !== "string" || typeof parsed.fingerprint !== "string" || !isJsonObject(parsed.snapshot)) {
    throw new Error(`File does not contain a memory snapshot bundle: ${filePath}`);
  }
  if (!Array.isArray(parsed.records) || !Array.isArray(parsed.blocks) || !Array.isArray(parsed.links) || !Array.isArray(parsed.operations)) {
    throw new Error(`Memory snapshot bundle is missing records, blocks, links, or operations: ${filePath}`);
  }
  return parsed as unknown as MemorySnapshotBundle;
}

async function readMemoryConsolidationPlan(filePath: string): Promise<MemoryConsolidationPlan> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const plan = isJsonObject(parsed) && isJsonObject(parsed.plan) ? parsed.plan : parsed;
  if (!isMemoryConsolidationPlan(plan)) {
    throw new Error(`File does not contain a memory consolidation plan: ${filePath}`);
  }
  return plan;
}

async function readMemoryConsolidationReceipt(filePath: string): Promise<MemoryConsolidationReceipt> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const receipt = isJsonObject(parsed) && isJsonObject(parsed.receipt) ? parsed.receipt : parsed;
  if (!isMemoryConsolidationReceipt(receipt)) {
    throw new Error(`File does not contain a memory consolidation receipt: ${filePath}`);
  }
  return receipt;
}

async function readMemoryConsolidationApplyRehearsal(filePath: string): Promise<MemoryConsolidationApplyRehearsal> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const rehearsal = isJsonObject(parsed) && isJsonObject(parsed.rehearsal) ? parsed.rehearsal : parsed;
  if (!isMemoryConsolidationApplyRehearsal(rehearsal)) {
    throw new Error(`File does not contain a memory consolidation apply rehearsal: ${filePath}`);
  }
  return rehearsal;
}

async function readMemoryConsolidationApplyResult(filePath: string): Promise<MemoryConsolidationApplyResult> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const result = isJsonObject(parsed) && isJsonObject(parsed.result) ? parsed.result : parsed;
  if (!isMemoryConsolidationApplyResult(result)) {
    throw new Error(`File does not contain a memory consolidation apply result: ${filePath}`);
  }
  return result;
}

async function readMemoryConsolidationUndoRehearsal(filePath: string): Promise<MemoryConsolidationUndoRehearsal> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const rehearsal = isJsonObject(parsed) && isJsonObject(parsed.rehearsal) ? parsed.rehearsal : parsed;
  if (!isMemoryConsolidationUndoRehearsal(rehearsal)) {
    throw new Error(`File does not contain a memory consolidation undo rehearsal: ${filePath}`);
  }
  return rehearsal;
}

async function memoryConsolidationApplyRehearsalFromArgs(args: string[]): Promise<MemoryConsolidationApplyRehearsal | undefined> {
  const rehearsalPath = valueAfter(args, "--rehearsal") ??
    valueAfter(args, "--rehearsal-file") ??
    valueAfter(args, "--rehearsal-in");
  if (rehearsalPath === undefined || hasFlag(args, "--no-rehearsal")) {
    return undefined;
  }
  return readMemoryConsolidationApplyRehearsal(rehearsalPath);
}

async function memoryConsolidationApplyResultFromArgs(args: string[]): Promise<MemoryConsolidationApplyResult | undefined> {
  const resultPath = valueAfter(args, "--apply-result") ??
    valueAfter(args, "--apply-result-file") ??
    valueAfter(args, "--apply-in");
  if (resultPath === undefined || hasFlag(args, "--no-applied-result")) {
    return undefined;
  }
  return readMemoryConsolidationApplyResult(resultPath);
}

async function memoryConsolidationUndoRehearsalFromArgs(args: string[]): Promise<MemoryConsolidationUndoRehearsal | undefined> {
  const rehearsalPath = valueAfter(args, "--undo-rehearsal") ??
    valueAfter(args, "--undo-rehearsal-file") ??
    valueAfter(args, "--rehearsal") ??
    valueAfter(args, "--rehearsal-file");
  if (rehearsalPath === undefined || hasFlag(args, "--no-undo-rehearsal")) {
    return undefined;
  }
  return readMemoryConsolidationUndoRehearsal(rehearsalPath);
}

async function memoryConsolidationExpectedCurrentBundleFromArgs(args: string[]): Promise<MemorySnapshotBundle | undefined> {
  const bundlePath = valueAfter(args, "--expected-current-bundle") ??
    valueAfter(args, "--expected-bundle") ??
    valueAfter(args, "--current-bundle");
  if (bundlePath === undefined) {
    return undefined;
  }
  return readMemorySnapshotBundle(bundlePath);
}

async function memoryConsolidationReceiptFromArgs(
  args: string[],
  usage = "Usage: omega memory consolidation receipt rehearse --receipt <receiptId|receipt.json>",
  valueFlags: readonly string[] = MEMORY_CONSOLIDATION_RECEIPT_REHEARSE_VALUE_FLAGS
): Promise<MemoryConsolidationReceipt> {
  const value = valueAfter(args, "--receipt") ??
    valueAfter(args, "--receipt-file") ??
    valueAfter(args, "--receipt-id") ??
    valueAfter(args, "--id") ??
    valueAfter(args, "--in") ??
    firstPositionalArg(args, valueFlags);
  if (!value) {
    throw new Error(usage);
  }
  try {
    return await readMemoryConsolidationReceipt(value);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  const receipt = await memoryConsolidationReceiptStoreFromArgs(args).get(value);
  if (receipt === undefined) {
    throw new Error(`Memory consolidation receipt not found: ${value}`);
  }
  return receipt;
}

async function readStdin(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseMemoryScope(value: string): MemoryScope {
  if (MEMORY_SCOPES.includes(value as MemoryScope)) {
    return value as MemoryScope;
  }
  throw new Error(`Unsupported memory scope: ${value}`);
}

function parseMemoryKind(value: string): MemoryKind {
  if (MEMORY_KINDS.includes(value as MemoryKind)) {
    return value as MemoryKind;
  }
  throw new Error(`Unsupported memory kind: ${value}`);
}

function parseMemoryConsolidationReviewStatus(value: string): MemoryConsolidationReviewStatus {
  if (value === "pending" || value === "approved" || value === "rejected") {
    return value;
  }
  throw new Error(`Unsupported memory consolidation review status: ${value}`);
}

function flagList(args: string[], singularFlag: string, pluralFlag: string): string[] {
  return [
    ...valuesAfter(args, singularFlag),
    ...valuesAfter(args, pluralFlag).flatMap((value) => value.split(","))
  ].map((value) => value.trim()).filter(Boolean);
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

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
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

function numberFromArgs(args: string[], flag: string, fallback: number): number {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected number for ${flag}: ${value}`);
  }
  return parsed;
}

/**
 * Render a scope refusal on the surface the caller asked for (GATE-CT-012).
 *
 * The success path of these commands is JSON under `--json`; the failure path used to be prose on
 * stderr, so a consumer that could parse every success got unparseable bytes the moment a query was
 * refused. Same failure, two renderings, chosen by the flag the caller already set.
 *
 * The human path is unchanged on purpose: a thrown message on stderr with exit 1 is what the gate
 * verified, and a refusal belongs on stderr for a person.
 */
function refuseScopeQuery(
  io: MemoryCommandIo,
  args: string[],
  command: string,
  refusal: MemoryScopeRefusal
): number {
  if (!hasFlag(args, "--json")) {
    throw new Error(refusal.message);
  }
  io.stdout.write(`${JSON.stringify({
    ok: false,
    error: {
      code: refusal.code,
      command,
      message: maskEchoedField(refusal.message),
      unreachableScopes: refusal.unreachableScopes,
      remedies: refusal.remedies
    }
  }, null, 2)}\n`);
  return 1;
}

function output(io: MemoryCommandIo, args: string[], json: unknown, humanLines: string[]): void {
  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  io.stdout.write(`${humanLines.join("\n")}\n`);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { readonly code?: unknown }).code === "ENOENT");
}

function isMemoryConsolidationPlan(value: unknown): value is MemoryConsolidationPlan {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.sourceBundleId === "string" &&
    typeof value.sourceSnapshotId === "string" &&
    typeof value.status === "string" &&
    isJsonObject(value.summary) &&
    Array.isArray(value.actions) &&
    Array.isArray(value.gates) &&
    isJsonObject(value.rollback);
}

function isMemoryConsolidationReceipt(value: unknown): value is MemoryConsolidationReceipt {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.cycleId === "string" &&
    typeof value.planId === "string" &&
    typeof value.sourceBundleId === "string" &&
    typeof value.sourceSnapshotId === "string" &&
    typeof value.rollbackBundleId === "string" &&
    typeof value.rollbackSnapshotId === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.status === "string" &&
    typeof value.reviewStatus === "string" &&
    typeof value.applyDecision === "string" &&
    Array.isArray(value.actions) &&
    Array.isArray(value.gates) &&
    Array.isArray(value.checks) &&
    Array.isArray(value.reviewEvidenceRefs) &&
    Array.isArray(value.evalEvidenceRefs) &&
    isJsonObject(value.retrievalImpact) &&
    isJsonObject(value.conflictImpact) &&
    isJsonObject(value.retentionImpact) &&
    isJsonObject(value.summary);
}

function isMemoryConsolidationApplyRehearsal(value: unknown): value is MemoryConsolidationApplyRehearsal {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.receiptId === "string" &&
    typeof value.cycleId === "string" &&
    typeof value.planId === "string" &&
    typeof value.sourceBundleId === "string" &&
    typeof value.sourceSnapshotId === "string" &&
    typeof value.rollbackBundleId === "string" &&
    typeof value.rollbackSnapshotId === "string" &&
    typeof value.status === "string" &&
    typeof value.applyDecision === "string" &&
    Array.isArray(value.checks) &&
    Array.isArray(value.actions) &&
    Array.isArray(value.reviewEvidenceRefs) &&
    Array.isArray(value.evalEvidenceRefs) &&
    Array.isArray(value.rehearsalEvidenceRefs) &&
    Array.isArray(value.rehearsedActionIds) &&
    isJsonObject(value.summary);
}

function isMemoryConsolidationApplyResult(value: unknown): value is MemoryConsolidationApplyResult {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.mode === "string" &&
    typeof value.status === "string" &&
    typeof value.applied === "boolean" &&
    typeof value.receiptId === "string" &&
    typeof value.cycleId === "string" &&
    typeof value.planId === "string" &&
    typeof value.sourceBundleId === "string" &&
    typeof value.sourceSnapshotId === "string" &&
    typeof value.currentBundleId === "string" &&
    typeof value.currentSnapshotId === "string" &&
    typeof value.candidateBundleId === "string" &&
    typeof value.candidateSnapshotId === "string" &&
    typeof value.rollbackBundleId === "string" &&
    typeof value.rollbackSnapshotId === "string" &&
    Array.isArray(value.checks) &&
    Array.isArray(value.actions) &&
    Array.isArray(value.changedRecordIds) &&
    Array.isArray(value.prunedRecordIds) &&
    Array.isArray(value.noOpActionIds) &&
    isJsonObject(value.diff) &&
    isJsonObject(value.summary);
}

function isMemoryConsolidationUndoRehearsal(value: unknown): value is MemoryConsolidationUndoRehearsal {
  return isJsonObject(value) &&
    value.protocol === "omega-memory-consolidation-undo-rehearsal/v0" &&
    typeof value.id === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.receiptId === "string" &&
    typeof value.cycleId === "string" &&
    typeof value.planId === "string" &&
    typeof value.sourceBundleId === "string" &&
    typeof value.sourceSnapshotId === "string" &&
    typeof value.rollbackBundleId === "string" &&
    typeof value.rollbackSnapshotId === "string" &&
    typeof value.status === "string" &&
    typeof value.restorable === "boolean" &&
    Array.isArray(value.releaseEvidenceRefs) &&
    Array.isArray(value.rehearsalEvidenceRefs) &&
    Array.isArray(value.checks) &&
    Array.isArray(value.actions) &&
    isJsonObject(value.summary);
}

function parseMemoryConsolidationApplyMode(value: string): MemoryConsolidationApplyMode {
  if (value === "dry_run" || value === "apply") {
    return value;
  }
  throw new Error(`Unsupported memory consolidation apply mode: ${value}`);
}

function parseMemoryConsolidationRollbackApplyMode(value: string): MemoryConsolidationRollbackApplyMode {
  if (value === "dry_run" || value === "apply") {
    return value;
  }
  throw new Error(`Unsupported memory consolidation rollback apply mode: ${value}`);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

const MEMORY_COMMON_VALUE_FLAGS = [
  "--store",
  "--scope",
  "--scopes",
  "--kind",
  "--kinds",
  "--owner-id",
  "--user-id",
  "--org-id",
  "--workspace-id",
  "--agent-id",
  "--agent-ids",
  "--session-id",
  "--tag",
  "--tags",
  "--importance",
  "--metadata",
  "--actor-agent-id",
  "--actor-user-id",
  "--actor-metadata",
  "--reviewer",
  "--reviewer-id",
  "--reason",
  "--limit",
  "--namespace",
  "--max-open-contradictions",
  "--max-cluster-size",
  "--reviewed-cluster",
  "--reviewed-clusters"
] as const;
const MEMORY_SEARCH_VALUE_FLAGS = [...MEMORY_COMMON_VALUE_FLAGS, "--query", "-q", "--strategy", "--tenancy", "--as-of"] as const;
const MEMORY_DELETE_VALUE_FLAGS = [...MEMORY_COMMON_VALUE_FLAGS, "--id", "--receipt-out", "--requested-by", "--tenancy"] as const;
const MEMORY_BLOCK_CREATE_VALUE_FLAGS = [...MEMORY_COMMON_VALUE_FLAGS, "--label", "--content", "--content-file", "--description"] as const;
const MEMORY_BLOCK_UPDATE_VALUE_FLAGS = [...MEMORY_BLOCK_CREATE_VALUE_FLAGS, "--id"] as const;
const MEMORY_BLOCK_ATTACH_VALUE_FLAGS = [...MEMORY_COMMON_VALUE_FLAGS, "--id", "--agent"] as const;
const MEMORY_LINK_DELETE_VALUE_FLAGS = [...MEMORY_COMMON_VALUE_FLAGS, "--id"] as const;
const MEMORY_CONFLICT_RESOLVE_VALUE_FLAGS = [...MEMORY_COMMON_VALUE_FLAGS, "--id", "--link-id", "--action", "--resolution"] as const;
const MEMORY_CONSOLIDATION_RECEIPT_GET_VALUE_FLAGS = [
  ...MEMORY_COMMON_VALUE_FLAGS,
  "--receipt-store",
  "--consolidation-receipt-store",
  "--id"
] as const;
const MEMORY_CONSOLIDATION_RECEIPT_REHEARSE_VALUE_FLAGS = [
  ...MEMORY_CONSOLIDATION_RECEIPT_GET_VALUE_FLAGS,
  "--receipt",
  "--receipt-file",
  "--receipt-id",
  "--in",
  "--out",
  "--rehearsal-out",
  "--rehearsal-ref",
  "--rehearsal-refs",
  "--rehearsal-evidence",
  "--rehearsal-evidence-refs",
  "--eval-ref",
  "--eval-refs",
  "--rehearsed-action",
  "--rehearsed-actions",
  "--now",
  "--rehearsed-at"
] as const;
const MEMORY_CONSOLIDATION_RECEIPT_APPLY_VALUE_FLAGS = [
  ...MEMORY_CONSOLIDATION_RECEIPT_REHEARSE_VALUE_FLAGS,
  "--bundle",
  "--source-bundle",
  "--from",
  "--rehearsal",
  "--rehearsal-file",
  "--rehearsal-in",
  "--apply-out",
  "--proof-out",
  "--proof-receipt-out",
  "--proof-store",
  "--proof-receipt-store",
  "--proof-source",
  "--proof-tag",
  "--mode",
  "--applied-at"
] as const;
const MEMORY_CONSOLIDATION_ROLLBACK_GET_VALUE_FLAGS = [
  ...MEMORY_COMMON_VALUE_FLAGS,
  "--rollback-store",
  "--rollback-apply-store",
  "--consolidation-rollback-store",
  "--id"
] as const;
const MEMORY_CONSOLIDATION_ROLLBACK_REHEARSE_VALUE_FLAGS = [
  ...MEMORY_CONSOLIDATION_RECEIPT_GET_VALUE_FLAGS,
  "--receipt",
  "--receipt-file",
  "--receipt-id",
  "--in",
  "--out",
  "--undo-out",
  "--rehearsal-out",
  "--apply-result",
  "--apply-result-file",
  "--apply-in",
  "--release-id",
  "--release-ref",
  "--release-refs",
  "--release-evidence",
  "--release-evidence-refs",
  "--rehearsal-ref",
  "--rehearsal-refs",
  "--rollback-ref",
  "--rollback-refs",
  "--rollback-evidence",
  "--rollback-evidence-refs",
  "--now",
  "--rehearsed-at"
] as const;
const MEMORY_CONSOLIDATION_ROLLBACK_APPLY_VALUE_FLAGS = [
  ...MEMORY_CONSOLIDATION_ROLLBACK_REHEARSE_VALUE_FLAGS,
  ...MEMORY_CONSOLIDATION_ROLLBACK_GET_VALUE_FLAGS,
  "--rollback-bundle",
  "--bundle",
  "--from",
  "--undo-rehearsal",
  "--undo-rehearsal-file",
  "--rehearsal",
  "--rehearsal-file",
  "--expected-current-bundle",
  "--expected-bundle",
  "--current-bundle",
  "--rollback-out",
  "--apply-out",
  "--mode",
  "--applied-at",
  "--approved-by",
  "--approver",
  "--approver-id",
  "--approval-ref",
  "--approval-refs",
  "--approval-evidence",
  "--approval-evidence-refs",
  "--apply-result-id",
  "--undo-rehearsal-id",
  "--rehearsal-id",
  "--status"
] as const;

/**
 * The tenant `omega memory delete` acts for: the ids its tenant flags name, read like `put`, `list` and `search`
 * read them (`--owner-id` or its alias `--user-id`, `--org-id`, `--workspace-id`, `--agent-id` or `--agent-ids`,
 * `--session-id`), or an empty object when none is given, which is the administrator's delete (refused with `--tenancy multi-tenant`
 * unless `--all-tenants` is given). A delete is the
 * one command where an argument the parser drops widens the call to every tenant's records, so this refuses,
 * before anything is opened, every argument the delete would not read: a flag it does not take, a `--flag=value`
 * spelling, a value flag with no value, an empty tenant id, two different ids for one tenant field
 * (`--owner-id ada --user-id bob`, `--agent-ids a,b`), a second record id, and a second, different value of
 * `--store`, `--reason`, `--requested-by`, `--receipt-out` or `--tenancy` (the delete reads one). It also returns the
 * `--tenancy` (`single-org` unless given), which decides whether a tenant flag below the organization needs `--org-id`, and
 * whether a delete with no tenant flag is the administrator's.
 */
function memoryDeleteTenantFromArgs(args: readonly string[]): { readonly tenant: MemoryScopeIdentity; readonly tenancy: MemoryTenancy } {
  const tenantFlags = new Map<string, keyof MemoryScopeIdentity>([
    ["--owner-id", "ownerId"],
    ["--user-id", "ownerId"],
    ["--org-id", "orgId"],
    ["--workspace-id", "workspaceId"],
    ["--agent-id", "agentId"],
    ["--agent-ids", "agentId"],
    ["--session-id", "sessionId"]
  ]);
  const valueFlags = new Set(["--store", "--id", "--reason", "--requested-by", "--receipt-out", "--tenancy", ...tenantFlags.keys()]);
  const switches = new Set(["--verify", "--erase", "--no-cascade", "--json", "--all-tenants", "--"]);
  const takes =
    "It takes <memoryId> (or --id), --store, --verify (--erase), --no-cascade, --reason, --requested-by, --receipt-out, " +
    "--json, the tenant flags --owner-id (--user-id), --org-id, --workspace-id, --agent-id (--agent-ids), --session-id, " +
    "--all-tenants and --tenancy.";
  const ids = new Map<keyof MemoryScopeIdentity, string[]>();
  const recordIds: string[] = [];
  // --store, --reason, --requested-by, --receipt-out and --tenancy: the delete reads one value of each (the first), so a
  // second, different one is refused; the checks below read the same value the delete does.
  const single = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) {
      recordIds.push(arg);
      continue;
    }
    if (switches.has(arg)) continue;
    if (!valueFlags.has(arg)) {
      const name = arg.split("=")[0]!;
      if (arg.includes("=") && switches.has(name)) {
        throw new Error(`omega memory delete: ${name} takes no value, not ${arg}.`);
      }
      throw new Error(
        arg.includes("=") && valueFlags.has(name)
          ? `omega memory delete: give ${name} its value as the next argument (${name} <value>), not as ${arg}.`
          : `omega memory delete does not take ${name}. ${takes}`
      );
    }
    const value = args[index + 1];
    index += 1;
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`omega memory delete: ${arg} needs a value.`);
    }
    if (arg === "--id") {
      recordIds.push(value);
      continue;
    }
    const field = tenantFlags.get(arg);
    if (field === undefined) {
      const earlier = single.get(arg);
      if (earlier !== undefined && earlier !== value) {
        throw new Error(`omega memory delete reads one ${arg}: it was given two different values.`);
      }
      single.set(arg, value);
      continue;
    }
    const named = arg === "--agent-ids" ? value.split(",").map((part) => part.trim()).filter((part) => part.length > 0) : [value];
    if (named.length === 0 || named.some((part) => part.length === 0)) {
      throw new Error(`omega memory delete: ${arg} needs a non-empty id.`);
    }
    ids.set(field, [...(ids.get(field) ?? []), ...named]);
  }
  if (new Set(recordIds).size > 1) {
    throw new Error(`omega memory delete removes one record: it was given ${recordIds.length} ids (${recordIds.join(", ")}).`);
  }
  const tenant: { -readonly [K in keyof MemoryScopeIdentity]: MemoryScopeIdentity[K] } = {};
  for (const [field, named] of ids) {
    const distinct = [...new Set(named)];
    if (distinct.length > 1) {
      const noun = { ownerId: "owner", orgId: "organization", workspaceId: "workspace", agentId: "agent", sessionId: "session" }[field];
      throw new Error(`omega memory delete acts for one tenant: it was given two different ${noun} ids (${distinct.join(", ")}).`);
    }
    tenant[field] = distinct[0]!;
  }
  const given = single.get("--tenancy");
  if (given !== undefined && given !== "single-org" && given !== "multi-tenant") {
    throw new Error(`omega memory delete: --tenancy is single-org or multi-tenant, not ${given}.`);
  }
  const tenancy = resolveMemoryTenancy(given);
  const requestedBy = single.get("--requested-by");
  // S4b: in a multi-tenant store organizations reuse owner, workspace, agent and session ids, so there a tenant flag below
  // the organization names no tenant without --org-id, and is refused. Deleting across organizations is the platform
  // administrator's --all-tenants, whose audit entry in the store's operation log names who asked (--requested-by).
  if (args.includes("--all-tenants")) {
    if (args.includes("--verify") || args.includes("--erase")) {
      throw new Error(
        "omega memory delete: --all-tenants does not take --verify or --erase. Erase a record as the administrator, " +
          "with no tenant flags and without --tenancy multi-tenant, or name its organization with --org-id."
      );
    }
    if (requestedBy === undefined || requestedBy.trim().length === 0) {
      throw new Error("omega memory delete: --all-tenants needs --requested-by <who>: the store's operation log records who deleted across organizations.");
    }
    return { tenant, tenancy };
  }
  // A multi-tenant store refuses calls with no identity, so here a delete
  // with no tenant flag, the administrator's, is refused unless it says so with --all-tenants. Nothing has been opened yet.
  if (tenancy === "multi-tenant" && Object.keys(tenant).length === 0) {
    throw new Error(
      "omega memory delete: with --tenancy multi-tenant a delete acts for a tenant or for the platform administrator, and this one " +
        "names neither. Name the tenant with --org-id (and --owner-id, --workspace-id, --agent-id or --session-id as needed), or " +
        "delete across organizations with --all-tenants --requested-by <who>."
    );
  }
  const nouns = { ownerId: "an owner", workspaceId: "a workspace", agentId: "an agent", sessionId: "a session" } as const;
  const below = (["ownerId", "workspaceId", "agentId", "sessionId"] as const).filter((field) => tenant[field] !== undefined);
  if (tenancy === "multi-tenant" && below.length > 0 && tenant.orgId === undefined) {
    throw new Error(
      `omega memory delete: the tenant flags name ${below.map((field) => nouns[field]).join(" and ")} but no --org-id. ` +
        "In a multi-tenant store organizations reuse owner, workspace, agent and session ids, so add --org-id <org>; to " +
        "delete across organizations as the platform administrator, add --all-tenants --requested-by <who>."
    );
  }
  return { tenant, tenancy };
}

/**
 * `omega memory delete <id> --all-tenants --requested-by <who>`: the platform administrator's delete across
 * organizations (S4b). The tenant flags, which may then name no --org-id, filter: the record goes when it is theirs by
 * its scope's binding ids in any organization or none (a shared record is kept); with no tenant flag, any record. The
 * store's operation log records the actor (`--requested-by`) and the count on the delete's `record.delete` entry.
 */
async function memoryDeleteAcrossTenants(
  store: FileMemoryStore,
  id: string,
  tenant: MemoryScopeIdentity,
  args: string[],
  io: MemoryCommandIo
): Promise<void> {
  const actor = { userId: valueAfter(args, "--requested-by")! };
  const deleted = await store.delete(id, { ...(Object.keys(tenant).length > 0 ? { identity: tenant } : {}), allTenants: true, actor });
  const found = deleted || (await store.list()).some((record) => record.id === id);
  const outcome = deleted ? "deleted across tenants" : found ? "not deleted: it is not the named tenant's in any organization" : "not found";
  output(io, args, { store: storePathFromArgs(args), id, deleted, allTenants: true }, [`memory ${id} ${outcome}`]);
}

/**
 * Why a delete with tenant flags kept a record the named tenant sees: a shared record (`global`, or a `session` note with
 * no owner), or one it does not own because one side names no organization (`--tenancy` decides which side may). It names
 * the delete that removes it: with no tenant flag, which `--tenancy multi-tenant` refuses unless it is `--all-tenants`.
 */
function memoryDeleteKeptReason(seen: MemoryRecord, tenancy: MemoryTenancy): string {
  const shared = seen.scope === "global" || (seen.scope === "session" && seen.ownerId == null);
  const remover = tenancy === "multi-tenant" ? "--all-tenants --requested-by <who> with no tenant flag" : "a delete without a tenant flag";
  return shared
    ? `not deleted: a shared record, which only ${remover} removes`
    : `not deleted: the named tenant sees it but does not own it (one of them names no organization); ${remover} removes it`;
}

/**
 * The tenancy `omega memory list` or `omega memory search` reads the store file with: `--tenancy`, `single-org` unless given,
 * checked before the store is opened. The file records no tenancy, so `--tenancy multi-tenant` says it is a store several
 * organizations share, and then, as `omega memory delete` does, the call must name one tenant: a list or search with no tenant
 * flag is refused, and so is an owner, workspace, agent or session flag without `--org-id`, a tenant flag with an empty or
 * missing value, and two different values for one tenant. `single-org` changes nothing. The file is still opened as the
 * operator's; with `--tenancy multi-tenant` the tenant flags filter to one organization's records. One `--tenancy` is read,
 * given as the next argument (search refuses `--tenancy=<mode>`, which list's strict flags read as `--tenancy <mode>`; a second, different value is refused).
 */
function memoryReadTenancyFromArgs(args: readonly string[], command: "list" | "search"): MemoryTenancy {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--tenancy=")) {
      throw new Error(`omega memory ${command}: give --tenancy its value as the next argument (--tenancy <mode>), not as ${arg}.`);
    }
    if (arg !== "--tenancy") continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`omega memory ${command}: --tenancy needs a value.`);
    values.push(value);
  }
  if (new Set(values).size > 1) {
    throw new Error(`omega memory ${command} reads one --tenancy: it was given two different values.`);
  }
  const given = values[0];
  if (given !== undefined && given !== "single-org" && given !== "multi-tenant") {
    throw new Error(`omega memory ${command}: --tenancy is single-org or multi-tenant, not ${given}.`);
  }
  const tenancy = resolveMemoryTenancy(given);
  if (tenancy === "single-org") return tenancy;
  // The tenant flags this command reads (`--owner-id` or `--user-id`, `--org-id`, `--workspace-id`, `--agent-id`, `--session-id`).
  const flags = new Map<string, keyof MemoryScopeIdentity>([
    ["--owner-id", "ownerId"], ["--user-id", "ownerId"], ["--org-id", "orgId"], ["--workspace-id", "workspaceId"],
    ["--agent-id", "agentId"], ["--session-id", "sessionId"]
  ]);
  const named = new Map<keyof MemoryScopeIdentity, Set<string>>();
  for (let index = 0; index < args.length; index += 1) {
    const field = flags.get(args[index]!);
    if (field === undefined) continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--") || value.length === 0) {
      throw new Error(`omega memory ${command}: ${args[index]} needs a non-empty id.`);
    }
    named.set(field, new Set([...(named.get(field) ?? []), value]));
  }
  const nouns = { ownerId: "owner", orgId: "organization", workspaceId: "workspace", agentId: "agent", sessionId: "session" } as const;
  for (const [field, ids] of named) {
    if (ids.size > 1) throw new Error(`omega memory ${command} acts for one tenant: it was given two different ${nouns[field]} ids (${[...ids].join(", ")}).`);
  }
  if (named.size === 0) {
    throw new Error(
      `omega memory ${command}: with --tenancy multi-tenant a ${command} acts for one tenant, and this one names none. Name the tenant ` +
        "with --org-id (and --owner-id, --workspace-id, --agent-id or --session-id as needed). Without --tenancy multi-tenant the " +
        "file is read as one organization's store."
    );
  }
  const articles = { ownerId: "an owner", workspaceId: "a workspace", agentId: "an agent", sessionId: "a session" } as const;
  const below = (["ownerId", "workspaceId", "agentId", "sessionId"] as const).filter((field) => named.has(field));
  if (below.length > 0 && !named.has("orgId")) {
    throw new Error(
      `omega memory ${command}: the tenant flags name ${below.map((field) => articles[field]).join(" and ")} but no --org-id. ` +
        "In a multi-tenant store organizations reuse owner, workspace, agent and session ids, so add --org-id <org>."
    );
  }
  return tenancy;
}

// `omega memory audit-global` (S4b, ruling 58(a)). Imported at the end of this file so that no line above it moves (the docs
// cite this file by line number); imports are hoisted either way.
import { memoryAuditGlobalCommand } from "./memory-audit-global-command.js";
import { MEMORY_AUDIT_GLOBAL_USAGE } from "./memory-audit-global-usage.js";
import { setOwn } from "./own-fields.js";
// `omega memory repair-tenant-ids` (S4c round 2): appended for the same reason.
import { memoryRepairTenantIdsCommand } from "./memory-repair-tenant-ids-command.js";
import { MEMORY_REPAIR_TENANT_IDS_USAGE } from "./memory-repair-tenant-ids-usage.js";

/**
 * `memory put` refused by the store's write gate (L08-11): keep the detectors the gate named and say how
 * to store the content as given from the command line.
 */
function withCliWriteGateHint(error: unknown): never {
  if ((error as { code?: unknown } | null)?.code === "MEMORY_WRITE_BLOCKED") {
    const blockedBy = (error as { blockedBy?: readonly string[] }).blockedBy ?? [];
    throw new Error(
      `memory put refused: the content holds a secret (${blockedBy.join(", ")}). Nothing was stored. ` +
        "Remove the secret, or pass --no-write-gate to store the content as given."
    );
  }
  if (error instanceof Error && /\bworkspaceId\b/u.test(error.message) && !error.message.includes("--workspace-id")) {
    throw new Error(`${error.message} Pass --workspace-id <id> (or omit --scope to default to the current workspace).`);
  }
  throw error;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";
// `omega memory key export` (known issue "The file store keeps clear text"): appended so no line above moves.
import { memoryKeyCommand } from "./memory-key-command.js";
import { memoryQuarantineCommand } from "./memory-quarantine-command.js"; import { damagedSidecarsPresent } from "@omega/core";
import { MEMORY_KEY_EXPORT_USAGE } from "./memory-key-usage.js";
import { MEMORY_QUARANTINE_CLEAR_USAGE, MEMORY_STATUS_USAGE } from "./memory-quarantine-usage.js";
// a multi-tenant search is checked and marked by the tenant gate (`memoryCallerQuery`). Appended so no line above moves.
import { memoryCallerQuery } from "@omega/memory";

/** How much of the content sent a block kept: present only when the block limit cut it (the store keeps the first `limit` characters). */
interface MemoryBlockContentCut {
  readonly sent: number;
  readonly kept: number;
  readonly limit: number;
}

/**
 * Prints a created or updated block. When the content sent (`--content`, stdin or a file) is longer than the
 * block limit, the human line names the cut and the JSON gains `contentCut`; otherwise both read as the plain write.
 * Kept at the end of the file so the docs' line citations above stay in place.
 */
function outputMemoryBlockWrite(io: MemoryCommandIo, args: string[], block: MemoryBlockWritten, verb: "created" | "updated", sent: string | undefined): void {
  const cut = sent !== undefined && block.limit !== undefined && block.content.length < sent.length
    ? { sent: sent.length, kept: block.content.length, limit: block.limit } satisfies MemoryBlockContentCut
    : undefined;
  const note = cut === undefined ? "" : `; content cut to ${cut.kept} of ${cut.sent} characters (limit ${cut.limit})`;
  output(io, args, { store: storePathFromArgs(args), block, ...(cut !== undefined ? { contentCut: cut } : {}) },
    [`block ${memoryBlockShortId(block.id)} ${verb} (${block.scope}/${block.label})${note}`]);
}

type MemoryBlockWritten = Awaited<ReturnType<FileMemoryStore["createBlock"]>>;

/** The refusal envelope (code, cause, next, kind). A local stand-in for Core's `refusal()` constructor (fleet #20208), to swap for it. */
interface MemoryCliRefusal {
  readonly kind: "policy" | "setup" | "trust" | "limit" | "auth" | "input";
  readonly code: `MEMORY_${string}`;
  readonly cause: string;
  readonly next: string;
  readonly docs?: string;
  readonly retryable?: boolean;
}

function memoryCliRefusal(code: MemoryCliRefusal["code"], cause: string, next: string, kind: MemoryCliRefusal["kind"]): MemoryCliRefusal {
  return { kind, code, cause, next, docs: "https://docs.futureagi.com/docs/omega/memory/cli-options", retryable: false };
}

interface MemoryBlockLimitedWrite {
  readonly verb: "created" | "updated";
  readonly label: string;
  /** The content the block would hold before the store's cut: `--content`, stdin or a file, or the current content. */
  readonly sent: string;
  readonly limit: number | undefined;
}

/**
 * writes a block only when its content fits its limit (UTF-16 code units, as the store counts), or when the caller
 * passed `--truncate`, which keeps the store's cut and the cut note. Otherwise nothing is written and the command is refused.
 */
async function writeMemoryBlockWithinLimit(io: MemoryCommandIo, args: string[], write: MemoryBlockLimitedWrite, store: () => Promise<MemoryBlockWritten>): Promise<number> {
  if (write.limit !== undefined && write.sent.length > write.limit && !hasFlag(args, "--truncate")) {
    return refuseMemoryBlockOverLimit(io, args, write.verb, write.label, write.sent.length, write.limit);
  }
  outputMemoryBlockWrite(io, args, await store(), write.verb, write.sent);
  return 0;
}

/** The update path: the current block gives the content and the limit a patch does not set. An unknown id keeps the store's error. */
async function updateMemoryBlockWithinLimit(io: MemoryCommandIo, args: string[], store: FileMemoryStore, id: string, patch: MemoryBlockUpdateInput): Promise<number> {
  const current = (await store.listBlocks({ ids: [id] })).find((block) => block.id === id);
  if (current === undefined) {
    outputMemoryBlockWrite(io, args, await store.updateBlock(id, patch, actorFromArgs(args)), "updated", patch.content);
    return 0;
  }
  const write = { verb: "updated", label: patch.label ?? current.label, sent: patch.content ?? current.content, limit: patch.limit ?? current.limit } as const;
  return writeMemoryBlockWithinLimit(io, args, write, () => store.updateBlock(id, patch, actorFromArgs(args)));
}

const MEMORY_BLOCK_LABEL_SHOWN = /^[A-Za-z0-9._:-]{1,24}$/u;

/**
 * Refuses a block write whose content is longer than the block limit (MEMORY_BLOCK_OVER_LIMIT). The human path throws a
 * two-line message (cause, then `Next:`) that the binary prints on stderr with exit 1; `--json` prints the error and the
 * envelope on stdout and returns 1. Both carry the label, the numbers and the flags, and none of the block content.
 */
function refuseMemoryBlockOverLimit(io: MemoryCommandIo, args: string[], verb: "created" | "updated", label: string, size: number, limit: number): number {
  const command = verb === "created" ? "memory block create" : "memory block update";
  const name = MEMORY_BLOCK_LABEL_SHOWN.test(label) ? `block ${label}` : "block";
  const refusal = memoryCliRefusal(
    "MEMORY_BLOCK_OVER_LIMIT",
    `${name} not ${verb}: the content is ${size} characters and the block limit is ${limit}.`,
    `raise it with --limit ${size}, or pass --truncate to keep the first ${limit} characters.`,
    "limit"
  );
  return emitMemoryCliRefusal(io, args, refusal, { code: "block-over-limit", command, size, limit });
}

/**
 * Prints a refusal on the surface the caller asked for. Human: throws the two-line message (cause, then `Next:`), which
 * the binary prints on stderr with exit 1. `--json`: `{ ok: false, error, refusal }` on stdout, and returns 1.
 */
function emitMemoryCliRefusal(io: MemoryCommandIo, args: string[], refusal: MemoryCliRefusal, error: { readonly code: string; readonly command: string } & Record<string, unknown>): number {
  const message = `${refusal.cause}\nNext: ${refusal.next}`;
  if (!hasFlag(args, "--json")) {
    throw Object.assign(new Error(message), { code: refusal.code, refusal });
  }
  const { code, command, ...details } = error;
  io.stdout.write(`${JSON.stringify({ ok: false, error: { code, command, message, ...details }, refusal }, null, 2)}\n`);
  return 1;
}

/** The short form of a block id: `memblock_` and the first group of its UUID. `block update` accepts it. */
function memoryBlockShortId(id: string): string {
  return /^memblock_[0-9a-f]{8}-[0-9a-f-]+$/u.test(id) ? id.split("-")[0] ?? id : id;
}

interface MemoryBlockUpdateTarget {
  readonly id: string | undefined;
  /** True when `--label` (with `--workspace-id` or `--scope`) chose the block, so those flags select and do not patch. */
  readonly selected: boolean;
}

/**
 * the block `block update` changes. A full id is used as given (an unknown one keeps the store's error); a short
 * id that starts exactly one block id is widened to it. With no id, `--label` selects the one block that carries it, in
 * `--workspace-id` and `--scope` when given; none (MEMORY_BLOCK_NOT_FOUND) or several (MEMORY_BLOCK_LABEL_AMBIGUOUS)
 * are refused. "Another workspace's block" and "no block" give the same answer.
 */
async function memoryBlockUpdateTarget(args: string[], io: MemoryCommandIo, given: string | undefined, verb: "updated" | "erased" = "updated"): Promise<MemoryBlockUpdateTarget | number> {
  const store = memoryStoreFromArgs(args);
  if (given !== undefined) {
    const resolved = await resolveMemoryBlockId(store, given);
    return { id: resolved, selected: false };
  }
  const label = valueAfter(args, "--label");
  if (label === undefined) return { id: undefined, selected: false };
  const filter: Mutable<MemoryBlockFilter> = {};
  const workspaceId = valueAfter(args, "--workspace-id");
  const scope = scopeOptionalFromArgs(args);
  if (workspaceId !== undefined) filter.workspaceId = workspaceId;
  if (scope !== undefined) filter.scope = scope;
  const matches = (await store.listBlocks(filter)).filter((block) => block.label === label && (workspaceId === undefined || block.workspaceId === workspaceId));
  if (matches.length === 1) return { id: matches[0]!.id, selected: true };
  const name = MEMORY_BLOCK_LABEL_SHOWN.test(label) ? label : "that label";
  const where = workspaceId !== undefined && MEMORY_BLOCK_LABEL_SHOWN.test(workspaceId) ? ` in workspace ${workspaceId}` : "";
  const command = verb === "updated" ? "memory block update" : "memory block delete";
  if (matches.length === 0) {
    return emitMemoryCliRefusal(io, args, memoryCliRefusal(
      "MEMORY_BLOCK_NOT_FOUND",
      `block not ${verb}: no block labelled ${name}${where} was found.`,
      "list the blocks with omega memory block list, or pass the block id.",
      "input"
    ), { code: "block-not-found", command });
  }
  const shown = matches.filter((_, index) => index < 3).map((block) => memoryBlockShortId(block.id)).join(", ");
  return emitMemoryCliRefusal(io, args, memoryCliRefusal(
    "MEMORY_BLOCK_LABEL_AMBIGUOUS",
    `block not ${verb}: ${matches.length} blocks are labelled ${name}${where}.`,
    `narrow it with --workspace-id or --scope, or pass one id, such as ${shown}.`,
    "input"
  ), { code: "block-label-ambiguous", command, matches: matches.length });
}
// `omega memory erase` (one set erase of a user's records); appended so no line above moves (the command loads on use, so `omega memory --help` loads no erase code).
import { MEMORY_ERASE_HELP_NOTE, MEMORY_ERASE_USAGE } from "./memory-erase-usage.js";
// (S8): `omega memory block delete`, appended so no line above moves. The selector is block update's (a full or short
// id, or --label with --workspace-id / --scope); the erase is verifiablyEraseMemoryBlock, with one receipt line and the receipt JSON.
import { MEMORY_BLOCK_DELETE_HELP_NOTE, MEMORY_BLOCK_DELETE_USAGE } from "./memory-block-delete-usage.js";
import { eraseMemoryBlockWithReceipt, summarizeMemoryBlockErasure, writeMemoryBlockReceipt } from "./memory-block-erasure.js";

/** Exit code of a block delete whose receipt reads verified=false: a result, not a refusal (the code `omega memory erase` uses). */
const MEMORY_BLOCK_DELETE_EXIT_UNVERIFIED = 3;
const MEMORY_BLOCK_DELETE_VALUE_FLAGS = [...MEMORY_BLOCK_UPDATE_VALUE_FLAGS, "--receipt-out", "--reason", "--requested-by"] as const;

async function memoryBlockDelete(args: string[], io: MemoryCommandIo): Promise<number> {
  const target = await memoryBlockUpdateTarget(args, io, firstPositionalArg(args, MEMORY_BLOCK_DELETE_VALUE_FLAGS) ?? valueAfter(args, "--id"), "erased");
  if (typeof target === "number") return target;
  if (target.id === undefined) throw new Error(`Usage: ${MEMORY_BLOCK_DELETE_USAGE}`);
  const store = memoryStoreFromArgs(args);
  const block = (await store.listBlocks({ ids: [target.id] })).find((candidate) => candidate.id === target.id);
  if (block === undefined) {
    // The same answer as an absent label: no line says whether the id exists in another workspace.
    return emitMemoryCliRefusal(io, args, memoryCliRefusal(
      "MEMORY_BLOCK_NOT_FOUND",
      "block not erased: no block with that id was found.",
      "list the blocks with omega memory block list, or pass the block id.",
      "input"
    ), { code: "block-not-found", command: "memory block delete" });
  }
  const reason = valueAfter(args, "--reason");
  const requestedBy = valueAfter(args, "--requested-by");
  const receipt = await eraseMemoryBlockWithReceipt(store, block, { ...(reason !== undefined ? { reason } : {}), ...(requestedBy !== undefined ? { requestedBy } : {}) });
  const receiptOut = valueAfter(args, "--receipt-out");
  if (receiptOut !== undefined) await writeMemoryBlockReceipt(receiptOut, receipt);
  output(io, args, { store: storePathFromArgs(args), receipt, ...(receiptOut !== undefined ? { receiptOut } : {}) },
    [summarizeMemoryBlockErasure(receipt, block), ...(receiptOut !== undefined ? [`receipt written to ${receiptOut}`] : [])]);
  return receipt.verified ? 0 : MEMORY_BLOCK_DELETE_EXIT_UNVERIFIED;
}

/**
 * the one human line `omega memory list` prints when a filter matches nothing, `0 records (workspace dana, session s1)
 * in chat-memory.json`, so an empty selection is not an empty screen. It names the filters given (each value scrubbed: secret shapes
 * masked, control characters removed) and the store's file name. With no filter there is no line (the all-tenants line is shown);
 * `--json` stays the empty list.
 */
function memoryListEmptyLine(args: string[]): string[] {
  const named: Array<readonly [string, string | undefined]> = [
    ["owner", ownerIdFromArgs(args)], ["org", valueAfter(args, "--org-id")], ["workspace", valueAfter(args, "--workspace-id")],
    ["agent", valueAfter(args, "--agent-id")], ["session", valueAfter(args, "--session-id")], ["scope", scopeOptionalFromArgs(args)],
    ["kind", kindsFromArgs(args).join(",") || undefined], ["tag", tagsFromArgs(args).join(",") || undefined]
  ];
  const words = named.filter(([, value]) => value !== undefined).map(([label, value]) => `${label} ${value!}`).join(", ");
  const scrubbed = maskEchoedValue(words.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ""));
  return words === "" ? [] : [`0 records (${scrubbed}) in ${maskEchoedValue(path.basename(storePathFromArgs(args)))}`];
}

/**
 * `omega memory list` and `omega memory search` take the names `omega chat` uses: `--user <id>` reads as
 * `--owner-id` and `--project <id>` as `--workspace-id`. One field given two different values, under one name or two
 * (`--user lee --owner-id dana`), is refused, as `omega memory erase` refuses it; the same value twice is read once. With
 * `--tenancy multi-tenant` the tenancy gate gives that refusal (memoryReadTenancyFromArgs).
 * Returns the arguments with each alias spelled as the flag it names, or the refusal.
 */
const MEMORY_READ_SELECTOR_FIELDS: ReadonlyArray<readonly string[]> = [["--user", "--owner-id", "--user-id"], ["--project", "--workspace-id"]];
const MEMORY_READ_SELECTOR_ALIASES = new Map<string, string>([["--user", "--owner-id"], ["--project", "--workspace-id"]]);
function memoryReadSelectors(args: readonly string[]): { readonly args: string[] } | { readonly refusal: MemoryCliRefusal } {
  const end = args.indexOf("--"), flags = end === -1 ? [...args] : args.slice(0, end), rest = end === -1 ? [] : args.slice(end);
  // With --tenancy multi-tenant the tenancy gate refuses two ids for one tenant, in its own words, on the spelled-out flags.
  const multiTenant = flags.some((token, index) => token === "--tenancy" && flags[index + 1] === "multi-tenant");
  for (const field of multiTenant ? [] : MEMORY_READ_SELECTOR_FIELDS) {
    const given = new Set<string>();
    flags.forEach((token, index) => {
      const value = flags[index + 1];
      if (field.includes(token) && value !== undefined && !value.startsWith("--")) given.add(value);
    });
    if (given.size > 1) {
      return { refusal: memoryCliRefusal("MEMORY_SELECTOR_CONFLICT", `${field.join(" / ")} is given ${given.size} different values. Nothing was read.`, "Give each selector once, such as --user <id> --project <id>.", "input") };
    }
  }
  return { args: [...flags.map((token) => MEMORY_READ_SELECTOR_ALIASES.get(token) ?? token), ...rest] };
}

/** Prints a selector refusal (stderr: the cause, then `Next:`; `--json`: `{ refusal }` on stdout) and returns 2, a usage refusal. */
function refuseMemoryReadSelectors(io: MemoryCommandIo, args: readonly string[], refusal: MemoryCliRefusal): number {
  if (args.includes("--json")) io.stdout.write(`${JSON.stringify({ refusal }, null, 2)}\n`);
  else process.stderr.write(`${refusal.cause}\nNext: ${refusal.next}\n`);
  return 2;
}

/** the one line `omega memory search` prints for an empty result, naming the selection it read and the store file. */
function memorySearchEmptyLine(args: string[]): string[] {
  const named: Array<readonly [string, string | undefined]> = [
    ["owner", ownerIdFromArgs(args)], ["org", valueAfter(args, "--org-id")], ["workspace", valueAfter(args, "--workspace-id")],
    ["agent", valueAfter(args, "--agent-id")], ["session", valueAfter(args, "--session-id")], ["scope", flagList(args, "--scope", "--scopes").join(",") || undefined],
    ["kind", kindsFromArgs(args).join(",") || undefined], ["tag", tagsFromArgs(args).join(",") || undefined]
  ];
  const words = named.filter(([, value]) => value !== undefined).map(([label, value]) => `${label} ${value!}`).join(", ");
  const scrubbed = maskEchoedValue(words.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ""));
  const file = maskEchoedValue(path.basename(storePathFromArgs(args)));
  return [words === "" ? `0 results in ${file}` : `0 results (${scrubbed}) in ${file}`];
}

/**
 * the exit status of `omega memory delete <id> --erase` (alias `--verify`), read from its receipt as
 * `omega memory erase` reads its own: 0 when the receipt reads verified=true, an id that is already gone included
 * (re-running the command re-checks or rewrites a receipt); 3 when the record was erased and the receipt reads
 * verified=false (a copy or a link left: a result to act on, not a refusal); 1 when nothing was erased and the
 * receipt is not verified (a tenant view kept or refused the record, or the store file is hard-linked).
 */
function memoryDeleteEraseExitCode(receipt: Pick<Awaited<ReturnType<typeof verifiablyDeleteMemory>>, "deleted" | "verified">): number {
  if (receipt.verified) return 0;
  return receipt.deleted ? 3 : 1;
}

import { ownField } from "./own-fields.js";
import { memoryEraseRecordKind } from "./memory-erase-command.js";

/**
 * The suffix a human-readable `omega memory search` row ends with, so a stored chat turn does not read as a stored fact:
 * " (user turn)" or " (assistant reply)" from `metadata.turnRole`; " (chat turn)" for a chat turn whose role was not
 * recorded, by the recogniser `omega memory erase` counts kinds with (`memoryEraseRecordKind`: a turn checkpoint with
 * `metadata.checkpointSource`, or a runtime turn written with echo demotion off); "" for every other record (a fact, a
 * summary, a record put by hand). `--json` rows carry no suffix.
 *
 * `metadata` is read with `ownField`, so a value only `Object.prototype` holds is absent (an own getter on the record runs
 * once). `turnRole` counts only as an own data property of `metadata`: an accessor is not called and an inherited value is
 * ignored. The chat-turn check reads a null-prototype copy of the record's own data fields, so a field `Object.prototype`
 * holds does not make a record a chat turn.
 */
function memorySearchTurnLabel(record: MemoryRecord): string {
  const metadata = ownField(record, "metadata");
  const fields = metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) ? ownDataFields(metadata) : ownDataFields({});
  if (fields["turnRole"] === "user") return " (user turn)";
  if (fields["turnRole"] === "assistant") return " (assistant reply)";
  const shape = Object.assign(Object.create(null) as Record<string, unknown>, { scope: ownField(record, "scope"), tags: ownField(record, "tags"), metadata: fields });
  return memoryEraseRecordKind(shape as unknown as MemoryRecord) === "chat-turn" ? " (chat turn)" : "";
}

/** `value`'s own data properties in a null-prototype object: an accessor is not called and an inherited field is absent. */
function ownDataFields(value: object): Readonly<Record<string, unknown>> {
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && Object.hasOwn(descriptor, "value")) copy[key] = descriptor.value;
  }
  return copy;
}

// (Console memory step 10): `omega memory list` marks a corrected fact with the record that replaces it. Appended so no line above moves.
import { memorySupersessionMarks, type MemorySupersessionMark } from "@omega/memory/machinery";
/** ` (replaced by <id>)` after a record a later record of its tenant corrects (memorySupersessionMarks); empty otherwise. */
function replacedByText(mark: MemorySupersessionMark | undefined): string {
  return mark?.supersededBy === undefined ? "" : ` (replaced by ${maskEchoedValue(mark.supersededBy)})`;
}
/**
 * Whether a snapshot replay recalled any memory: a record, or a block other than the agent's own working memory.
 * A working-memory block is not evidence of reach: it is pinned for whatever tenant the replay names, named or not.
 * The answer-policy text never decides it either; a pack that only carries that text recalled nothing.
 */
function replayRecalledAnyMemory(pack: { readonly entries: readonly unknown[]; readonly blocks: readonly { readonly workingMemory?: true }[] }): boolean {
  return pack.entries.length > 0 || pack.blocks.some((entry) => entry.workingMemory !== true);
}

/**
 * Store a memory record for `omega memory put` and report whether deduplication returned an already-stored record.
 */
async function putMemoryRecordForCli(
  store: FileMemoryStore,
  recordInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
  deduplicate: boolean
): Promise<{ readonly record: MemoryRecord; readonly deduplicated: boolean }> {
  const existingIds = deduplicate ? new Set((await store.list()).map((item) => item.id)) : undefined;
  const record = await store.put(recordInput, { deduplicate }).catch(withCliWriteGateHint);
  return { record, deduplicated: existingIds !== undefined && existingIds.has(record.id) };
}

/**
 * Resolve a full or printed short block id (`memblock_<8 hex>` or bare `<8 hex>`) against the store.
 * Returns the full id when unambiguous, throws on ambiguity, and falls back to `given` when 0 blocks match
 * so callers preserve their existing not-found error or structured refusal.
 */
async function resolveMemoryBlockId(store: FileMemoryStore, given: string): Promise<string> {
  const exact = (await store.listBlocks({ ids: [given] })).find((block) => block.id === given);
  if (exact !== undefined) return exact.id;
  const prefix = /^memblock_[0-9a-f]{8}$/u.test(given)
    ? `${given}-`
    : /^[0-9a-f]{8}$/u.test(given)
      ? `memblock_${given}-`
      : undefined;
  if (prefix === undefined) return given;
  const matches = (await store.listBlocks()).filter((block) => block.id.startsWith(prefix));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) {
    const shown = matches.slice(0, 3).map((block) => block.id).join(", ");
    throw new Error(`Ambiguous memory block id "${given}": matches ${matches.length} blocks (${shown}). Pass the full block id.`);
  }
  return given;
}

/**
 * Validate that both endpoints of a memory link exist as memory records or memory blocks in the store
 * (widening unambiguous short block ids first) before persisting the link.
 */
async function validateMemoryLinkCreateInput(
  store: FileMemoryStore,
  input: Mutable<MemoryLinkCreateInput>
): Promise<MemoryLinkCreateInput> {
  const sourceId = await resolveMemoryBlockId(store, input.sourceId);
  const targetId = await resolveMemoryBlockId(store, input.targetId);
  const [records, blocks] = await Promise.all([store.list(), store.listBlocks()]);
  const knownIds = new Set<string>([...records.map((record) => record.id), ...blocks.map((block) => block.id)]);
  const missingSource = !knownIds.has(sourceId);
  const missingTarget = !knownIds.has(targetId);
  if (missingSource && missingTarget) {
    throw new Error(`Memory link source (${sourceId}) and target (${targetId}) not found.`);
  }
  if (missingSource) {
    throw new Error(`Memory link source not found: ${sourceId}`);
  }
  if (missingTarget) {
    throw new Error(`Memory link target not found: ${targetId}`);
  }
  return { ...input, sourceId, targetId };
}
