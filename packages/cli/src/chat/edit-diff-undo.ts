/**
 * edit-diff-undo.ts: /undo and /redo of a turn from the diffs its file tools reported, for edits whose old bytes the
 * chat does not hold (full access, a trimmed history, edit_file).
 *
 * A diff is text, and it shows only the lines near a change, so nothing in it says whether it can give back the old
 * file. The tool's result does: it carries the SHA-256 of the old bytes. The old file is rebuilt in memory, one edit at
 * a time from the newest, and written only when each step has exactly that hash. Otherwise the file is left alone.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";
import { writeTargetInsideWorkspace } from "./approval-write-scope.js";
import { evidenceDiff } from "./tui/tool-output-preview.js";

export interface DiffEdit {
  readonly path: string;
  readonly diff?: string;
  /** SHA-256 of the file before the edit, null when there was none, absent when the tool did not say. */
  readonly previousSha256?: string | null;
  /** The old bytes were not UTF-8, so no diff gives them back. */
  readonly previousNotUtf8?: true;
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

export const NOT_EXACT =
  "its old content cannot be rebuilt exactly from the text diff that is kept";
export const NOT_IN_WORKSPACE = "it is outside the workspace, or in .git";
export const CHANGED_SINCE = "the file is not as Omega left it";

/** The edit a file tool's result reports, or undefined when it wrote nothing. */
export function diffEditOf(
  result: Pick<ToolResult, "name" | "ok" | "content">,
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
  };
}

/** Puts the files of a turn back. A file with one edit that cannot be undone exactly is not touched at all. */
export function undoDiffTurn(
  turn: DiffTurn,
  workspaceRoot: string,
): { readonly undone: readonly UndoneFile[]; readonly left: readonly LeftFile[] } {
  const files = new Map<string, DiffEdit[]>();
  for (const edit of turn.edits) {
    const file = path.resolve(workspaceRoot, edit.path);
    files.set(file, [...(files.get(file) ?? []), edit]);
  }
  const undone: UndoneFile[] = [];
  const left: LeftFile[] = [];
  for (const [file, edits] of files) {
    const name = edits[0]!.path;
    try {
      assertInWorkspace(workspaceRoot, file);
      const after = readFileOrNull(file);
      // The file can be back at an earlier point of the turn: its later edits were undone from the bytes.
      const now = sha256(after);
      const reached = edits.findIndex((edit) => edit.previousSha256 === now);
      let before = after;
      for (const edit of edits.slice(0, reached < 0 ? edits.length : reached).reverse())
        before = contentBefore(edit, before);
      if (sha256(before) === now) continue; // nothing left to undo
      writeFileOrNone(file, before);
      undone.push({ path: name, before, after, edits });
    } catch (error) {
      left.push(
        error instanceof CannotUndo
          ? { path: name, why: error.message, retry: error.retry }
          : { path: name, why: "it could not be read or written", retry: true },
      );
    }
  }
  return { undone, left };
}

/** Puts back what `undoDiffTurn` undid, in each file nobody changed since. */
export function redoDiffFiles(
  files: readonly UndoneFile[],
  workspaceRoot: string,
): { readonly redone: readonly UndoneFile[]; readonly left: readonly LeftFile[] } {
  const redone: UndoneFile[] = [];
  const left: LeftFile[] = [];
  for (const edit of files) {
    const file = path.resolve(workspaceRoot, edit.path);
    try {
      assertInWorkspace(workspaceRoot, file);
      if (sha256(readFileOrNull(file)) !== sha256(edit.before))
        throw new CannotUndo(CHANGED_SINCE, true);
      writeFileOrNone(file, edit.after);
      redone.push(edit);
    } catch (error) {
      left.push({
        path: edit.path,
        why: error instanceof CannotUndo ? error.message : "it could not be read or written",
        retry: true,
      });
    }
  }
  return { redone, left };
}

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

/** The path comes from a tool's result, and any tool can name any file, so a link that leads out counts as outside. */
function assertInWorkspace(root: string, file: string): void {
  const inGit = (from: string, to: string): boolean =>
    regExpTest(/(?:^|[\\/])\.git(?:[\\/]|$)/iu, path.relative(from, to));
  let real = file;
  try {
    real = realpathSync(file);
  } catch {
    // Not there: undo writes nothing then, and the lexical check stands.
  }
  if (
    !writeTargetInsideWorkspace(root, file) ||
    inGit(path.resolve(root), file) ||
    (real !== file && inGit(realpathSync(root), real))
  )
    throw new CannotUndo(NOT_IN_WORKSPACE, false);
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

/** The old text of a `unifiedDiff`, from the new text; undefined when the diff does not fit the text line for line. */
export function reverseDiff(text: string, diff: string): string | undefined {
  const source = text
    .split("\n")
    .map((line, at, all) => (at < all.length - 1 ? `${line}\n` : line));
  if (source.at(-1) === "") source.pop();
  const lines = diff.split("\n");
  const old: string[] = [];
  let taken = 0;
  let at = lines.findIndex((line) => line.startsWith("@@ "));
  if (at < 0) return undefined;
  while (at < lines.length && lines[at] !== "") {
    const head = regExpExec(/^@@ -\d+,(\d+) \+(\d+),(\d+) @@/u, lines[at]!);
    if (head === null) return undefined;
    at += 1;
    let oldLeft = Number(head[1]);
    let newLeft = Number(head[3]);
    const start = newLeft === 0 ? Number(head[2]) : Number(head[2]) - 1;
    if (start < taken || start > source.length) return undefined;
    while (taken < start) old.push(source[taken++]!);
    while (oldLeft > 0 || newLeft > 0) {
      const line = lines[at++];
      if (line === undefined) return undefined;
      const noNewline = lines[at]?.startsWith("\\") === true;
      if (noNewline) at += 1;
      const content = noNewline ? line.slice(1) : `${line.slice(1)}\n`;
      if (!line.startsWith("-")) {
        if (source[taken++] !== content) return undefined;
        newLeft -= 1;
      }
      if (!line.startsWith("+")) {
        old.push(content);
        oldLeft -= 1;
      }
    }
  }
  while (taken < source.length) old.push(source[taken++]!);
  return old.join("");
}
