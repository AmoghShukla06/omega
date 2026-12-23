import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import { CHANGED_SINCE, NOT_IN_WORKSPACE, forceHint, keepCopy, keptCopyNote, landsInWorkspace } from "./edit-undo-copy.js";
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
  readonly workspaceRoot: string;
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
      dropUnwrittenEdits(input.undoStack, input.redoStack);
      const entry = input.undoStack.pop();
      if (entry === undefined) {
        writeOut(input.io, formatEditHistoryNothingReceipt("undo", parsed.json, workflow));
        return;
      }
      if (entry.beforeUnknown === true) {
        writeOut(input.io, formatEditHistoryFailedReceipt("undo", entry.path, EDIT_BEFORE_UNKNOWN, parsed.json, workflow));
        return;
      }
      const guard = guardChangedFile(entry, "undo", input.workspaceRoot, parsed.force);
      if ("refused" in guard) {
        input.undoStack.push(entry);
        writeOut(input.io, formatEditHistoryFailedReceipt("undo", entry.path, guard.refused, parsed.json, workflow));
        return;
      }
      try {
        if (entry.before !== null) await writeSide(input.sandbox, entry.path, entry.before, entry.beforeBytes);
        else if (!guard.absent) await input.sandbox.deleteFile(entry.path);
        noteFileLeft(entry, input.workspaceRoot);
        writeOut(input.io, formatEditHistorySuccessReceipt("undo", entry.path, entry.before === null ? "deleted" : "restored", parsed.json, workflow, guard.copy));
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
      dropUnwrittenEdits(input.undoStack, input.redoStack);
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
      const guard = guardChangedFile(entry, "redo", input.workspaceRoot, parsed.force);
      if ("refused" in guard) {
        input.redoStack.push(entry);
        writeOut(input.io, formatEditHistoryFailedReceipt("redo", entry.path, guard.refused, parsed.json, workflow));
        return;
      }
      try {
        await writeSide(input.sandbox, entry.path, entry.after, entry.afterBytes);
        noteFileLeft(entry, input.workspaceRoot);
        input.undoStack.push(entry);
        writeOut(input.io, formatEditHistorySuccessReceipt("redo", entry.path, "reapplied", parsed.json, workflow, guard.copy));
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
  workflow?: ChatWorkflowCockpitSummary,
  copy?: string
): string {
  if (json) {
    return `${JSON.stringify({
      [command]: {
        path,
        action,
        ...(copy !== undefined ? { copy } : {}),
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`;
  }
  const message = command === "undo"
    ? action === "deleted"
      ? `\n  \u21a9 undid edit \u2014 removed ${path} (the edit had created it). /redo to re-apply.\n`
      : `\n  \u21a9 undid edit \u2014 restored ${path} to its previous content. /redo to re-apply.\n`
    : `\n  \u21aa redid edit \u2014 re-applied the change to ${path}\n`;
  const kept = copy === undefined ? "" : `  ${keptCopyNote([copy])}\n`;
  if (workflow === undefined) {
    return message + kept;
  }
  return [
    (message + kept).trimEnd(),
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
): { readonly ok: true; readonly json: boolean; readonly force: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json" && arg !== "--force");
  if (extras.length === 0) {
    return { ok: true, json, force: args.includes("--force") };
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
    valid: ["--json", "--force"],
    examples: [`${token} --json`, `${token} --force`]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json and --force.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

/** What /undo says when it cannot give a file back. */
export const EDIT_BEFORE_UNKNOWN = "its content before the edit could not be read, so nothing was changed";

/**
 * What /undo and /redo do with a file that is not as Omega left it: nothing. Somebody changed it since, or no result
 * said what the write left (`--force` goes on, and keeps a copy first).
 */
type ChangedFileGuard = { readonly refused: string } | { readonly absent: boolean; readonly copy?: string };

export function guardChangedFile(edit: ChatEditDelta, command: "undo" | "redo", workspaceRoot: string, force: boolean): ChangedFileGuard {
  const file = path.resolve(workspaceRoot, edit.path);
  if (!landsInWorkspace(workspaceRoot, file)) return { refused: `${NOT_IN_WORKSPACE}, so nothing was changed` };
  const now = fileState(file);
  const before = sideState(edit.before, edit.beforeBytes);
  const after = sideState(edit.after, edit.afterBytes);
  // `before` or `after` itself is there: nothing of anybody else is lost.
  if (now !== undefined && [leftFiles.get(edit), before, after].includes(now)) return { absent: now === NO_FILE };
  if (!force) return { refused: `${CHANGED_SINCE}, so nothing was changed. ${forceHint(command)}` };
  if (now === NO_FILE) return { absent: true };
  try {
    return { absent: false, copy: keepCopy(workspaceRoot, file) };
  } catch (error) {
    return { refused: `${(error as Error).message}, so nothing was changed` };
  }
}

/** The file as Omega last left it, for each entry: after its write and the hooks on it, after its /undo or its /redo. */
const leftFiles = new WeakMap<ChatEditDelta, string | undefined>();

/** Call when Omega has just written the file of an entry. */
export function noteFileLeft(edit: ChatEditDelta, workspaceRoot: string): ChatEditDelta {
  leftFiles.set(edit, fileState(path.resolve(workspaceRoot, edit.path)));
  return edit;
}

const NO_FILE = "no file";
/** A larger file is known by its last change, not by its content: hashing it would hold up the chat. */
const HASHED_MAX_BYTES = 64n * 1024n * 1024n;
const contentState = (content: string | Uint8Array): string => createHash("sha256").update(content).digest("hex");
const sideState = (text: string | null, bytes: Uint8Array | undefined): string => text === null ? NO_FILE : contentState(bytes ?? text);

/** What is at a path now, or undefined when that cannot be told. */
function fileState(file: string): string | undefined {
  try {
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile()) return undefined;
    return stat.size > HASHED_MAX_BYTES ? fileStamp(file) : contentState(readFileSync(file));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? NO_FILE : undefined;
  }
}

/** Entries whose file an approved edit_file is about to change, with that call's id: the change is Omega's own. */
const ownNextEdits = new WeakMap<ChatEditDelta, string>();

/** Wraps the approval gate: an edit_file it approves may change the file of an earlier entry, when nobody else has. */
export function notingOwnEdits<Request extends { readonly toolName: string; readonly callId?: string; readonly arguments?: unknown }, Rest extends unknown[], Decision extends { readonly approved: boolean }>(
  approve: (request: Request, ...rest: Rest) => Promise<Decision>, workspaceRoot: string, undoStack: readonly ChatEditDelta[]
): (request: Request, ...rest: Rest) => Promise<Decision> {
  return async (request, ...rest) => {
    const decision = await approve(request, ...rest);
    if (decision.approved && request.toolName === "edit_file" && request.callId !== undefined) {
      for (const edit of entriesFor(undoStack, workspaceRoot, ownField(request, "arguments"))) {
        const left = leftFiles.get(edit);
        if (left !== undefined && left === fileState(path.resolve(workspaceRoot, edit.path))) ownNextEdits.set(edit, request.callId);
      }
    }
    return decision;
  };
}

function entriesFor(undoStack: readonly ChatEditDelta[], workspaceRoot: string, callArguments: unknown): ChatEditDelta[] {
  const target = ownField(callArguments, "path");
  if (typeof target !== "string") return [];
  const file = realFile(path.resolve(workspaceRoot, target));
  return undoStack.filter((edit) => realFile(path.resolve(workspaceRoot, edit.path)) === file);
}

/** One file can be named in two ways, by a link and by its own name. */
function realFile(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/** What /redo held when a write was approved. The write ends it, unless the write never happens. */
const endedRedo = new WeakMap<ChatEditDelta, ChatEditDelta[]>();

/** Call with the entry of a write that was just approved. */
export function endRedo(edit: ChatEditDelta, redoStack: ChatEditDelta[]): void {
  endedRedo.set(edit, redoStack.splice(0));
}

/** Takes an entry whose write never happened off the stack, and gives back the /redo it ended. */
function dropEdit(undoStack: ChatEditDelta[], at: number, redoStack: ChatEditDelta[]): void {
  const redo = endedRedo.get(undoStack.splice(at, 1)[0]!) ?? [];
  const next = undoStack[at]; // approved after it: the redo is back only when that one is not written either
  if (next !== undefined && approvedFiles.has(next)) endedRedo.set(next, [...redo, ...(endedRedo.get(next) ?? [])]);
  else if (next === undefined && redoStack.length === 0) redoStack.push(...redo);
}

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
 * Call with each tool result, after the hooks on it. A file_write that was refused or failed loses its undo entry when the file is proven
 * unchanged: /undo would otherwise "restore" or delete a file no edit touched. A write that failed halfway changed the
 * file, so its entry stays. After a write that was made, and after an edit_file on the same file, the file is noted as
 * it is now: /undo then knows a later change by somebody else.
 */
export function settleEdit(
  undoStack: ChatEditDelta[],
  redoStack: ChatEditDelta[],
  workspaceRoot: string,
  result: Pick<ToolResult, "id" | "name" | "ok" | "content">,
  callArguments: unknown
): void {
  const written = result.ok && ownField(result.content, "ok") !== false;
  if (result.name === "edit_file") {
    for (const edit of entriesFor(undoStack, workspaceRoot, callArguments)) {
      if (ownNextEdits.get(edit) !== result.id) continue;
      ownNextEdits.delete(edit);
      if (written) noteFileLeft(edit, workspaceRoot);
    }
  }
  if (result.name !== "file_write") return;
  // A provider can repeat a call id in every turn, or send none, so the id alone does not name the edit: the last
  // entry that is still waiting for its result, with this call's path and result, does.
  // A hook can change the content after the approval; the call's only waiting entry for the path is its entry then.
  const mayBeIts = (edit: ChatEditDelta): boolean => edit.callId === result.id && waitingEdits.has(edit)
    && edit.path === ownField(callArguments, "path");
  const candidates = undoStack.filter(mayBeIts);
  const its = candidates.filter((edit) => edit.after === fileWriteResult(callArguments, edit.before)).at(-1)
    ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (its === undefined) return;
  waitingEdits.delete(its);
  if (!written && isUnwritten(its)) {
    dropEdit(undoStack, undoStack.indexOf(its), redoStack);
    return;
  }
  endedRedo.delete(its);
  if (!written) return; // the change can be a write that failed halfway, or somebody else's: /undo asks for --force
  approvedFiles.delete(its);
  noteFileLeft(its, workspaceRoot);
}

/**
 * Call before /undo takes the newest entry. A result can miss its entry (a hook changed the arguments) or never come
 * (the turn was stopped), so the newest entries whose file is still as it was at the approval are dropped here.
 */
export function dropUnwrittenEdits(undoStack: ChatEditDelta[], redoStack: ChatEditDelta[]): void {
  while (undoStack.length > 0 && isUnwritten(undoStack[undoStack.length - 1]!)) dropEdit(undoStack, undoStack.length - 1, redoStack);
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
