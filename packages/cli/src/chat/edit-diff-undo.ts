/**
 * edit-diff-undo.ts: /undo and /redo of a turn from the diffs its file tools reported, for edits whose old bytes the
 * chat does not hold (full access, a trimmed history, edit_file).
 *
 * A diff is text, and it shows only the lines near a change, so nothing in it says whether it can give back the old
 * file. The tool's result does: it carries the SHA-256 of the old bytes. The old file is rebuilt in memory, one edit at
 * a time from the newest, and written only when each step has exactly that hash. Otherwise the file is left alone.
 */
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { ownField, regExpExec } from "../own-fields.js";
import { CHANGED_SINCE, NOT_IN_WORKSPACE, keepCopy, landsInWorkspace } from "./edit-undo-copy.js";
import { evidenceDiff } from "./tui/tool-output-preview.js";
import type { ChatEditDelta } from "./types.js";

export interface DiffEdit {
  readonly path: string;
  readonly diff?: string;
  /** SHA-256 of the file before the edit, null when there was none, absent when the tool did not say. */
  readonly previousSha256?: string | null;
  /** The old bytes were not UTF-8, so no diff gives them back. */
  readonly previousNotUtf8?: true;
  /** The id of the tool call. A provider can repeat one, or send none. */
  readonly callId?: string;
  /** Made by file_write. The chat holds old bytes only for those. */
  readonly write?: true;
}
export interface DiffTurn {
  readonly turn: number;
  readonly edits: readonly DiffEdit[];
}
/** A file /undo wrote: `after` is what /redo puts back when the file still is `before`. Null is no file. */
export interface UndoneFile {
  readonly path: string;
  readonly before: Buffer | null;
  readonly after: Buffer | null;
  readonly edits: readonly DiffEdit[];
}
/** A file left alone, and why. `retry`: it can work once the file is as the turn left it. */
export interface LeftFile {
  readonly path: string;
  readonly why: string;
  readonly retry: boolean;
}

const LINES_GONE = "the lines of the edit changed since";
export const NOT_EXACT =
  "its old content cannot be rebuilt exactly from the text diff that is kept";

/** The edit a file tool's result reports, or undefined when it wrote nothing. */
export function diffEditOf(
  result: Pick<ToolResult, "name" | "ok" | "content"> & Partial<Pick<ToolResult, "id">>,
): DiffEdit | undefined {
  if (result.ok === false) return undefined;
  const diff = evidenceDiff(result.content);
  // A write can have no diff: base64 content, or a pair of texts too large to compare.
  const wrote =
    diff !== undefined ||
    ((result.name === "file_write" || result.name === "edit_file") &&
      ownField(result.content, "ok") !== false);
  if (!wrote) return undefined;
  const evidence = ownField(result.content, "evidence");
  const named = ownField(evidence, "path");
  const file =
    typeof named === "string"
      ? named
      : diff === undefined
        ? undefined
        : regExpExec(/^(?:\+\+\+ b|--- a)\/(.+)$/mu, diff)?.[1];
  if (file === undefined) return undefined;
  const previous = ownField(evidence, "previousSha256");
  return {
    path: file,
    ...(diff !== undefined ? { diff } : {}),
    ...(typeof previous === "string" || previous === null ? { previousSha256: previous } : {}),
    ...(ownField(evidence, "previousNotUtf8") === true ? { previousNotUtf8: true } : {}),
    ...(result.id !== undefined ? { callId: result.id } : {}),
    ...(result.name === "file_write" ? { write: true } : {}),
  };
}

/** Edits that /undo took back from the bytes the chat held, so their diffs have nothing left to undo. */
const undoneFromBytes = new WeakSet<DiffEdit>();
/** The diff of each write that /undo took back from the bytes. */
const diffOfWrite = new WeakMap<ChatEditDelta, DiffEdit>();

/** Call when /undo put a file back from held bytes: that write is undone, and what came after it in the same file. */
export function noteUndoneFromBytes(
  turns: readonly DiffTurn[],
  workspaceRoot: string,
  write: ChatEditDelta,
): void {
  const file = path.resolve(workspaceRoot, write.path);
  const before = sha256(
    write.before === null ? null : (write.beforeBytes ?? Buffer.from(write.before, "utf8")),
  );
  const later = turns
    .flatMap((turn) => turn.edits)
    .filter(
      (edit) => !undoneFromBytes.has(edit) && path.resolve(workspaceRoot, edit.path) === file,
    );
  const at = later
    .map(
      (edit) =>
        edit.write === true &&
        edit.previousSha256 === before &&
        (edit.callId === undefined || write.callId === undefined || edit.callId === write.callId),
    )
    .lastIndexOf(true);
  if (at < 0) return;
  for (const edit of later.slice(at)) undoneFromBytes.add(edit);
  diffOfWrite.set(write, later[at]!);
}

/** Call when /redo wrote a file again from held bytes: that write counts again, what came after it does not. */
export function noteRedoneFromBytes(write: ChatEditDelta): void {
  const edit = diffOfWrite.get(write);
  if (edit !== undefined) undoneFromBytes.delete(edit);
}

/**
 * Puts the files of a turn back. A file with one edit that cannot be undone exactly is not touched at all. `force` is for
 * files that changed since: the edits are taken out where their lines still are, after a copy of the file was kept.
 * `already`: the files that are as they were before the turn, though /undo did not put them back.
 */
export function undoDiffTurn(
  turn: DiffTurn,
  workspaceRoot: string,
  force = false,
): {
  readonly undone: readonly UndoneFile[];
  readonly already: readonly string[];
  readonly left: readonly LeftFile[];
  readonly copies: readonly string[];
} {
  const files = new Map<string, DiffEdit[]>();
  for (const edit of turn.edits) {
    if (undoneFromBytes.has(edit)) continue;
    const file = path.resolve(workspaceRoot, edit.path);
    files.set(file, [...(files.get(file) ?? []), edit]);
  }
  const undone: UndoneFile[] = [];
  const already: string[] = [];
  const left: LeftFile[] = [];
  const copies: string[] = [];
  for (const [file, edits] of files) {
    const name = edits[0]!.path;
    try {
      if (!landsInWorkspace(workspaceRoot, file)) throw new CannotUndo(NOT_IN_WORKSPACE, false);
      const after = readFileOrNull(file);
      // The file can be back at an earlier point of the turn: its later edits were undone from the bytes.
      const now = sha256(after);
      const reached = edits.findIndex((edit) => edit.previousSha256 === now);
      const back = edits.slice(0, reached < 0 ? edits.length : reached).reverse();
      let before = after;
      try {
        for (const edit of back) before = contentBefore(edit, before);
      } catch (error) {
        if (!force || !(error instanceof CannotUndo) || error.message !== CHANGED_SINCE)
          throw error;
        before = contentWithout(back, after);
        if (after !== null) copies.push(keepCopy(workspaceRoot, file));
      }
      if (sha256(before) === now) {
        already.push(name);
        continue;
      }
      writeFileOrNone(file, before);
      undone.push({ path: name, before, after, edits });
    } catch (error) {
      left.push(leftFile(name, error));
    }
  }
  return { undone, already, left, copies };
}

/** The part of a turn that `undoDiffTurn` left alone and that can work later; undefined when there is none. */
export function turnToRetry(
  turn: DiffTurn,
  left: readonly LeftFile[],
  workspaceRoot: string,
): DiffTurn | undefined {
  // One file can be written as `a` and as `./a`.
  const at = (file: { readonly path: string }): string => path.resolve(workspaceRoot, file.path);
  const files = new Set(left.filter((file) => file.retry).map(at));
  const edits = turn.edits.filter((edit) => files.has(at(edit)));
  return edits.length === 0 ? undefined : { turn: turn.turn, edits };
}

/** Puts back what `undoDiffTurn` undid, in each file nobody changed since; with `force` in those too, after a copy. */
export function redoDiffFiles(
  files: readonly UndoneFile[],
  workspaceRoot: string,
  force = false,
): {
  readonly redone: readonly UndoneFile[];
  readonly left: readonly LeftFile[];
  readonly copies: readonly string[];
} {
  const redone: UndoneFile[] = [];
  const left: LeftFile[] = [];
  const copies: string[] = [];
  for (const edit of files) {
    const file = path.resolve(workspaceRoot, edit.path);
    try {
      if (!landsInWorkspace(workspaceRoot, file)) throw new CannotUndo(NOT_IN_WORKSPACE, false);
      const now = readFileOrNull(file);
      if (sha256(now) !== sha256(edit.before)) {
        if (!force) throw new CannotUndo(CHANGED_SINCE, true);
        if (now !== null) copies.push(keepCopy(workspaceRoot, file));
      }
      writeFileOrNone(file, edit.after);
      redone.push(edit);
    } catch (error) {
      left.push(leftFile(edit.path, error));
    }
  }
  return { redone, left, copies };
}

const leftFile = (name: string, error: unknown): LeftFile =>
  error instanceof CannotUndo
    ? { path: name, why: error.message, retry: error.retry }
    : {
        path: name,
        why: `it could not be read or written: ${(error as Error).message}`,
        retry: true,
      };

/** `a.txt: why; b.txt: why` */
export const describeLeftFiles = (left: readonly LeftFile[]): string =>
  left.map((file) => `${file.path}: ${file.why}`).join("; ");

class CannotUndo extends Error {
  constructor(
    why: string,
    readonly retry: boolean,
  ) {
    super(why);
  }
}

const sha256 = (content: Uint8Array | null): string | null =>
  content === null ? null : createHash("sha256").update(content).digest("hex");

/** The file before the edit, from the file after it. Throws unless its hash is the one the tool recorded. */
function contentBefore(edit: DiffEdit, after: Buffer | null): Buffer | null {
  if (edit.previousSha256 === undefined || edit.previousNotUtf8 === true)
    throw new CannotUndo(NOT_EXACT, false);
  const text = after?.toString("utf8");
  const rebuilt =
    text === undefined || !Buffer.from(text, "utf8").equals(after!)
      ? undefined
      : edit.diff === undefined
        ? text
        : reverseDiff(text, edit.diff);
  const before =
    rebuilt === undefined
      ? undefined
      : rebuilt === "" && edit.previousSha256 === null
        ? null
        : Buffer.from(rebuilt, "utf8");
  if (before !== undefined && sha256(before) === edit.previousSha256) return before;
  throw edit.diff === undefined
    ? new CannotUndo(NOT_EXACT, false)
    : new CannotUndo(CHANGED_SINCE, true);
}

/** The file without the edits (newest first), when their lines are still there: other changes to it stay. */
function contentWithout(edits: readonly DiffEdit[], after: Buffer | null): Buffer | null {
  let text = after?.toString("utf8");
  if (text === undefined || !Buffer.from(text, "utf8").equals(after!))
    throw new CannotUndo(LINES_GONE, true);
  for (const [at, edit] of edits.entries()) {
    if (
      edit.previousSha256 === undefined ||
      edit.previousNotUtf8 === true ||
      edit.diff === undefined
    )
      throw new CannotUndo(NOT_EXACT, false);
    if (edit.previousSha256 === null && at === edits.length - 1) return null;
    text = reverseDiff(text, edit.diff, true);
    if (text === undefined) throw new CannotUndo(LINES_GONE, true);
  }
  return Buffer.from(text, "utf8");
}

function readFileOrNull(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function writeFileOrNone(file: string, content: Buffer | null): void {
  if (content === null) rmSync(file, { force: true });
  else writeFileSync(file, content);
}

/**
 * The old text of a `unifiedDiff`, from the new text; undefined when the diff does not fit the text line for line. With
 * `moved`, each place of the diff may stand on another line than it says: the nearest one that has the same lines.
 */
export function reverseDiff(text: string, diff: string, moved = false): string | undefined {
  const source = text
    .split("\n")
    .map((line, at, all) => (at < all.length - 1 ? `${line}\n` : line));
  if (source.at(-1) === "") source.pop();
  const lines = diff.split("\n");
  const old: string[] = [];
  let taken = 0;
  let shift = 0;
  let at = lines.findIndex((line) => line.startsWith("@@ "));
  if (at < 0) return undefined;
  while (at < lines.length && lines[at] !== "") {
    const head = regExpExec(/^@@ -\d+,(\d+) \+(\d+),(\d+) @@/u, lines[at]!);
    if (head === null) return undefined;
    at += 1;
    let oldLeft = Number(head[1]);
    let newLeft = Number(head[3]);
    const says = newLeft === 0 ? Number(head[2]) : Number(head[2]) - 1;
    const now: string[] = [];
    const was: string[] = [];
    while (oldLeft > 0 || newLeft > 0) {
      const line = lines[at++];
      if (line === undefined) return undefined;
      const noNewline = lines[at]?.startsWith("\\") === true;
      if (noNewline) at += 1;
      const content = noNewline ? line.slice(1) : `${line.slice(1)}\n`;
      if (!line.startsWith("-")) {
        now.push(content);
        newLeft -= 1;
      }
      if (!line.startsWith("+")) {
        was.push(content);
        oldLeft -= 1;
      }
    }
    const fits = (from: number): boolean =>
      from >= taken &&
      from + now.length <= source.length &&
      now.every((line, index) => source[from + index] === line);
    let start = says + shift;
    if (moved && now.length > 0) {
      let away = 0;
      while (away <= source.length && !fits(start - away) && !fits(start + away)) away += 1;
      start = fits(start - away) ? start - away : start + away;
    }
    if (!fits(start)) return undefined;
    shift = start - says;
    while (taken < start) old.push(source[taken++]!);
    taken += now.length;
    for (const line of was) old.push(line);
  }
  while (taken < source.length) old.push(source[taken++]!);
  return old.join("");
}
