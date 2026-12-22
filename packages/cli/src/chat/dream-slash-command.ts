import {
  DreamingEngine,
  DreamScheduler,
  type DreamReceipt,
  type MemoryStore
} from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js"; import { memoryFileRefusal } from "../memory-file-problem.js";

export interface DreamSlashCommandInput {
  readonly memory: MemoryStore;
  readonly json: boolean;
  readonly io: ChatCommandIo;
  readonly stateDir?: string;
  /** Optional callback invoked after a completed (non-dry-run) dream cycle for Living Memory & TrajectDB synergy. */
  readonly onDreamComplete?: (receipt: DreamReceipt) => void | Promise<void>;
}

function renderDreamSummary(receipt: DreamReceipt): string {
  const m = receipt.metrics;
  const header = receipt.dryRun
    ? `Dream preview (${receipt.dreamId}) — zero mutations:`
    : `Dream cycle complete (${receipt.dreamId}):`;
  const lines = [
    header,
    `  Episodes merged:     ${m.episodesMerged} -> ${m.abstractionsCreated} semantic abstractions`,
    `  Conflicts resolved:  ${m.conflictsResolved} (${m.conflictsFlagged} flagged for review, ${m.echoesDemoted} echoes demoted)`,
    `  Lessons synthesized: ${m.lessonsSynthesized}`,
    `  Noise pruned:        ${m.recordsPruned} (${m.tokensReclaimed} tokens reclaimed)`,
    `  Cost:                $${m.costUsd.toFixed(6)} (${m.tokensUsed} tokens)`
  ];
  if (receipt.reversible) {
    lines.push(`  Undo anytime:        /dream rollback ${receipt.dreamId}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * TUI & line-mode `/dream` slash command:
 *   /dream              -> run a 4-phase dream cycle
 *   /dream --dry-run    -> preview all 4 phases with zero mutations
 *   /dream preview      -> alias for --dry-run
 *   /dream status       -> show scheduler + last dream summary
 *   /dream history      -> list recent dream receipts
 *   /dream rollback <id> -> restore pre-dream snapshot
 */
export function createDreamSlashCommand<Ctx>(input: DreamSlashCommandInput): ChatSlashCommand<Ctx> {
  const engine = new DreamingEngine({
    store: input.memory,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {})
  });
  const scheduler = new DreamScheduler({ engine });

  // A dream and its rollback write files of their own beside the store, so a file that is not used is refused before either starts.
  const requireMemory = (use: "read" | "write"): void => { const refusal = memoryFileRefusal(input.memory, use); if (refusal !== undefined) throw refusal; };
  return {
    name: "/dream",
    summary: "run or preview a 4-phase memory sleep consolidation cycle (/dream [--dry-run|status|history|rollback <id>])",
    acceptsArgs: true,
    source: "builtin",
    run: async (line: string) => {
      const tokens = line.trim().split(/\s+/).slice(1);
      const inlineJson = input.json || tokens.includes("--json");
      const cleanTokens = tokens.filter((t) => t !== "--json");
      const sub = cleanTokens[0]?.toLowerCase();

      if (sub === "status") {
        if (cleanTokens.length > 1) {
          writeOut(
            input.io,
            inlineJson
              ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), usage: "/dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]" } })}\n`
              : `Command not run: /dream status takes no extra arguments. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]\n`
          );
          return;
        }
        await scheduler.loadConfig();
        const status = await scheduler.status();
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify(status, null, 2)}\n`);
        } else {
          const s = status.schedule;
          writeOut(
            input.io,
            `Memory Dreaming: ${status.running ? "running" : "idle"} | schedule ${s.enabled ? `on (${s.cron})` : "off"} | ${status.totalDreams} cycle(s)\n`
          );
        }
        return;
      }

      if (sub === "history") {
        if (cleanTokens.length > 1) {
          writeOut(
            input.io,
            inlineJson
              ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), usage: "/dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]" } })}\n`
              : `Command not run: /dream history takes no extra arguments. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]\n`
          );
          return;
        }
        const items = await engine.history({ limit: 10, includeUndo: false });
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({ items, total: items.length }, null, 2)}\n`);
        } else if (items.length === 0) {
          writeOut(input.io, "No dream cycles yet. Run `/dream --dry-run` to preview.\n");
        } else {
          const lines = ["Recent dream cycles:"];
          for (const item of items) {
            lines.push(
              `  ${item.dreamId} [${item.status}] merged=${item.metrics.episodesMerged} conflicts=${item.metrics.conflictsResolved} lessons=${item.metrics.lessonsSynthesized} pruned=${item.metrics.recordsPruned}`
            );
          }
          writeOut(input.io, `${lines.join("\n")}\n`);
        }
        return;
      }

      if (sub === "rollback") {
        const dreamId = cleanTokens[1];
        if (!dreamId || cleanTokens.length > 2) {
          writeOut(
            input.io,
            inlineJson
              ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), usage: "/dream rollback <dreamId>" } })}\n`
              : "Usage: /dream rollback <dreamId>\n"
          );
          return;
        }
        requireMemory("write"); const result = await engine.rollbackDreamCycle(dreamId);
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify(result, null, 2)}\n`);
        } else {
          writeOut(
            input.io,
            `Rolled back dream ${result.dreamId} (restored ${result.restoredRecordCount} records, byte-exact=${result.byteExact}).\n`
          );
        }
        return;
      }

      // SC-006 — validate all remaining arguments before running a live dream cycle so an unrecognized
      // token like `/dream totally-bogus-arg` is rejected cleanly instead of mutating state.
      let dryRun = false;
      let maxCostUsd: number | undefined;
      for (let i = 0; i < cleanTokens.length; i += 1) {
        const tok = cleanTokens[i]!;
        const lower = tok.toLowerCase();
        if (lower === "--dry-run" || (i === 0 && lower === "preview")) {
          dryRun = true;
          continue;
        }
        if (lower === "--max-cost") {
          const nextTok = cleanTokens[i + 1];
          const parsed = nextTok !== undefined ? Number(nextTok) : Number.NaN;
          if (!Number.isFinite(parsed) || parsed < 0) {
            writeOut(
              input.io,
              inlineJson
                ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), detail: "--max-cost expects a non-negative number" } })}\n`
                : "Command not run: /dream --max-cost expects a non-negative number. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]\n"
            );
            return;
          }
          maxCostUsd = parsed;
          i += 1;
          continue;
        }
        if (lower.startsWith("--max-cost=")) {
          const parsed = Number(tok.slice("--max-cost=".length));
          if (!Number.isFinite(parsed) || parsed < 0) {
            writeOut(
              input.io,
              inlineJson
                ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), detail: "--max-cost expects a non-negative number" } })}\n`
                : "Command not run: /dream --max-cost expects a non-negative number. Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]\n"
            );
            return;
          }
          maxCostUsd = parsed;
          continue;
        }
        writeOut(
          input.io,
          inlineJson
            ? `${JSON.stringify({ commandError: { token: "/dream", reason: "invalid-arguments", args: cleanTokens.join(" "), detail: `unrecognized argument "${tok}"`, usage: "/dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]" } })}\n`
            : `Command not run: /dream does not recognize "${tok}". Usage: /dream [--dry-run|preview|status|history|rollback <id>] [--max-cost <usd>] [--json]\n`
        );
        return;
      }

      requireMemory(dryRun ? "read" : "write"); const receipt = await engine.runDreamCycle({
        dryRun,
        trigger: "tui",
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {})
      });
      if (!dryRun && input.onDreamComplete !== undefined) {
        try {
          await input.onDreamComplete(receipt);
        } catch {
          // Dream telemetry hook is best-effort and must never break /dream output.
        }
      }
      const { undo: _undo, ...printable } = receipt;
      if (inlineJson) {
        writeOut(input.io, `${JSON.stringify(printable, null, 2)}\n`);
      } else {
        writeOut(input.io, renderDreamSummary(receipt));
      }
    }
  };
}
