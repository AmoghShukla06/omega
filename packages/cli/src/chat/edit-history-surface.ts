import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import { CHAT_EMPTY_STATE_RECEIPTS } from "./empty-state-next-steps.js";
import type { ChatCommandIo, ChatEditDelta } from "./types.js";
import { fileWriteResult, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface EditHistorySandbox {
  writeFile(path: string, content: string): Promise<void>;
  writeFileBytes?(path: string, content: Uint8Array): Promise<void>;
  deleteFile(path: string): Promise<void>;
}

export interface EditHistorySlashCommandsInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly sandbox: EditHistorySandbox;
  readonly undoStack: ChatEditDelta[];
  readonly redoStack: ChatEditDelta[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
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
      dropUnwrittenEdits(input.undoStack);
      const entry = input.undoStack.pop();
      if (entry === undefined) {
        writeOut(input.io, formatEditHistoryNothingReceipt("undo", parsed.json, workflow));
        return;
      }
      if (entry.beforeUnknown === true) {
        writeOut(input.io, formatEditHistoryFailedReceipt("undo", entry.path, EDIT_BEFORE_UNKNOWN, parsed.json, workflow));
        return;
      }
      try {
        if (entry.before === null) {
          await input.sandbox.deleteFile(entry.path);
          writeOut(input.io, formatEditHistorySuccessReceipt("undo", entry.path, "deleted", parsed.json, workflow));
        } else {
          await writeSide(input.sandbox, entry.path, entry.before, entry.beforeBytes);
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
        await writeSide(input.sandbox, entry.path, entry.after, entry.afterBytes);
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

async function writeSide(sandbox: EditHistorySandbox, file: string, text: string, bytes: Uint8Array | undefined): Promise<void> {
  if (bytes === undefined) return sandbox.writeFile(file, text);
  if (sandbox.writeFileBytes === undefined) throw new Error("it is not UTF-8 text, and this sandbox writes only text");
  return sandbox.writeFileBytes(file, bytes);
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
  workflow?: ChatWorkflowCockpitSummary
): string {
  const next = `  next: ${CHAT_EMPTY_STATE_RECEIPTS[command].next.join(" -> ")}`;
  if (workflow === undefined) {
    return json
      ? `${JSON.stringify({
          protocol: "omega-chat-edit-history/v0",
          command,
          status: "nothing",
          [command]: "nothing", // retained for back-compat with the pre-protocol receipt shape
          next: { help: `/help ${command}` }
        })}\n`
      : command === "undo"
        ? `\n  Nothing to undo (no edits applied this session).\n${next}\n`
        : `\n  Nothing to redo.\n${next}\n`;
  }
  if (json) {
    return `${JSON.stringify({ [command]: { status: "nothing", workflow } })}\n`;
  }
  return [
    "",
    command === "undo"
      ? "  Nothing to undo (no edits applied this session)."
      : "  Nothing to redo.",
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

/** What /undo says when it cannot give a file back. */
export const EDIT_BEFORE_UNKNOWN = "its content before the edit could not be read, so nothing was changed";

/** The file as it was when its write was approved, for each entry no result has shown to be written. */
const approvedFiles = new WeakMap<ChatEditDelta, { readonly file: string; readonly stamp: string }>();
/** The entries of this turn whose tool result has not come yet. */
const waitingEdits = new WeakSet<ChatEditDelta>();

/**
 * The undo entry of a file_write the gate just approved; the tool has not run yet. `before: null` alone does not say
 * the file is new: a file that is there but could not be read gives null too, and /undo must never delete that one.
 */
export function approvedEdit(
  workspaceRoot: string, filePath: string, before: string | null, after: string, callId?: string,
  bytes: Pick<ChatEditDelta, "beforeBytes" | "afterBytes"> = {}
): ChatEditDelta {
  const file = path.resolve(workspaceRoot, filePath);
  const stamp = fileStamp(file);
  const edit: ChatEditDelta = {
    path: filePath, before, after, ...bytes,
    ...(callId !== undefined ? { callId } : {}),
    ...(before === null && stamp !== ABSENT ? { beforeUnknown: true } : {})
  };
  approvedFiles.set(edit, { file, stamp });
  waitingEdits.add(edit);
  return edit;
}

/**
 * Call with each tool result. A file_write that was refused or failed loses its undo entry when the file is proven
 * unchanged: /undo would otherwise "restore" or delete a file no edit touched. A write that failed halfway changed the
 * file, so its entry stays.
 */
export function dropRefusedEdit(
  undoStack: ChatEditDelta[],
  result: Pick<ToolResult, "id" | "name" | "ok" | "content">,
  callArguments: unknown
): void {
  if (result.name !== "file_write") return;
  // A provider can repeat a call id in every turn, or send none, so the id alone does not name the edit: the last
  // entry that is still waiting for its result, with this call's path and result, does.
  const isIts = (edit: ChatEditDelta): boolean => edit.callId === result.id && waitingEdits.has(edit)
    && edit.path === ownField(callArguments, "path") && edit.after === fileWriteResult(callArguments, edit.before);
  let at = undoStack.length - 1;
  while (at >= 0 && !isIts(undoStack[at]!)) at -= 1;
  if (at < 0) return;
  waitingEdits.delete(undoStack[at]!);
  if (result.ok && ownField(result.content, "ok") !== false) approvedFiles.delete(undoStack[at]!);
  else if (isUnwritten(undoStack[at]!)) undoStack.splice(at, 1);
}

/**
 * Call before /undo takes the newest entry. A result can miss its entry (a hook changed the arguments) or never come
 * (the turn was stopped), so the newest entries whose file is still as it was at the approval are dropped here.
 */
export function dropUnwrittenEdits(undoStack: ChatEditDelta[]): void {
  while (undoStack.length > 0 && isUnwritten(undoStack[undoStack.length - 1]!)) undoStack.pop();
}

/** True when the file is as it was at the approval, and no result said it was written. */
function isUnwritten(edit: ChatEditDelta): boolean {
  const approved = approvedFiles.get(edit);
  return approved !== undefined && fileStamp(approved.file) === approved.stamp;
}

/** Call as a turn starts: a result in it can only be about an edit approved in it. */
export function closeEarlierEdits(undoStack: readonly ChatEditDelta[]): void {
  for (const edit of undoStack) waitingEdits.delete(edit);
}

const ABSENT = "ENOENT ENOENT";

/** Which file is at a path, and its last change: a write changes the inode, the size or the change time. Reads no content. */
function fileStamp(file: string): string {
  const of = (stat: typeof statSync): string => {
    try {
      const { dev, ino, size, mtimeNs, ctimeNs } = stat(file, { bigint: true });
      return [dev, ino, size, mtimeNs, ctimeNs].join(":");
    } catch (error) {
      return String((error as NodeJS.ErrnoException).code);
    }
  };
  return `${of(lstatSync as typeof statSync)} ${of(statSync)}`; // a link, and the file it names
}
