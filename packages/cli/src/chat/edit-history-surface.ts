import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { CHAT_EMPTY_STATE_RECEIPTS, CHAT_UNDO_AFTER_RESUME_RECEIPT } from "./empty-state-next-steps.js";
import { editHistoryConflict, readEditHistoryFile } from "./edit-history-check.js";
import type { ChatCommandIo, ChatEditDelta } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface EditHistorySandbox {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
}

export interface EditHistorySlashCommandsInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly sandbox: EditHistorySandbox;
  readonly undoStack: ChatEditDelta[];
  readonly redoStack: ChatEditDelta[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** True while the live session was restored from disk: its earlier edits are not on these stacks. */
  readonly resumedSession?: () => boolean;
  /**
   * Re-applies the workspace state a `/rewind --files|--both` restore overwrote or deleted.
   * Used by `/redo` when the edit redo stack is empty.
   */
  readonly redoRewindRestore?: () => Promise<{ readonly restored: boolean; readonly paths?: readonly string[]; readonly error?: string }>;
}

export function createEditHistorySlashCommands<Ctx>(input: EditHistorySlashCommandsInput): readonly ChatSlashCommand<Ctx>[] {
  return [
    createUndoSlashCommand(input),
    createRedoSlashCommand(input)
  ];
}

function createUndoSlashCommand<Ctx>(input: EditHistorySlashCommandsInput): ChatSlashCommand<Ctx> {
  return {
    name: "/undo",
    summary: "revert the agent's most recent file edit this session",
    source: "builtin",
    match: (line) => slashToken(line) === "/undo",
    run: async (line) => {
      const parsed = parseJsonOnlyEditHistoryArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatEditHistoryArgumentError(line, "/undo", parsed.args, parsed.json));
        return;
      }
      const workflow = editHistoryWorkflow(input);
      const entry = input.undoStack.pop();
      if (entry === undefined) {
        writeOut(input.io, formatEditHistoryNothingReceipt("undo", parsed.json, workflow, input.resumedSession?.() === true));
        return;
      }
      try {
        // Only an untouched file is reverted: a change made since the edit is never overwritten.
        const conflict = editHistoryConflict("undo", entry, await readEditHistoryFile((target) => input.sandbox.readFile(target), entry.path));
        if (conflict !== undefined) {
          input.undoStack.push(entry);
          writeOut(input.io, formatEditHistoryFailedReceipt("undo", entry.path, conflict, parsed.json, workflow));
          return;
        }
        if (entry.before === null) {
          await input.sandbox.deleteFile(entry.path);
          writeOut(input.io, formatEditHistorySuccessReceipt("undo", entry.path, "deleted", parsed.json, workflow));
        } else {
          await input.sandbox.writeFile(entry.path, entry.before);
          writeOut(input.io, formatEditHistorySuccessReceipt("undo", entry.path, "restored", parsed.json, workflow));
        }
        input.redoStack.push(entry);
      } catch (error) {
        input.undoStack.push(entry);
        const detail = (error instanceof Error ? error.message : String(error)).slice(0, 100);
        writeOut(input.io, formatEditHistoryFailedReceipt("undo", entry.path, detail, parsed.json, workflow));
      }
    }
  };
}

function createRedoSlashCommand<Ctx>(input: EditHistorySlashCommandsInput): ChatSlashCommand<Ctx> {
  return {
    name: "/redo",
    summary: "re-apply the most recently undone edit",
    source: "builtin",
    match: (line) => slashToken(line) === "/redo",
    run: async (line) => {
      const parsed = parseJsonOnlyEditHistoryArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatEditHistoryArgumentError(line, "/redo", parsed.args, parsed.json));
        return;
      }
      const workflow = editHistoryWorkflow(input);
      const entry = input.redoStack.pop();
      if (entry === undefined) {
        if (input.redoRewindRestore !== undefined) {
          let redone: Awaited<ReturnType<NonNullable<EditHistorySlashCommandsInput["redoRewindRestore"]>>>;
          try {
            redone = await input.redoRewindRestore();
          } catch (error) {
            redone = { restored: false, error: error instanceof Error ? error.message : String(error) };
          }
          if (redone.restored) {
            const label = redone.paths !== undefined && redone.paths.length > 0
              ? redone.paths.join(", ")
              : "files restored by /rewind";
            writeOut(input.io, formatEditHistorySuccessReceipt("redo", label, "reapplied", parsed.json, workflow));
            return;
          }
          if (redone.error !== undefined) {
            writeOut(input.io, formatEditHistoryFailedReceipt("redo", "files restored by /rewind", redone.error.slice(0, 100), parsed.json, workflow));
            return;
          }
        }
        writeOut(input.io, formatEditHistoryNothingReceipt("redo", parsed.json, workflow));
        return;
      }
      try {
        const conflict = editHistoryConflict("redo", entry, await readEditHistoryFile((target) => input.sandbox.readFile(target), entry.path));
        if (conflict !== undefined) {
          input.redoStack.push(entry);
          writeOut(input.io, formatEditHistoryFailedReceipt("redo", entry.path, conflict, parsed.json, workflow));
          return;
        }
        if (entry.after === null) await input.sandbox.deleteFile(entry.path);
        else await input.sandbox.writeFile(entry.path, entry.after);
        input.undoStack.push(entry);
        writeOut(input.io, formatEditHistorySuccessReceipt("redo", entry.path, "reapplied", parsed.json, workflow));
      } catch (error) {
        input.redoStack.push(entry);
        const detail = (error instanceof Error ? error.message : String(error)).slice(0, 100);
        writeOut(input.io, formatEditHistoryFailedReceipt("redo", entry.path, detail, parsed.json, workflow));
      }
    }
  };
}

type EditHistoryCommandName = "undo" | "redo";
type EditHistoryAction = "deleted" | "restored" | "reapplied";

function editHistoryWorkflow(input: EditHistorySlashCommandsInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function formatEditHistoryNothingReceipt(
  command: EditHistoryCommandName,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  resumedSession = false
): string {
  const afterResume = command === "undo" && resumedSession;
  const receipt = afterResume ? CHAT_UNDO_AFTER_RESUME_RECEIPT : CHAT_EMPTY_STATE_RECEIPTS[command];
  const next = `  next: ${receipt.next.join(" -> ")}`;
  const nothing = command === "redo"
    ? "  Nothing to redo."
    : afterResume
      ? "  Nothing to undo (edits made before this session was resumed are not tracked by /undo)."
      : "  Nothing to undo (no edits applied this session).";
  if (workflow === undefined) {
    return json
      ? `${JSON.stringify({
          protocol: "omega-chat-edit-history/v0",
          command,
          status: "nothing",
          [command]: "nothing", // retained for back-compat with the pre-protocol receipt shape
          next: { help: `/help ${command}` }
        })}\n`
      : `\n${nothing}\n${next}\n`;
  }
  if (json) {
    return `${JSON.stringify({ [command]: { status: "nothing", workflow } })}\n`;
  }
  return [
    "",
    nothing,
    `  Workflow: ${formatWorkflowCockpitSummary(workflow)}`,
    next,
    ""
  ].join("\n");
}

function formatEditHistorySuccessReceipt(
  command: EditHistoryCommandName,
  path: string,
  action: EditHistoryAction,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (json) {
    return `${JSON.stringify({
      [command]: {
        path,
        action,
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`;
  }
  const message = command === "undo"
    ? action === "deleted"
      ? `\n  \u21a9 undid edit \u2014 removed ${path} (the edit had created it). /redo to re-apply.\n`
      : `\n  \u21a9 undid edit \u2014 restored ${path} to its previous content. /redo to re-apply.\n`
    : `\n  \u21aa redid edit \u2014 re-applied the change to ${path}\n`;
  if (workflow === undefined) {
    return message;
  }
  return [
    message.trimEnd(),
    `  Workflow: ${formatWorkflowCockpitSummary(workflow)}`,
    ""
  ].join("\n");
}

function formatEditHistoryFailedReceipt(
  command: EditHistoryCommandName,
  path: string,
  error: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (workflow === undefined) {
    return json
      ? `${JSON.stringify({ [command]: "failed", path, error })}\n`
      : `\n  \u26a0 could not ${command} ${path}: ${error}\n`;
  }
  if (json) {
    return `${JSON.stringify({ [command]: { status: "failed", path, error, workflow } })}\n`;
  }
  return [
    "",
    `  \u26a0 could not ${command} ${path}: ${error}`,
    `  Workflow: ${formatWorkflowCockpitSummary(workflow)}`,
    ""
  ].join("\n");
}

function parseJsonOnlyEditHistoryArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatEditHistoryArgumentError(line: string, token: "/undo" | "/redo", args: string, json: boolean): string {
  const helpToken = token.slice(1);
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: [`${token} --json`]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
