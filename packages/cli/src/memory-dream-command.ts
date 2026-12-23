import {
  DreamingEngine,
  DreamScheduler,
  parseDreamDurationMs,
  type DreamReceipt,
  type DreamRollbackResult,
  type DreamStatus,
  type MemoryScope
} from "@omega/core";
import {
  MEMORY_DREAM_HISTORY_USAGE,
  MEMORY_DREAM_ROLLBACK_USAGE,
  MEMORY_DREAM_RUN_USAGE,
  MEMORY_DREAM_SCHEDULE_USAGE,
  MEMORY_DREAM_STATUS_USAGE
} from "./memory-dream-usage.js";
import { openMemoryFile, requireWritableMemory } from "./project-memory-store.js";

const DEFAULT_MEMORY_STORE = ".omega/memory.json";
const VALID_SCOPES = new Set<MemoryScope>(["global", "org", "workspace", "agent", "user", "session"]);

export interface MemoryDreamCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === flag) return args[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function storePathOf(args: readonly string[]): string {
  return flagValue(args, "--store") ?? DEFAULT_MEMORY_STORE;
}

function parseOptionalNumber(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative finite number (received "${raw}").`);
  }
  return parsed;
}

function formatReceiptSummary(receipt: DreamReceipt): string {
  const m = receipt.metrics;
  const lines = [
    `Dream cycle ${receipt.dreamId} [${receipt.status}${receipt.dryRun ? " preview" : ""}]`,
    `  Records:  ${m.beforeRecordCount} -> ${m.afterRecordCount} (tokens ${m.beforeTokenEstimate} -> ${m.afterTokenEstimate})`,
    `  Phase 1:  ${m.episodesMerged} episodes merged -> ${m.abstractionsCreated} semantic abstractions`,
    `  Phase 2:  ${m.conflictsResolved} conflicts resolved, ${m.conflictsFlagged} flagged, ${m.echoesDemoted} echoes demoted`,
    `  Phase 3:  ${m.lessonsSynthesized} cross-session lessons synthesized`,
    `  Phase 4:  ${m.recordsPruned} pruned (decay=${m.decayedEvicted}, expired=${m.expiredPurged}), ${m.tokensReclaimed} tokens reclaimed`,
    `  Budget:   $${m.costUsd.toFixed(6)} / $${receipt.budget.maxCostUsd.toFixed(4)} (${m.tokensUsed} / ${receipt.budget.maxTokens} tokens${receipt.budget.exhausted ? ", CAPPED" : ""})`
  ];
  if (receipt.reversible) {
    lines.push(`  Rollback: omega memory dream rollback ${receipt.dreamId}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatStatusSummary(status: DreamStatus): string {
  const s = status.schedule;
  const lines = [
    `Omega Memory Dreaming Status`,
    `  Active:    ${status.running ? `running (${status.activeDreamId ?? "active"})` : "idle"}`,
    `  Schedule:  ${s.enabled ? "enabled" : "disabled"} (cron="${s.cron}", idleAfter=${Math.round(s.idleAfterMs / 60_000)}m, maxCost=$${s.maxCostUsd})`,
    ...(status.nextCronRunAt !== undefined ? [`  Next run:  ${status.nextCronRunAt}`] : []),
    `  History:   ${status.totalDreams} dream cycle(s)`
  ];
  if (status.lastReceipt !== undefined) {
    const lr = status.lastReceipt;
    lines.push(
      `  Last run:  ${lr.dreamId} (${lr.status}) at ${lr.finishedAt} — merged=${lr.metrics.episodesMerged}, conflicts=${lr.metrics.conflictsResolved}, lessons=${lr.metrics.lessonsSynthesized}, pruned=${lr.metrics.recordsPruned}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatHistorySummary(items: readonly DreamReceipt[]): string {
  if (items.length === 0) {
    return "No dream cycles recorded yet. Run `omega memory dream run --dry-run` to preview.\n";
  }
  const lines = ["Dream History (newest first):"];
  for (const r of items) {
    const m = r.metrics;
    lines.push(
      `  ${r.dreamId}  [${r.status}]  ${r.finishedAt}  merged=${m.episodesMerged} conflicts=${m.conflictsResolved} lessons=${m.lessonsSynthesized} pruned=${m.recordsPruned} reclaimed=${m.tokensReclaimed}tok cost=$${m.costUsd.toFixed(5)}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatRollbackSummary(res: DreamRollbackResult): string {
  return [
    `Rolled back dream cycle ${res.dreamId}`,
    `  Restored records: ${res.restoredRecordCount}`,
    `  Byte-exact:       ${res.byteExact ? "yes" : "no"}`,
    `  State SHA-256:    ${res.actualStateSha256}`
  ].join("\n") + "\n";
}

function printDreamHelp(io: MemoryDreamCommandIo): void {
  io.stdout.write(`omega memory dream — governed 4-phase sleep consolidation

Commands:
  ${MEMORY_DREAM_RUN_USAGE}
  ${MEMORY_DREAM_SCHEDULE_USAGE}
  ${MEMORY_DREAM_STATUS_USAGE}
  ${MEMORY_DREAM_HISTORY_USAGE}
  ${MEMORY_DREAM_ROLLBACK_USAGE}
`);
}

export async function memoryDreamCommand(
  args: string[],
  io: MemoryDreamCommandIo = { stdout: process.stdout }
): Promise<number> {
  const subcommand = args[0];
  const rest = args.slice(1);
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printDreamHelp(io);
    return 0;
  }

  const json = rest.includes("--json");
  const storePath = storePathOf(rest);
  const store = openMemoryFile(storePath);
  const engine = new DreamingEngine({ store, storeFilePath: storePath });
  const scheduler = new DreamScheduler({ engine });
  await scheduler.loadConfig();

  if (subcommand === "run") {
    const dryRun = rest.includes("--dry-run"); if (!dryRun) requireWritableMemory(store);
    const maxCostUsd = parseOptionalNumber(flagValue(rest, "--max-cost"), "--max-cost");
    const maxTokens = parseOptionalNumber(flagValue(rest, "--max-tokens"), "--max-tokens");
    const rawScope = flagValue(rest, "--scope");
    let scope: MemoryScope | undefined;
    if (rawScope !== undefined) {
      if (!VALID_SCOPES.has(rawScope as MemoryScope)) {
        throw new Error(`Invalid --scope "${rawScope}". Expected one of: ${[...VALID_SCOPES].join(", ")}.`);
      }
      scope = rawScope as MemoryScope;
    }

    const receipt = await engine.runDreamCycle({
      dryRun,
      trigger: "cli",
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(scope !== undefined ? { scope } : {})
    });
    const { undo: _undo, ...printable } = receipt;
    if (json) {
      io.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
    } else {
      io.stdout.write(formatReceiptSummary(receipt));
    }
    return 0;
  }

  if (subcommand === "schedule") {
    const cron = flagValue(rest, "--cron");
    const rawIdle = flagValue(rest, "--idle-after");
    const idleAfterMs = rawIdle !== undefined ? parseDreamDurationMs(rawIdle) : undefined;
    const maxCostUsd = parseOptionalNumber(flagValue(rest, "--max-cost"), "--max-cost");
    const maxTokens = parseOptionalNumber(flagValue(rest, "--max-tokens"), "--max-tokens");
    const enableFlag = rest.includes("--enable");
    const disableFlag = rest.includes("--disable");
    if (enableFlag && disableFlag) {
      throw new Error("Pass either --enable or --disable, not both.");
    }
    const enabled =
      enableFlag ? true : disableFlag ? false : cron !== undefined || idleAfterMs !== undefined ? true : undefined;

    const config = await scheduler.configure({
      ...(enabled !== undefined ? { enabled } : {}),
      ...(cron !== undefined ? { cron } : {}),
      ...(idleAfterMs !== undefined ? { idleAfterMs } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {})
    });
    const status = await scheduler.status();
    if (json) {
      io.stdout.write(`${JSON.stringify({ schedule: config, status }, null, 2)}\n`);
    } else {
      io.stdout.write(formatStatusSummary(status));
    }
    return 0;
  }

  if (subcommand === "status") {
    const status = await scheduler.status();
    if (json) {
      io.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    } else {
      io.stdout.write(formatStatusSummary(status));
    }
    return 0;
  }

  if (subcommand === "history") {
    const limit = parseOptionalNumber(flagValue(rest, "--limit"), "--limit") ?? 20;
    const items = await engine.history({ limit, includeUndo: false });
    if (json) {
      io.stdout.write(`${JSON.stringify({ items, total: items.length }, null, 2)}\n`);
    } else {
      io.stdout.write(formatHistorySummary(items));
    }
    return 0;
  }

  if (subcommand === "rollback") {
    const dreamId = rest.find((arg) => !arg.startsWith("-"));
    if (!dreamId) {
      throw new Error(`Missing <dreamId>. Usage: ${MEMORY_DREAM_ROLLBACK_USAGE}`);
    }
    requireWritableMemory(store); const result = await engine.rollbackDreamCycle(dreamId);
    if (json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatRollbackSummary(result));
    }
    return 0;
  }

  throw new Error(`Unknown memory dream subcommand: ${subcommand}. Expected one of: run, schedule, status, history, rollback.`);
}
