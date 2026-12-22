import { existsSync, readFileSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChatBackgroundTask, ChatBackgroundWorktreeArtifact } from "./background-tasks.js";
import type { ChatBackgroundTaskOrigin } from "./background-task-origin.js";
import { isBackgroundWorktreePath } from "./background-worktrees.js";
import { execGit } from "./git-exec.js";
import { repositoryRootRedoCommand } from "./task-tree-run/until-done.js";
import { createIdentifierSuffix } from "../identifiers.js";
import { ownField } from "../own-fields.js";
import { backgroundArrayField, backgroundObjectField } from "./background-own-fields.js";

/**
 * F-TREE-08 — where a task-tree lane's checkout starts, and which agent runs a review node.
 *
 * A lane used to be checked out from `HEAD` whatever it depended on, so a node that depends on a coder
 * node never saw the coder's change: live, a `verify-tests` node re-implemented the change instead of
 * verifying it. A lane whose node depends on lanes that changed files now starts from a commit of their
 * work (`taskTreeLaneBaseFor` decides, `commitTaskTreeLaneBase` builds it), and a review node planned
 * on the write-capable coder lane runs read-only (`taskTreeLaneAgentId`). A lane's checkout holds the whole
 * repository, so its paths are from the repository root; a chat in a subfolder reads them through
 * `taskTreeWorkspacePath`.
 */

/** Roles whose node, when planned on the `coder` lane, runs as the read-only `researcher` lane instead. */
export const TASK_TREE_READ_ONLY_REVIEW_ROLES: readonly string[] = ["reviewer", "critic"];

const GIT_METADATA_TIMEOUT_MS = 15_000;
const GIT_SNAPSHOT_TIMEOUT_MS = 120_000;
const LANE_BASE_IDENTITY = ["-c", "user.name=Omega", "-c", "user.email=omega-lane@localhost.invalid"] as const;

/**
 * The agent a task-tree lane runs as. A node whose role is `reviewer` or `critic` and that the plan put on
 * the `coder` lane runs as `researcher`: it reads its dependencies' work and reports, and cannot edit
 * files. Every other start keeps the agent it asked for.
 */
export function taskTreeLaneAgentId(spec: {
  readonly agentId: string;
  readonly origin?: ChatBackgroundTaskOrigin;
}): string {
  if (spec.origin === undefined || spec.agentId !== "coder") return spec.agentId;
  return TASK_TREE_READ_ONLY_REVIEW_ROLES.includes(spec.origin.node.role) ? "researcher" : spec.agentId;
}

/** One dependency lane whose checkout holds work the new lane must start from. */
export interface TaskTreeLaneBaseSource {
  readonly taskId: string;
  readonly nodeId: string;
  readonly path: string;
}

/**
 * New files a merged dependency recorded that no merge brought back (lead ruling 217, M-A): the lane's checkout is
 * gone and every `/merge-task` of it was `no_changes`. Its artifact's diff (`git diff HEAD`) never holds an untracked
 * file, so the merge turn could not see their content.
 */
export interface TaskTreeLaneNewFiles {
  readonly taskId: string;
  readonly nodeId: string;
  /**
   * The `??` paths of the lane's recorded `git status --short`, relative to the repository root, git's quoting
   * undone. A new folder is one path ending in `/`, as git lists it.
   */
  readonly paths: readonly string[];
}

export type TaskTreeLaneBase =
  /** No dependency changed files: the lane starts from `HEAD`, as before. */
  | { readonly kind: "head" }
  /**
   * Start from the dependencies' work: each source checkout as it is now (committed or not), and, when a
   * dependency already went through `/merge-task`, the workspace's current files, which hold that merge.
   */
  | {
      readonly kind: "dependencies";
      readonly sources: readonly TaskTreeLaneBaseSource[];
      readonly mergedTaskIds: readonly string[];
      /**
       * The new files of merged dependencies that no merge brought back. The workspace must hold each one, or
       * `commitTaskTreeLaneBase` refuses the lane (`dependency_new_files_missing`). Absent when there are none.
       */
      readonly newFiles?: readonly TaskTreeLaneNewFiles[];
    }
  /** A dependency changed files that are gone (its checkout was removed without a merge): the lane does not start. */
  | { readonly kind: "refused"; readonly reason: string };

/**
 * Where a task-tree lane starts, from the done lanes of the nodes it depends on. A dependency whose
 * checkout is still there is a source; one whose changes went through `/merge-task` (its checkout is
 * released then) makes the workspace a source; one that changed nothing (a read-only lane, a released
 * clean checkout, a society or direct node) adds nothing. A merged dependency whose every merge was
 * `no_changes` and that recorded new files lists them in `newFiles`, for `commitTaskTreeLaneBase` to look for.
 * A dependency whose latest merge applied only part of its changes refuses the lane until the rest is merged.
 */
export function taskTreeLaneBaseFor(
  origin: ChatBackgroundTaskOrigin | undefined,
  tasks: readonly ChatBackgroundTask[],
  exists: (candidate: string) => boolean = existsSync,
): TaskTreeLaneBase {
  if (origin === undefined || origin.node.dependsOn.length === 0) return { kind: "head" };
  const sources: TaskTreeLaneBaseSource[] = [];
  const mergedTaskIds: string[] = [];
  const newFiles: TaskTreeLaneNewFiles[] = [];
  const missingTaskIds: string[] = [];
  for (const nodeId of origin.node.dependsOn) {
    const task = [...tasks].reverse().find((candidate) =>
      candidate.status === "done" &&
      candidate.origin?.source === "dispatch_task_tree" &&
      candidate.origin.rootTask === origin.rootTask &&
      candidate.origin.node.id === nodeId);
    if (task === undefined) continue;
    const worktree = backgroundObjectField(task, "worktree");
    const worktreePath = worktree === undefined ? undefined : ownField(worktree, "path");
    // A merged lane whose checkout stayed (the merge turn resolved a conflict its own way) still counts as merged: the
    // workspace holds what the merge turn made of it.
    const artifact = backgroundObjectField(task, "artifact");
    const receipts = (backgroundArrayField(artifact, "mergeReceipts") ?? []).flatMap((receipt) => {
      if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return [];
      const status = ownField(receipt, "status");
      return status === "applied" || status === "applied_in_part" || status === "no_changes" ? [status] : [];
    });
    if (receipts.at(-1) === "applied_in_part") return { kind: "refused", reason: `dependency_applied_in_part:${task.id}` };
    if (!receipts.includes("applied") && typeof worktreePath === "string" && exists(worktreePath)) {
      sources.push({ taskId: task.id, nodeId, path: worktreePath });
      continue;
    }
    const summary = backgroundObjectField(artifact, "worktree") ?? worktree;
    if (summary === undefined || !worktreeSummaryHasChanges(summary)) continue;
    if (receipts.length > 0) {
      mergedTaskIds.push(task.id);
      // M-A: a merge that applied something is a normal merge. One that changed nothing
      // brought back none of the lane's new files: their content went with the checkout.
      const status = ownField(summary, "status");
      const paths = taskTreeUntrackedPaths(typeof status === "string" ? status : undefined);
      if (paths.length > 0 && receipts.every((status) => status === "no_changes")) {
        newFiles.push({ taskId: task.id, nodeId, paths });
      }
      continue;
    }
    missingTaskIds.push(task.id);
  }
  if (missingTaskIds.length > 0) {
    return { kind: "refused", reason: `dependency_worktree_missing:${missingTaskIds.join(",")}` };
  }
  if (sources.length === 0 && mergedTaskIds.length === 0) return { kind: "head" };
  return { kind: "dependencies", sources, mergedTaskIds, ...(newFiles.length > 0 ? { newFiles } : {}) };
}

/**
 * A merged dependency's new files that the workspace lacks (lead rulings 217 and 255). Its `paths` are relative to
 * the workspace, where `/code` in this chat writes them, unless `outside` is set: then at least one of them lies
 * outside the workspace (a subfolder of its repository), and every path is from `outside.repositoryRoot`, the folder
 * a chat must run in to write them.
 */
export interface TaskTreeMissingNewFiles extends TaskTreeLaneNewFiles {
  readonly outside?: { readonly count: number; readonly repositoryRoot: string };
}

/**
 * The refusal of a lane whose merged dependencies' new files are not in the workspace (lead ruling 217, M-A),
 * e.g. `dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace (NOTES.md)`: each lane, its
 * node, how many of its new files are missing and the first three of them. A lane with files outside a subfolder
 * workspace adds `, <k> outside it; paths from the repository root "<root>"` (lead ruling 255; the root JSON-quoted).
 */
export function taskTreeNewFilesMissingReason(missing: readonly TaskTreeMissingNewFiles[]): string {
  return `dependency_new_files_missing:${missing.map(({ taskId, nodeId, paths, outside }) => {
    const shown = paths.slice(0, 3).join(", ");
    const more = paths.length > 3 ? ` and ${paths.length - 3} more` : "";
    const root = outside !== undefined ? `, ${outside.count} outside it; paths from the repository root ${JSON.stringify(outside.repositoryRoot)}` : "";
    return `${taskId} (${nodeId}): ${paths.length} new file${paths.length === 1 ? "" : "s"} not in the workspace${root} (${shown}${more})`;
  }).join("; ")}`;
}

/** Where the chat's workspace sits in its repository: git's root, and the workspace's folder under it (`""` at the root, else e.g. `sub/`). */
export interface TaskTreeWorkspaceScope {
  readonly topLevel: string;
  readonly prefix: string;
}

export async function taskTreeWorkspaceScope(workspaceRoot: string): Promise<TaskTreeWorkspaceScope | undefined> {
  const topLevel = await gitText(workspaceRoot, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  if (topLevel === undefined) return undefined;
  return { topLevel, prefix: await gitText(workspaceRoot, ["rev-parse", "--show-prefix"]).catch(() => "") };
}

/**
 * A lane's path (from the repository root, as its checkout's `git status` lists it) as the workspace sees it, or
 * `undefined` when it lies outside a subfolder workspace. A folder entry that holds the workspace reads `.`.
 */
export function taskTreeWorkspacePath(file: string, prefix: string): string | undefined {
  if (file.startsWith(prefix)) return file.slice(prefix.length) || ".";
  return file.endsWith("/") && prefix.startsWith(file) ? "." : undefined;
}

/**
 * Lead ruling 255: which of `newFiles` the workspace lacks, each looked for where its name points. A file inside
 * the workspace is named from the workspace and looked for there; a lane with any file outside a subfolder workspace
 * has every path named from the repository root and looked for there.
 */
export function taskTreeMissingNewFiles(
  newFiles: readonly TaskTreeLaneNewFiles[],
  workspaceRoot: string,
  scope: TaskTreeWorkspaceScope,
  exists: (candidate: string) => boolean = existsSync,
): TaskTreeMissingNewFiles[] {
  return newFiles.flatMap((entry) => {
    const absent = entry.paths.flatMap((file) => {
      const here = taskTreeWorkspacePath(file, scope.prefix);
      return exists(here !== undefined ? path.join(workspaceRoot, here) : path.join(scope.topLevel, file)) ? [] : [{ file, here }];
    });
    if (absent.length === 0) return [];
    const outside = absent.filter(({ here }) => here === undefined).length;
    return [outside === 0
      ? { ...entry, paths: absent.map(({ here }) => here!) }
      : { ...entry, paths: absent.map(({ file }) => file), outside: { count: outside, repositoryRoot: scope.topLevel } }];
  });
}

/** The new (untracked) files a lane's recorded `git status --short` lists: its `?? <path>` lines, git's quoting undone. */
export function taskTreeUntrackedPaths(status: string | undefined): string[] {
  if (status === undefined) return [];
  return status.split("\n").filter((line) => line.startsWith("?? ")).map((line) => unquoteGitPath(line.slice(3)));
}

const GIT_PATH_ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\"": 34, "\\": 92 };

/** A path as `git status` prints it: one with a space, a quote or a non-ASCII byte comes C-quoted, e.g. `"\303\251.md"`. */
function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith("\"") || !raw.endsWith("\"")) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  let index = 0;
  while (index < body.length) {
    if (body[index] === "\\") {
      const octal = /^[0-7]{3}/u.exec(body.slice(index + 1, index + 4))?.[0];
      if (octal !== undefined) {
        bytes.push(parseInt(octal, 8));
        index += 4;
        continue;
      }
      const escaped = body[index + 1] ?? "";
      bytes.push(GIT_PATH_ESCAPES[escaped] ?? escaped.charCodeAt(0));
      index += 2;
      continue;
    }
    const char = String.fromCodePoint(body.codePointAt(index)!);
    bytes.push(...Buffer.from(char, "utf8"));
    index += char.length;
  }
  return Buffer.from(bytes).toString("utf8");
}

export type TaskTreeLaneBaseCommit =
  | {
      readonly ok: true;
      /** The commit the lane's checkout is added from. */
      readonly commit: string;
      /** Which work it holds, for the lane's prompt and the merge turn, e.g. `bg-1 (draft)`. */
      readonly from: string;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Builds the commit a dependent lane starts from. Each source checkout is recorded as it is, uncommitted
 * and untracked (not ignored) files included, through a scratch index: the source's own index, files and
 * branch are not touched. Several sources are combined with `git merge-tree --write-tree`; when two of them
 * changed the same lines the lane is refused with `dependency_base_conflict` instead of starting on part
 * of its inputs. When the workspace lacks a new file of `base.newFiles`, the lane is refused with
 * `dependency_new_files_missing` instead of starting without that work.
 */
export async function commitTaskTreeLaneBase(input: {
  readonly workspaceRoot: string;
  readonly base: Extract<TaskTreeLaneBase, { readonly kind: "dependencies" }>;
}): Promise<TaskTreeLaneBaseCommit> {
  const scope = await taskTreeWorkspaceScope(input.workspaceRoot);
  if (scope === undefined) return { ok: false, reason: "not_git_workspace" };
  const topLevel = scope.topLevel;
  const missing = taskTreeMissingNewFiles(input.base.newFiles ?? [], input.workspaceRoot, scope);
  if (missing.length > 0) return { ok: false, reason: taskTreeNewFilesMissingReason(missing) };
  const labelled = [
    ...input.base.sources.map((source) => ({ label: `${source.taskId} (${source.nodeId})`, path: source.path })),
    ...(input.base.mergedTaskIds.length > 0
      ? [{ label: `the workspace, which holds the merge of ${input.base.mergedTaskIds.join(", ")}`, path: topLevel }]
      : []),
  ];
  const from = labelled.map((source) => source.label).join(" + ");
  const commits: string[] = [];
  try {
    for (const source of labelled) {
      commits.push(await snapshotCheckout(source.path, `omega: task-tree lane base from ${source.label}`));
    }
  } catch (error) {
    return { ok: false, reason: `dependency_base_failed:${errorSummary(error)}` };
  }
  let combined = commits[0]!;
  for (const next of commits.slice(1)) {
    let tree: string;
    try {
      tree = (await gitText(topLevel, ["merge-tree", "--write-tree", combined, next], GIT_SNAPSHOT_TIMEOUT_MS)).split("\n")[0]!.trim();
    } catch (error) {
      // merge-tree exits 1 when the inputs conflict, and fails outright on a git older than 2.38.
      const conflicted = (error as { exitCode?: number }).exitCode === 1;
      return { ok: false, reason: conflicted ? `dependency_base_conflict:${from}` : `dependency_base_failed:${errorSummary(error)}` };
    }
    combined = await gitText(topLevel, [
      ...LANE_BASE_IDENTITY, "commit-tree", tree, "-p", combined, "-p", next, "-m", `omega: task-tree lane base from ${from}`,
    ]);
  }
  return { ok: true, commit: combined, from };
}

/** A commit of `checkout` as it is now, with `HEAD` as its parent; nothing in the checkout changes. */
async function snapshotCheckout(checkout: string, message: string): Promise<string> {
  const scratchIndex = path.join(tmpdir(), `omega-lane-base-${createIdentifierSuffix()}.index`);
  try {
    const indexPath = path.resolve(checkout, await gitText(checkout, ["rev-parse", "--git-path", "index"]));
    if (existsSync(indexPath)) {
      // Starting from the checkout's own index keeps git's file-stat cache, so only changed files are hashed.
      await copyFile(indexPath, scratchIndex);
    }
    const env = { GIT_INDEX_FILE: scratchIndex };
    await gitText(checkout, ["add", "-A"], GIT_SNAPSHOT_TIMEOUT_MS, env);
    const tree = await gitText(checkout, ["write-tree"], GIT_SNAPSHOT_TIMEOUT_MS, env);
    const head = await gitText(checkout, ["rev-parse", "HEAD"]);
    return await gitText(checkout, [...LANE_BASE_IDENTITY, "commit-tree", tree, "-p", head, "-m", message]);
  } finally {
    await rm(scratchIndex, { force: true }).catch(() => undefined);
    await rm(`${scratchIndex}.lock`, { force: true }).catch(() => undefined);
  }
}

/** `/merge-task` from a subfolder of the repository: see `backgroundMergeWorkspaceNote`. */
export interface BackgroundMergeWorkspaceNote {
  /** For the merge turn's prompt: how the artifact's paths read from this workspace, and which it cannot write. */
  readonly prompt: string;
  readonly repositoryRoot: string;
  /** The lane's changed paths outside the workspace, from the repository root (empty when none is). */
  readonly outside: readonly string[];
  /** Set when `outside` is not empty: the command that redoes the lane's work from the repository root. */
  readonly continueCommand?: string;
}

export interface BackgroundMergeBatchPreview {
  readonly taskId: string;
  readonly artifactId: string;
  readonly status: "clean" | "conflict" | "unavailable";
  readonly paths: readonly string[];
  readonly conflicts?: readonly string[];
  readonly reason?: string;
}

/**
 * Preview several completed worktree lanes against the current workspace, in order, without changing either
 * checkout. `git merge-tree --write-tree` gives the same three-way conflict check a real merge would use while
 * keeping the preview disposable. A clean lane becomes the base for the next lane; a conflicted lane is skipped.
 */
export async function previewBackgroundMergeBatch(input: {
  readonly workspaceRoot: string;
  readonly tasks: readonly ChatBackgroundTask[];
}): Promise<readonly BackgroundMergeBatchPreview[]> {
  const scope = await taskTreeWorkspaceScope(input.workspaceRoot);
  if (scope === undefined) {
    return input.tasks.map((task) => ({
      taskId: task.id,
      artifactId: task.artifact?.id ?? `artifact-${task.id}`,
      status: "unavailable" as const,
      paths: [],
      reason: "not_git_workspace"
    }));
  }
  let combined: string;
  try {
    combined = await snapshotCheckout(scope.topLevel, "omega: background merge batch preview");
  } catch (error) {
    return input.tasks.map((task) => ({
      taskId: task.id,
      artifactId: task.artifact?.id ?? `artifact-${task.id}`,
      status: "unavailable" as const,
      paths: [],
      reason: `workspace_snapshot_failed:${errorSummary(error)}`
    }));
  }
  const previews: BackgroundMergeBatchPreview[] = [];
  for (const task of input.tasks) {
    const artifact = backgroundObjectField(task, "artifact");
    const artifactId = typeof artifact?.id === "string" ? artifact.id : `artifact-${task.id}`;
    const liveWorktree = backgroundObjectField(task, "worktree");
    const summary = backgroundObjectField(artifact, "worktree") ?? liveWorktree;
    const worktreePath = typeof liveWorktree?.path === "string" ? liveWorktree.path : undefined;
    const paths = statusPaths(typeof summary?.status === "string" ? summary.status : "");
    if (worktreePath === undefined || !existsSync(worktreePath)) {
      previews.push({
        taskId: task.id,
        artifactId,
        status: "unavailable",
        paths,
        reason: "worktree_released"
      });
      continue;
    }
    let lane: string;
    try {
      lane = await snapshotCheckout(worktreePath, `omega: background merge preview ${task.id}`);
    } catch (error) {
      previews.push({
        taskId: task.id,
        artifactId,
        status: "unavailable",
        paths,
        reason: `lane_snapshot_failed:${errorSummary(error)}`
      });
      continue;
    }
    try {
      const tree = (await gitText(scope.topLevel, ["merge-tree", "--write-tree", combined, lane], GIT_SNAPSHOT_TIMEOUT_MS)).split("\n")[0]?.trim();
      if (tree === undefined || tree.length === 0) {
        previews.push({ taskId: task.id, artifactId, status: "unavailable", paths, reason: "merge_preview_empty" });
        continue;
      }
      combined = await gitText(scope.topLevel, [
        ...LANE_BASE_IDENTITY, "commit-tree", tree, "-p", combined, "-p", lane,
        "-m", `omega: background merge batch preview through ${task.id}`
      ]);
      previews.push({ taskId: task.id, artifactId, status: "clean", paths });
    } catch (error) {
      const stderr = error instanceof Error && "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
      const conflicts = [...stderr.matchAll(/merge conflict in (.+)$/gim)].map((match) => match[1]!.trim());
      const conflictPaths = conflicts.length > 0 ? conflicts : paths;
      previews.push({
        taskId: task.id,
        artifactId,
        status: "conflict",
        paths,
        ...(conflictPaths.length > 0 ? { conflicts: conflictPaths } : {}),
        ...(conflictPaths.length === 0 ? { reason: errorSummary(error) } : {})
      });
    }
  }
  return previews;
}

/** Whether the workspace holds everything a lane changed, and the files it changed (workspace-relative; outside a subfolder workspace they are left out). */
export interface BackgroundLaneMergeState {
  readonly applied: boolean;
  readonly paths: readonly string[];
  /**
   * The files merging the lane now would still change (workspace-relative, `../x` outside a subfolder workspace);
   * `conflict` where both sides changed the same lines. Absent when git could not compare them.
   */
  readonly left?: readonly { readonly path: string; readonly conflict: boolean }[];
}

/**
 * Compares content, not paths: merging the lane's checkout (its commits, uncommitted and new files) into the
 * workspace as it is now must change nothing. A conflict, a git failure or a missing checkout reads as not applied.
 */
export async function backgroundLaneMergeState(
  workspaceRoot: string,
  worktree: Pick<ChatBackgroundWorktreeArtifact, "path" | "baseRef">
): Promise<BackgroundLaneMergeState> {
  const checkout = worktree.path;
  try {
    const scope = await taskTreeWorkspaceScope(workspaceRoot);
    if (scope === undefined || !isBackgroundWorktreePath(checkout) || !existsSync(checkout)) return { applied: false, paths: [] };
    const git = (...args: string[]) => gitText(scope.topLevel, args, GIT_SNAPSHOT_TIMEOUT_MS);
    const changedBetween = async (from: string, to: string): Promise<string[]> =>
      (await git("diff", "--no-renames", "--name-only", "-z", from, to)).split("\0").filter((file) => file.length > 0);
    // Two messages: equal trees with one message would be one commit, and the lane would read as unchanged.
    const workspace = await snapshotCheckout(scope.topLevel, "omega: background merge check, workspace");
    const lane = await snapshotCheckout(checkout, "omega: background merge check, lane");
    const [merged = "", ...conflicts] = (await execGit(
      ["-C", scope.topLevel, "merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", workspace, lane],
      { cwd: scope.topLevel, timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS, acceptExitCode: 1 }
    )).split("\0").filter((field) => field.length > 0);
    const conflicted = new Set(conflicts);
    const start = await git("merge-base", workspace, lane);
    // A lane that started from another lane's work also holds that lane's files: those are the other lane's to merge.
    const own = new Set(await changedBetween(worktree.baseRef, lane));
    const inherited = new Set((await changedBetween(start, worktree.baseRef)).filter((file) => !own.has(file)));
    const left = [...new Set([...await changedBetween(workspace, merged), ...conflicted])].filter((file) => !inherited.has(file));
    return {
      applied: conflicted.size === 0 && merged === await git("rev-parse", `${workspace}^{tree}`),
      paths: (await changedBetween(start, lane)).flatMap((file) => taskTreeWorkspacePath(file, scope.prefix) ?? []),
      left: left.sort().map((file) => ({
        path: path.posix.relative(`/${scope.prefix}`, `/${file}`),
        conflict: conflicted.has(file)
      }))
    };
  } catch {
    return { applied: false, paths: [] };
  }
}

/**
 * The lane's files still to merge. A file both sides changed is merged once a merge turn of this lane edited it: that
 * edit is its reviewed resolution. Where git could not compare (the checkout is gone, or git is older than 2.38), the
 * files the lane recorded are looked for one by one, and a file nothing shows to be merged is still to merge.
 */
export async function backgroundLaneLeftover(
  workspaceRoot: string,
  task: ChatBackgroundTask,
  merge: BackgroundLaneMergeState | undefined,
  edited: ReadonlySet<string>
): Promise<readonly string[]> {
  if (merge?.left !== undefined) {
    return merge.left.filter((file) => !(file.conflict && edited.has(file.path))).map((file) => file.path);
  }
  const receipt = task.artifact?.mergeReceipts?.at(-1);
  const scope = receipt?.status === "applied" ? undefined : await taskTreeWorkspaceScope(workspaceRoot);
  if (scope === undefined) return [];
  const recorded = (ownField(backgroundObjectField(task.artifact, "worktree") ?? { status: "" }, "status") ?? "").split("\n").flatMap((line) => statusPaths(line).map((file) => ({ line, file })));
  const files = receipt?.leftover?.map((file) => path.posix.join(scope.prefix, file)) ?? recorded.map((entry) => entry.file);
  const checkout = task.worktree?.path;
  return files.flatMap((file) => {
    const shown = path.posix.relative(`/${scope.prefix}`, `/${file}`);
    if (edited.has(shown) || (file.endsWith("/") && [...edited].some((edit) => edit.startsWith(`${shown}/`)))) return [];
    const here = path.join(scope.topLevel, file);
    const line = recorded.find((entry) => entry.file === file || (entry.file.endsWith("/") && file.startsWith(entry.file)))?.line ?? "";
    const held = checkout !== undefined && existsSync(checkout) && !file.endsWith("/")
      ? fileContent(path.join(checkout, file)) === fileContent(here)
      : /^ ?D/u.test(line) ? !existsSync(here) : /^(?:\?\?| ?A)/u.test(line) && existsSync(here);
    return held ? [] : [shown];
  });
}

function fileContent(file: string): string | undefined {
  try {
    return readFileSync(file, "latin1");
  } catch {
    return undefined;
  }
}

/**
 * `/merge-task` from a subfolder of the repository: the merge turn's file tools write only inside the subfolder, so
 * it cannot apply what the lane changed outside it. The note maps the artifact's paths (from the repository root) to
 * the workspace and names the ones outside it, with the same redo from the repository root a dependent lane's
 * `dependency_new_files_missing` refusal prints. `undefined` at the repository root or outside git.
 */
export async function backgroundMergeWorkspaceNote(workspaceRoot: string, task: ChatBackgroundTask): Promise<BackgroundMergeWorkspaceNote | undefined> {
  const artifact = backgroundObjectField(task, "artifact");
  const worktree = backgroundObjectField(artifact, "worktree") ?? backgroundObjectField(task, "worktree");
  if (worktree === undefined) return undefined;
  const status = ownField(worktree, "status");
  if (typeof status !== "string" || status.trim().length === 0) return undefined;
  const scope = await taskTreeWorkspaceScope(workspaceRoot);
  if (scope === undefined || scope.prefix === "") return undefined;
  const outside = statusPaths(status).filter((file) => taskTreeWorkspacePath(file, scope.prefix) === undefined);
  // A task-tree lane's task text is `nodeBackgroundTask`'s: its node's objective sits between the `Node` line and the
  // success criteria, and `/code <objective>` is the redo its dependent's refusal prints.
  const tree = task.origin?.source === "dispatch_task_tree";
  const objective = ((tree ? /\nNode [^\n]*\n\n([\s\S]*?)\n\nSuccess criteria:\n/u.exec(task.task)?.[1] : undefined) ?? task.task).replace(/\s+/gu, " ").trim();
  const drive = tree ? "/task-tree drive --until-done" : undefined;
  return {
    prompt: [
      `Workspace: this chat's workspace is the folder ${scope.prefix} of the repository at ${scope.topLevel}. The paths above are from the repository root: a path under ${scope.prefix} is that path without ${scope.prefix} here.`,
      ...(outside.length > 0 ? [`Outside this workspace, so this turn cannot write them (leave them and say so): ${outside.join(", ")}`] : []),
    ].join("\n"),
    repositoryRoot: scope.topLevel,
    outside,
    ...(outside.length > 0 ? { continueCommand: repositoryRootRedoCommand(scope.topLevel, [`/code ${objective}`], drive) } : {}),
  };
}

/** The `outside` and `continue` lines `/merge-task` prints for a lane with changes outside a subfolder workspace. */
export function formatBackgroundMergeOutsideLines(taskId: string, note: BackgroundMergeWorkspaceNote): string {
  if (note.continueCommand === undefined) return "";
  const shown = `${note.outside.slice(0, 3).join(", ")}${note.outside.length > 3 ? ` and ${note.outside.length - 3} more` : ""}`;
  const files = `${note.outside.length} file${note.outside.length === 1 ? "" : "s"}`;
  return [
    `    outside   ${taskId} changed ${files} outside this workspace, which this merge turn's file tools cannot write (${shown}; paths from the repository root ${JSON.stringify(note.repositoryRoot)})`,
    `    continue  ${note.continueCommand}`,
  ].join("\n") + "\n";
}

/** Every path a lane's recorded `git status --short` lists (a rename's new path), git's quoting undone. */
function statusPaths(status: string): string[] {
  return status.split("\n").flatMap((line) => {
    // summarizeBackgroundWorktree trims the status, so its first line can lose the leading space of ` M`.
    const entry = /^[ MADRCUT?!]{1,2} (.+)$/u.exec(line)?.[1];
    if (entry === undefined) return [];
    const arrow = entry.endsWith("\"") ? entry.lastIndexOf(" -> \"") : entry.lastIndexOf(" -> ");
    return [unquoteGitPath(arrow >= 0 ? entry.slice(arrow + 4) : entry)];
  });
}

function worktreeSummaryHasChanges(
  worktree: Pick<ChatBackgroundWorktreeArtifact, "status" | "diffStat" | "diffSummary">,
): boolean {
  return [ownField(worktree, "status"), ownField(worktree, "diffStat"), ownField(worktree, "diffSummary")]
    .some((value) => typeof value === "string" && value.trim().length > 0);
}

async function gitText(
  cwd: string,
  args: readonly string[],
  timeoutMs: number = GIT_METADATA_TIMEOUT_MS,
  env?: Readonly<Record<string, string>>,
): Promise<string> {
  return (await execGit(["-C", cwd, ...args], { cwd, timeoutMs, ...(env !== undefined ? { env } : {}) })).trim();
}

function errorSummary(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 160);
}
