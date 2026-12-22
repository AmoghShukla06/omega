import { readFile } from "node:fs/promises";
import path from "node:path";
import { builtInToolCallName, type RuntimeMiddleware } from "@omega/core";
import { ownField } from "../own-fields.js";
import type { ChatBackgroundRuntime } from "./background-runtime.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import { formatMergePending, type ChatBackgroundArtifact, type ChatBackgroundMergeEditDelta } from "./background-tasks.js";

export interface ChatPendingBackgroundMerge {
  readonly taskId: string;
  readonly artifactId: string;
  /** The files the merge turn's file tools wrote so far, one entry each (`createBackgroundMergeEditMiddleware`). */
  readonly edits: ChatBackgroundMergeEditDelta[];
  /** The lane's checkout, which file tools can read until the merge turn ends. */
  readonly readRoot?: string;
}

/**
 * Fills the `edits` of the running merges. It reads the file around each `file_write` and `edit_file` call, so a write
 * counts in every permission mode, and only when it happened. A shell command does not count: it can change a file, as a
 * formatter does, without merging it.
 */
export function createBackgroundMergeEditMiddleware(options: {
  readonly workspaceRoot: string;
  readonly running: () => readonly ChatPendingBackgroundMerge[];
}): RuntimeMiddleware {
  return {
    name: "background-merge-edits",
    async wrapToolExecution(call, next, context) {
      const merges = options.running();
      const definition = ownField(context, "tool");
      const tool = merges.length === 0 || insideBackgroundLane() || definition === undefined ? undefined
        : builtInToolCallName({ toolName: call.name, annotations: ownField(definition, "annotations") });
      const target = tool === "file_write" || tool === "edit_file" ? ownField(call.arguments as { readonly path?: unknown }, "path") : undefined;
      if (typeof target !== "string") return await next();
      const file = path.resolve(options.workspaceRoot, target);
      const text = (): Promise<string | null> => readFile(file, "utf8").catch(() => null);
      const before = await text();
      const result = await next();
      const after = await text();
      const refused = result.content !== null && typeof result.content === "object" && ownField(result.content as { readonly ok?: unknown }, "ok") === false;
      if (!result.ok || refused || after === null) return result;
      const name = path.relative(options.workspaceRoot, file).split(path.sep).join("/");
      for (const { edits } of merges) {
        const index = edits.findIndex((edit) => edit.path === name);
        if (index === -1) edits.push({ path: name, before, after });
        else edits[index] = { path: name, before: edits[index]!.before, after };
      }
      return result;
    }
  };
}

/**
 * The edits that changed their file. A file that holds what it held before the merge turn's first write merged nothing,
 * whether a tool wrote the same text or a later call took the edit back.
 */
export async function lastingMergeEdits(
  workspaceRoot: string,
  edits: readonly ChatBackgroundMergeEditDelta[]
): Promise<readonly ChatBackgroundMergeEditDelta[]> {
  const now = await Promise.all(edits.map((edit) => readFile(path.resolve(workspaceRoot, edit.path), "utf8").catch(() => null)));
  return edits.filter((edit, index) => edit.before !== edit.after && edit.before !== now[index]);
}

export interface ChatBackgroundMergeReceiptRecordInput {
  readonly runtime: Pick<ChatBackgroundRuntime, "recordMergeReceipt"> | undefined;
  readonly merge: ChatPendingBackgroundMerge | undefined;
  readonly turn: number;
}

export async function recordChatBackgroundMergeReceipt(
  input: ChatBackgroundMergeReceiptRecordInput
): Promise<ChatBackgroundArtifact | undefined> {
  if (input.runtime === undefined || input.merge === undefined) {
    return undefined;
  }
  return input.runtime.recordMergeReceipt({
    taskId: input.merge.taskId,
    artifactId: input.merge.artifactId,
    turn: input.turn,
    deltas: input.merge.edits
  });
}

export function formatChatBackgroundMergeReceiptNotice(
  artifact: ChatBackgroundArtifact | undefined
): string | undefined {
  const latestReceipt = artifact?.mergeReceipts?.at(-1);
  if (latestReceipt === undefined) {
    return undefined;
  }
  const editCount = latestReceipt.edits.length;
  const pending = formatMergePending(latestReceipt);
  const next = pending.length > 0 ? `; run /merge-task ${latestReceipt.taskId} for them` : "";
  return `merge receipt: ${latestReceipt.id} · ${latestReceipt.status} · ${editCount} file edit${editCount === 1 ? "" : "s"}${pending}${next}`;
}
