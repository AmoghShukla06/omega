import type { Message } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { regExpTest } from "../own-fields.js";
import type {
  RewindCheckpointStore,
  RewindDiffSummary,
  RewindRestoreResult
} from "./rewind-checkpoints.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const REWIND_PROTOCOL = "omega-chat-rewind/v0";
const POSITIVE_INT_PATTERN = /^\d+$/u;

export type RewindMode = "conversation" | "files" | "both";

export interface RewindResult {
  readonly removedTurns: number;
  readonly removedMessages: number;
  readonly remainingMessages: number;
}

export interface RewindUndoResult {
  readonly restoredTurns: number;
  readonly restoredMessages: number;
  readonly totalMessages: number;
}

export interface RewindSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getHistory: () => Message[];
  readonly beforeRewind?: (history: readonly Message[], count: number) => Promise<boolean> | boolean;
  readonly undoRewind?: () => Promise<RewindUndoResult | undefined>;
  readonly afterRewindUndo?: (result: RewindUndoResult) => Promise<void> | void;
  readonly afterRewind: (result: RewindResult) => Promise<void>;
  /** Called after workspace files are restored from a checkpoint (e.g. `--files` or `--both`), so edit undo stacks can drop stale diffs. */
  readonly afterFilesRestored?: (result: { readonly turns: number; readonly mode: RewindMode }) => Promise<void> | void;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly checkpointStore?: RewindCheckpointStore;
  readonly workspaceRoot?: string;
  /**
   * Asks the operator to approve a file restore. Falls back to `io.confirm`. When neither exists the
   * restore is refused unless `--yes` was given (fail-closed).
   */
  readonly confirmRestore?: (request: ChatConfirmRequest) => Promise<boolean>;
}

type ParsedRewindArgs =
  | {
      readonly ok: true;
      readonly count: number;
      readonly json: boolean;
      readonly mode: RewindMode | undefined;
      readonly dryRun: boolean;
      readonly yes: boolean;
      readonly undo: boolean;
      readonly extended: boolean;
    }
  | {
      readonly ok: false;
      readonly token: string;
      readonly args: string;
      readonly json: boolean;
    };

export function createRewindSlashCommand<Ctx>(input: RewindSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/rewind",
    aliases: ["/checkpoint"],
    summary: "rewind recent conversation turns (files untouched by default) - /rewind [turns] [--conversation|--files|--both] [--dry-run]; --files/--both preview and confirm, /redo re-applies",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/rewind", "/checkpoint"].includes(slashToken(line)),
    run: async (line) => {
      const parsed = parseRewindArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatRewindArgumentError(parsed.token, parsed.args, parsed.json));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow = workflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(workflowReceipt)
        : undefined;

      if (parsed.undo) {
        const restored = await input.undoRewind?.();
        if (restored !== undefined) {
          await input.afterRewindUndo?.(restored);
        }
        writeOut(input.io, formatRewindUndoReceipt(restored, parsed.json));
        return;
      }

      const store = input.checkpointStore;
      const hasCheckpoints = store !== undefined && store.listCheckpoints().length > 0;
      const rewindWithBackup = async (): Promise<RewindResult> => {
        const preview = previewRewindConversation(input.getHistory(), parsed.count);
        if (preview.removedTurns > 0) {
          const backedUp = await input.beforeRewind?.([...input.getHistory()], parsed.count);
          if (backedUp === false) {
            return { removedTurns: 0, removedMessages: 0, remainingMessages: input.getHistory().length };
          }
        }
        return rewindConversation(input.getHistory(), parsed.count);
      };

      // Bare `/rewind [n]` (no explicit --files or --both) MUST NEVER silently mutate workspace files.
      // Default to conversation-only on bare `/rewind` while keeping `--dry-run` able to preview
      // file checkpoints when explicitly requested with `--files` / `--both`.
      if (!parsed.extended && !hasCheckpoints) {
        const result = await rewindWithBackup();
        if (result.removedTurns > 0) {
          store?.dropRecentTurns(result.removedTurns);
        }
        await input.afterRewind(result);
        writeOut(input.io, formatLegacyRewindReceipt(result, parsed.json, workflow, input.undoRewind !== undefined));
        return;
      }

      const effectiveMode: RewindMode = parsed.mode !== undefined
        ? parsed.mode
        : "conversation";

      if (parsed.dryRun) {
        const history = input.getHistory();
        const convPreview: RewindResult = effectiveMode === "files"
          ? { removedTurns: 0, removedMessages: 0, remainingMessages: history.length }
          : previewRewindConversation(history, parsed.count);
        const filePreview: RewindRestoreResult | undefined = effectiveMode === "conversation"
          ? undefined
          : store !== undefined
            ? await store.previewRewind(parsed.count)
            : { applied: false, dryRun: true, reason: "no-checkpoints" };
        writeOut(input.io, formatExtendedRewindReceipt({
          mode: effectiveMode,
          dryRun: true,
          conversation: convPreview,
          ...(filePreview !== undefined ? { files: filePreview } : {}),
          json: parsed.json,
          ...(workflow !== undefined ? { workflow, workflowCleared: false } : {})
        }));
        return;
      }

      if (effectiveMode === "conversation") {
        const result = await rewindWithBackup();
        if (result.removedTurns > 0) {
          store?.dropRecentTurns(result.removedTurns);
        }
        await input.afterRewind(result);
        writeOut(input.io, formatExtendedRewindReceipt({
          mode: "conversation",
          dryRun: false,
          conversation: result,
          json: parsed.json,
          ...(workflow !== undefined ? { workflow, workflowCleared: true } : {})
        }));
        return;
      }

      if (effectiveMode === "files") {
        const history = input.getHistory();
        if (!(await approveFileRestore(input, parsed, "files"))) return;
        const fileResult: RewindRestoreResult = store !== undefined
          ? await store.restoreRewind(parsed.count, { dryRun: false, trimTurns: false })
          : { applied: false, dryRun: false, reason: "no-checkpoints" };
        if (fileResult.applied === true) {
          await input.afterFilesRestored?.({ turns: parsed.count, mode: "files" });
        }
        writeOut(input.io, formatExtendedRewindReceipt({
          mode: "files",
          dryRun: false,
          conversation: { removedTurns: 0, removedMessages: 0, remainingMessages: history.length },
          files: fileResult,
          json: parsed.json,
          ...(workflow !== undefined ? { workflow, workflowCleared: false } : {})
        }));
        return;
      }

      // effectiveMode === "both"
      if (!(await approveFileRestore(input, parsed, "both"))) return;
      const fileResult: RewindRestoreResult = store !== undefined
        ? await store.restoreRewind(parsed.count, { dryRun: false, trimTurns: true })
        : { applied: false, dryRun: false, reason: "no-checkpoints" };
      if (fileResult.reason === "confinement-error" || fileResult.reason === "error") {
        const history = input.getHistory();
        writeOut(input.io, formatExtendedRewindReceipt({
          mode: "both",
          dryRun: false,
          conversation: { removedTurns: 0, removedMessages: 0, remainingMessages: history.length },
          files: fileResult,
          json: parsed.json,
          ...(workflow !== undefined ? { workflow, workflowCleared: false } : {})
        }));
        return;
      }
      const convResult = await rewindWithBackup();
      if (fileResult.applied !== true && convResult.removedTurns > 0) {
        // Keep trailing non-file-mutating turn slots aligned with rewound conversation turns.
        store?.dropRecentTurns(convResult.removedTurns);
      }
      if (fileResult.applied === true) {
        await input.afterFilesRestored?.({ turns: Math.max(convResult.removedTurns, parsed.count), mode: "both" });
      }
      await input.afterRewind(convResult);
      writeOut(input.io, formatExtendedRewindReceipt({
        mode: "both",
        dryRun: false,
        conversation: convResult,
        files: fileResult,
        json: parsed.json,
        ...(workflow !== undefined ? { workflow, workflowCleared: true } : {})
      }));
    }
  };
}

function parseRewindArgs(line: string, globalJson: boolean): ParsedRewindArgs {
  const token = slashToken(line) || "/rewind";
  const args = line.trim().split(/\s+/).slice(1).filter((arg) => arg.length > 0);
  let json = globalJson || args.includes("--json");
  let dryRun = false;
  let yes = false;
  let mode: RewindMode | undefined;
  let count: number | undefined;
  let undo = false;

  const setMode = (next: RewindMode): boolean => {
    if (mode !== undefined && mode !== next) {
      return false;
    }
    mode = next;
    return true;
  };

  for (const arg of args) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--yes") {
      yes = true;
      continue;
    }
    if (arg === "undo" && count === undefined && mode === undefined && !dryRun && !yes) {
      undo = true;
      continue;
    }
    if (arg === "--conversation") {
      if (!setMode("conversation")) return { ok: false, token, args: args.join(" "), json };
      continue;
    }
    if (arg === "--files") {
      if (!setMode("files")) return { ok: false, token, args: args.join(" "), json };
      continue;
    }
    if (arg === "--both") {
      if (!setMode("both")) return { ok: false, token, args: args.join(" "), json };
      continue;
    }
    if (count === undefined && regExpTest(POSITIVE_INT_PATTERN, arg)) {
      const parsedCount = Number(arg);
      if (Number.isSafeInteger(parsedCount) && parsedCount > 0) {
        count = parsedCount;
        continue;
      }
    }
    return { ok: false, token, args: args.join(" "), json };
  }

  if (undo && (count !== undefined || mode !== undefined || dryRun || yes)) {
    return { ok: false, token, args: args.join(" "), json };
  }
  return {
    ok: true,
    count: count ?? 1,
    json,
    mode,
    dryRun,
    yes,
    undo,
    extended: mode !== undefined || dryRun || yes
  };
}

function previewRewindConversation(history: readonly Message[], turnsToRemove: number): RewindResult {
  let removedTurns = 0;
  let removedMessages = 0;
  let end = history.length;
  while (removedTurns < turnsToRemove && end > 0) {
    let start = end - 1;
    while (start >= 0 && history[start]?.role !== "user") {
      start -= 1;
    }
    if (start < 0) {
      break;
    }
    removedMessages += end - start;
    end = start;
    removedTurns += 1;
  }
  return { removedTurns, removedMessages, remainingMessages: end };
}

function rewindConversation(history: Message[], turnsToRemove: number): RewindResult {
  let removedTurns = 0;
  let removedMessages = 0;
  while (removedTurns < turnsToRemove && history.length > 0) {
    let start = history.length - 1;
    while (start >= 0 && history[start]?.role !== "user") {
      start -= 1;
    }
    if (start < 0) {
      break;
    }
    const count = history.length - start;
    history.splice(start, count);
    removedMessages += count;
    removedTurns += 1;
  }
  return { removedTurns, removedMessages, remainingMessages: history.length };
}

function formatRewindUndoReceipt(result: RewindUndoResult | undefined, json: boolean): string {
  const receipt = result === undefined
    ? { protocol: REWIND_PROTOCOL, status: "nothing-to-undo", modelTurn: false }
    : { protocol: REWIND_PROTOCOL, status: "restored", ...result, modelTurn: false };
  if (json) return `${JSON.stringify({ rewind: { undo: receipt } })}\n`;
  return result === undefined
    ? "\n  Nothing to undo; no conversation rewind is waiting to be restored.\n"
    : `\n  Restored ${result.restoredTurns} rewound turn(s) (${result.restoredMessages} message(s)). ${result.totalMessages} message(s) are now in the conversation.\n`;
}

function formatLegacyRewindReceipt(result: RewindResult, json: boolean, workflow?: ChatWorkflowCockpitSummary, undoAvailable = false): string {
  if (workflow === undefined) {
    if (json) {
      return `${JSON.stringify({ rewind: { protocol: REWIND_PROTOCOL, ...result, ...(undoAvailable && result.removedTurns > 0 ? { undo: "/rewind undo" } : {}), modelTurn: false } })}\n`;
    }
    if (result.removedTurns === 0) {
      return "\n  Nothing to rewind; the conversation context is already empty.\n";
    }
    return `\n  Rewound ${result.removedTurns} turn(s) (${result.removedMessages} message(s)). ${result.remainingMessages} message(s) remain. File edits are unchanged; use /undo for edits.${undoAvailable ? " Use /rewind undo to restore these turns." : ""}\n`;
  }
  const receipt = {
    protocol: REWIND_PROTOCOL,
    ...result,
    modelTurn: false,
    workflow,
    workflowCleared: true
  };
  if (json) {
    return `${JSON.stringify({ rewind: receipt })}\n`;
  }
  if (result.removedTurns === 0) {
    return [
      "",
      "  Nothing to rewind; the conversation context is already empty.",
      `  Prior workflow: ${formatWorkflowCockpitSummary(workflow)}`,
      "  Workflow receipt cleared after rewind.",
      ""
    ].join("\n");
  }
  return [
    "",
    `  Rewound ${result.removedTurns} turn(s) (${result.removedMessages} message(s)). ${result.remainingMessages} message(s) remain. File edits are unchanged; use /undo for edits. Use /rewind undo to restore these turns.`,
    `  Prior workflow: ${formatWorkflowCockpitSummary(workflow)}`,
    "  Workflow receipt cleared after rewind.",
    ""
  ].join("\n");
}

interface ExtendedRewindReceiptInput {
  readonly mode: RewindMode;
  readonly dryRun: boolean;
  readonly conversation: RewindResult;
  readonly files?: RewindRestoreResult;
  readonly json: boolean;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly workflowCleared?: boolean;
}

function formatDiffLines(diff: RewindDiffSummary, includeUnified: boolean): string[] {
  const lines: string[] = [];
  const treeSuffix = diff.treeOid !== undefined ? ` (git tree ${diff.treeOid.slice(0, 12)})` : ` (${diff.backend})`;
  lines.push(`  Checkpoint: ${diff.checkpointId}${treeSuffix}`);
  if (diff.totalFilesChanged === 0) {
    lines.push("  Files: no workspace changes against checkpoint.");
  } else {
    lines.push(
      `  Files: ${diff.totalFilesChanged} changed (+${diff.linesAdded} / -${diff.linesRemoved} lines) — ` +
      `${diff.added.length} recreated, ${diff.modified.length} modified, ${diff.deleted.length} removed.`
    );
    for (const file of diff.added) {
      lines.push(`    A ${file}`);
    }
    for (const file of diff.modified) {
      lines.push(`    M ${file}`);
    }
    for (const file of diff.deleted) {
      lines.push(`    D ${file}`);
    }
  }
  if (diff.preservedUntracked.length > 0) {
    lines.push(`  Preserved pre-existing untracked files (${diff.preservedUntracked.length}): ${diff.preservedUntracked.join(", ")}`);
  }
  if (includeUnified && diff.unifiedDiff.length > 0) {
    lines.push("", "  Diff preview:");
    for (const diffLine of diff.unifiedDiff.split("\n")) {
      lines.push(`    ${diffLine}`);
    }
  }
  return lines;
}

function formatExtendedRewindReceipt(input: ExtendedRewindReceiptInput): string {
  const filesUntouched = input.mode === "conversation" || input.dryRun || input.files?.applied !== true;
  if (input.json) {
    const receipt = {
      protocol: REWIND_PROTOCOL,
      mode: input.mode,
      dryRun: input.dryRun,
      ...input.conversation,
      filesUntouched,
      modelTurn: false,
      ...(input.files !== undefined ? { files: input.files } : {}),
      ...(input.conversation.removedTurns > 0 && !input.dryRun ? { undo: "/rewind undo" } : {}),
      ...(input.files?.checkpoint !== undefined ? { checkpoint: input.files.checkpoint } : {}),
      ...(input.files?.diff !== undefined ? { diff: input.files.diff } : {}),
      ...(input.workflow !== undefined ? { workflow: input.workflow, workflowCleared: input.workflowCleared === true } : {})
    };
    return `${JSON.stringify({ rewind: receipt })}\n`;
  }

  const lines: string[] = [""];
  if (input.dryRun) {
    lines.push(`  Rewind dry run (mode: ${input.mode}; no files or conversation history modified):`);
    if (input.mode !== "files") {
      lines.push(
        input.conversation.removedTurns === 0
          ? "  Conversation: nothing to rewind (context is already empty)."
          : `  Conversation: would rewind ${input.conversation.removedTurns} turn(s) (${input.conversation.removedMessages} message(s)); ${input.conversation.remainingMessages} message(s) would remain.`
      );
    } else {
      lines.push("  Conversation: unchanged (--files).");
    }
    if (input.files !== undefined) {
      if (input.files.diff !== undefined) {
        lines.push(...formatDiffLines(input.files.diff, true));
      } else if (input.files.reason === "no-file-changes") {
        lines.push("  Files: no mutating file checkpoints recorded in that turn range.");
      } else if (input.files.reason === "confinement-error" || input.files.reason === "error") {
        lines.push(`  Files: preview failed — ${input.files.error ?? input.files.reason}`);
      } else {
        lines.push("  Files: no file checkpoints available for this session.");
      }
    }
  } else if (input.mode === "conversation") {
    lines.push(
      input.conversation.removedTurns === 0
        ? "  Nothing to rewind; the conversation context is already empty."
        : `  Rewound ${input.conversation.removedTurns} turn(s) (${input.conversation.removedMessages} message(s)). ${input.conversation.remainingMessages} message(s) remain. File edits are unchanged (--conversation); use /rewind undo to restore these turns; to also restore files, use --both (preview first with --dry-run).`
    );
  } else {
    if (input.files?.reason === "confinement-error" || input.files?.reason === "error") {
      lines.push(`  Rewind aborted: ${input.files.error ?? input.files.reason}`);
    } else if (input.mode === "files") {
      if (input.files?.applied === true && input.files.diff !== undefined) {
        lines.push("  Restored workspace files from checkpoint. Conversation history unchanged (--files).");
        lines.push(...formatDiffLines(input.files.diff, false));
      } else if (input.files?.reason === "no-file-changes") {
        lines.push("  No file changes to restore in that turn range. Conversation history unchanged (--files).");
      } else {
        lines.push("  No file checkpoints available to restore. Conversation history unchanged (--files).");
      }
    } else {
      // mode === "both"
      lines.push(
        input.conversation.removedTurns === 0
          ? "  Conversation: already empty."
          : `  Rewound ${input.conversation.removedTurns} turn(s) (${input.conversation.removedMessages} message(s)). ${input.conversation.remainingMessages} message(s) remain. Use /rewind undo to restore these turns.`
      );
      if (input.files?.applied === true && input.files.diff !== undefined) {
        lines.push("  Restored workspace files from checkpoint (--both).");
        lines.push(...formatDiffLines(input.files.diff, false));
      } else if (input.files?.reason === "no-file-changes") {
        lines.push("  Files: no file changes recorded in that turn range.");
      } else {
        lines.push("  Files: no file checkpoints available; only conversation history was rewound.");
      }
    }
  }

  if (input.workflow !== undefined) {
    lines.push(`  Prior workflow: ${formatWorkflowCockpitSummary(input.workflow)}`);
    if (input.workflowCleared === true) {
      lines.push("  Workflow receipt cleared after rewind.");
    }
  }
  lines.push("");
  return lines.join("\n");
}

function formatRewindArgumentError(token: string, args: string, json: boolean): string {
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${token} ${args}` : token,
        token,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        next: {
          help: `/help ${token.slice(1)}`,
          commandsJson: `/commands ${token.slice(1)} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} expects at most one positive whole-number turn count and optional --conversation|--files|--both, --dry-run, --yes, --json.`,
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    `  Try: ${token} 1, ${token} --files --dry-run, ${token} --both, or ${token} --json`,
    `  Search: /help ${token.slice(1)}`,
    ""
  ].join("\n");
}

/**
 * Adapts a checkpoint store's pre-restore backup to the `/redo` fallback, so a confirmed
 * `/rewind --files|--both` can be re-applied with `/redo`.
 */
export function createRewindRedoHandler(
  store: RewindCheckpointStore
): () => Promise<{ readonly restored: boolean; readonly paths?: readonly string[]; readonly error?: string }> {
  return async () => {
    if (store.redoLastRestore === undefined) return { restored: false };
    const result = await store.redoLastRestore();
    if (result.applied) {
      return { restored: true, paths: result.diff?.entries.map((entry) => entry.path) ?? [] };
    }
    return result.reason === "no-checkpoints"
      ? { restored: false }
      : { restored: false, error: result.error ?? result.reason ?? "redo failed" };
  };
}

/**
 * Previews a `--files`/`--both` restore and asks before applying it. Returns false (after writing a
 * receipt) when the operator declines or no one can be asked and `--yes` was not given.
 */
async function approveFileRestore(
  input: RewindSlashCommandInput,
  parsed: Extract<ParsedRewindArgs, { readonly ok: true }>,
  mode: "files" | "both"
): Promise<boolean> {
  const store = input.checkpointStore;
  if (store === undefined || parsed.yes) return true;
  const preview = await store.previewRewind(parsed.count);
  if (preview.diff === undefined || preview.diff.totalFilesChanged === 0) return true;
  const command = `/rewind ${parsed.count} --${mode}`;
  const untouched = mode === "both"
    ? "conversation and workspace files were not changed"
    : "workspace files were not changed";
  const confirm = input.confirmRestore ?? input.io.confirm;
  if (confirm === undefined) {
    writeOut(input.io, parsed.json
      ? `${JSON.stringify({ rewind: { protocol: "omega-chat-rewind/v0", mode, status: "needs-confirmation", filesUntouched: true, diff: preview.diff, next: { apply: `${command} --yes` } } })}\n`
      : [
          "",
          `  Rewind not applied: it would change ${preview.diff.totalFilesChanged} file(s) and no confirmation prompt is available; ${untouched}.`,
          ...formatDiffLines(preview.diff, true),
          `  To apply anyway: ${command} --yes`,
          ""
        ].join("\n"));
    return false;
  }
  const approved = await confirm({
    command,
    risk: "high",
    factor: "rewind_file_restore",
    detail: preview.diff.unifiedDiff || `${preview.diff.totalFilesChanged} file(s) will be restored`
  }).catch(() => false);
  if (!approved) {
    writeOut(input.io, parsed.json
      ? `${JSON.stringify({ rewind: { protocol: "omega-chat-rewind/v0", mode, status: "cancelled", filesUntouched: true } })}\n`
      : `\n  Rewind cancelled; ${untouched}.\n`);
  }
  return approved;
}
