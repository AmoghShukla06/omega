/**
 * Opt-in member copies for a CLI society run (`omega society run --member-copies`, the chat's `memberCopies`
 * society setting). OFF by default; with it off, nothing here runs.
 *
 * With it on, a run never works in the user's tree:
 *   - the run gets its own folder, `.omega/society-copies/<runId>`, in the workspace;
 *   - `root` there is a STAGING copy of the workspace, made with core's copy helper (in a git repository, a detached
 *     worktree). The society's `workDirectory` is that copy, so core gives each member of a wave its own copy of it
 *     (under `members`) and merges the copies back into it after the wave;
 *   - each child team of the tree gets its own copy, `teams/<childId>/root`, made from its parent's folder when the
 *     team starts, with its members' copies under `teams/<childId>/members`; when the parent's own turn comes, its
 *     finished teams are merged into the parent's folder (core's merge: never overwrites; a path changed differently
 *     is a conflict and keeps the bytes it had);
 *   - at the end, ONE approval card (the kind file edits use) shows the diff of the staging copy against the user's
 *     tree as it was at run start, and any conflicts with the folder that holds both versions. Approve applies the
 *     staged files with core's merge, which holds back a path the user changed during the run; deny leaves the user's
 *     tree as it is and keeps the staging copy, named in the status line.
 *
 * Members' file and shell tools are rooted in their own copy by the member runner (`tool-member-runner.ts`,
 * `memberCopyScope`), through the chat's own sandbox and approval path.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createSocietyWorkDirectoryCopy,
  mergeSocietyWorkDirectoryCopies,
  removeSocietyWorkDirectoryCopy,
  resolveSocietyMemberWorkDirectoryOptions,
  sameSocietyWorkDirectoryEntry,
  snapshotSocietyWorkDirectory,
  type ResolvedSocietyMemberWorkDirectoryOptions,
  type SocietyNodeLifecycleInput,
  type SocietyNodeTerminalLifecycleInput,
  type SocietyNodeWorkDirectory,
  type SocietyWorkDirectoryConflict,
  type SocietyWorkDirectoryCopy,
  type SocietyWorkDirectoryMerge,
  type SocietyWorkDirectoryReport,
  type SocietyWorkDirectorySnapshot,
} from "@omega/core";
import type { ChatConfirmRequest } from "../chat/types.js";
import {
  applyAcceptedSocietyReviews,
  createSocietyReviewQueue,
  type SocietyEvent,
  type SocietyReviewDiff,
  type SocietyReviewEntry,
  type SocietyReviewQueue,
  type SocietyReviewVerdict,
} from "./contract.js";
import { cutForDisplay } from "../display-cut.js";

/** Where a run's folder is made, relative to the workspace root. */
export const SOCIETY_COPIES_DIRECTORY = ".omega/society-copies";

/** The widths `--max-concurrent-subtasks` accepts with member copies. */
export const SOCIETY_MEMBER_COPIES_MIN_WIDTH = 2;
export const SOCIETY_MEMBER_COPIES_MAX_WIDTH = 32;

/** The integrating step's mode; the CLI's default is `"rewrite"`. */
export type SocietyMemberCopiesIntegratorMode = "verifier-only" | "rewrite";

/** The options a member-copies run passes core (`SocietyRuntimeOptions`). */
export interface SocietyMemberCopiesRuntimeOptions {
  readonly workDirectory: string;
  readonly memberWorkDirectories: { readonly parentDirectory: string };
  readonly integrate: true;
  readonly integratorMode: SocietyMemberCopiesIntegratorMode;
  readonly maxConcurrentSubtasks: number;
}

/** The staged copy against the user's tree as it was at run start, by relative path (`/` between parts). */
export interface SocietyStagedDiff {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

/** One open conflict: the path and where both versions are. */
export interface SocietyMemberCopiesConflict {
  readonly path: string;
  /** The line core's final answer gives this conflict. */
  readonly note: string;
  /** The folder holding the members' versions, when one was saved. */
  readonly conflictsDirectory?: string;
}

/** How a member-copies run ended for the user's tree. */
export interface SocietyMemberCopiesOutcome {
  readonly runId: string;
  /** Member copies merged (core's merge records with a merge, the child teams' merges included). */
  readonly mergedCopies: number;
  readonly diff: SocietyStagedDiff;
  readonly conflicts: readonly SocietyMemberCopiesConflict[];
  /** Whether an approval card was shown (none when nothing changed and nothing conflicted). */
  readonly asked: boolean;
  /** Whether the staged files were applied to the user's tree. */
  readonly approved: boolean;
  /** Paths applied to the user's tree. */
  readonly applied: readonly string[];
  /** Paths the apply held back because the user's tree changed them during the run. */
  readonly heldBack: readonly string[];
  /** The run's folder, when it was kept (deny, conflicts, a held-back path, or an error). */
  readonly kept?: string;
  /** The staging copy, when it was kept. */
  readonly stagingRoot?: string;
  /** The one status line: in the final answer and the society status. */
  readonly status: string;
  /** The per-member review decisions made after the run, when review was requested. */
  readonly review?: SocietyReviewQueue;
}

export type SocietyMemberCopiesReviewHandler =
  (queue: SocietyReviewQueue) => SocietyReviewQueue | Promise<SocietyReviewQueue>;

/** A run's member copies, from {@link startSocietyMemberCopies}. */
export interface SocietyMemberCopiesRun {
  readonly runId: string;
  readonly workspaceRoot: string;
  /** `.omega/society-copies/<runId>` in the workspace. */
  readonly runDirectory: string;
  /** `<runDirectory>/root`: the staging copy, the society's `workDirectory`. */
  readonly stagingRoot: string;
  /** `<runDirectory>/members`: where core makes the root team's member copies. */
  readonly membersDirectory: string;
  /** `<runDirectory>/teams`: each child team's folder. */
  readonly teamsDirectory: string;
  /** The options core is given (see {@link SocietyMemberCopiesRuntimeOptions}). */
  runtimeOptions(input: { readonly maxConcurrentSubtasks: number; readonly integratorMode?: SocietyMemberCopiesIntegratorMode }): SocietyMemberCopiesRuntimeOptions;
  /** The tree's `beforeNode` part: a child team gets its own copy of its parent's folder. */
  nodeStarted(input: SocietyNodeLifecycleInput): Promise<void>;
  /** The tree's `afterNode` part: a settled team may be merged into its parent's folder. */
  nodeSettled(input: SocietyNodeTerminalLifecycleInput): void;
  /** The tree's `nodeWorkDirectory`: the node's own folder, after its settled teams are merged into it. */
  nodeWorkDirectory(input: SocietyNodeLifecycleInput): Promise<SocietyNodeWorkDirectory | undefined>;
  /** The folder a node works in (the staging copy for the root), once the node has started. */
  folderOf(nodeId: string): string | undefined;
  /** The staged copy against the user's tree at run start. */
  stagedDiff(): Promise<SocietyStagedDiff>;
  /**
   * After the run: one approval card, then apply or keep. `reports` are core's work-directory reports of the run's
   * nodes; `confirm` shows the card (absent: nobody can approve, so nothing is applied).
   */
  settle(input: {
    readonly reports: readonly SocietyWorkDirectoryReport[];
    /** The run's agent.end, check and rollup events; read only when the run was started with `review`. */
    readonly events?: readonly SocietyEvent[];
    readonly confirm?: (request: ChatConfirmRequest) => Promise<boolean>;
  }): Promise<SocietyMemberCopiesOutcome>;
  /** On an error: what stayed, in one status line. Nothing is applied. */
  abandon(error: unknown): Promise<SocietyMemberCopiesOutcome>;
}

/** The names never copied, compared or merged beyond core's defaults: Omega's own state, where the copies live. */
const OMEGA_STATE = ".omega";

/**
 * The copies of a member-copies run hold no `.git`: a git worktree's `.git` points into the user's repository, so a
 * member's shell could change the user's branches, tags or config from its copy. `.git` is neither copied, compared
 * nor merged (an ignored name), and the run's folder holds a `.git` file naming no repository, so git run anywhere
 * under it stops there with "not a git repository" instead of finding the user's repository above it.
 */
function copyOptions(parentDirectory: string): ResolvedSocietyMemberWorkDirectoryOptions {
  const defaults = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory });
  return resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory,
    skipNames: [...defaults.skipNames].filter((name) => name !== ".git"),
    ignoreNames: [...defaults.ignoreNames, OMEGA_STATE, ".git"],
  });
}

/** The `.git` file at the top of a run's folder: git under it finds this, names no repository, and stops. */
const NO_REPOSITORY_GITFILE = "gitdir: /nonexistent/omega-society-copies-hold-no-repository\n";

function runGit(cwd: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 120_000 }, (error) => (error === null ? resolve() : reject(error)));
  });
}

/** Moves a fresh copy to `destination` (a worktree through git, so the repository follows it). */
async function placeCopy(copy: SocietyWorkDirectoryCopy, destination: string): Promise<SocietyWorkDirectoryCopy> {
  try {
    if (copy.worktree !== undefined) await runGit(copy.worktree.repository, ["worktree", "move", copy.path, destination]);
    else await rename(copy.path, destination);
  } catch (error) {
    await removeSocietyWorkDirectoryCopy(copy);
    throw error;
  }
  return { ...copy, path: destination };
}

/** A folder name for a node id: its own characters where they are safe, else a hex form of it. */
function folderName(nodeId: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(nodeId) && nodeId !== "." && nodeId !== ".."
    ? nodeId
    : `node-${Buffer.from(nodeId).toString("hex").slice(0, 64)}`;
}

function newRunId(): string {
  return `society-${new Date().toISOString().replace(/[-:]/gu, "").replace(/\..*$/u, "")}-${randomBytes(3).toString("hex")}`;
}

/** The line core's final answer gives a conflict (`composeSocietyFinalAnswer`). */
function conflictNote(conflict: SocietyWorkDirectoryConflict): string {
  const who = conflict.members.map((member) => `${member.memberId} (${member.subtaskId})`).join(" and ");
  return conflict.underConflict !== undefined
    ? `${conflict.path}: ${who} changed it under ${conflict.underConflict}, which is a conflict; it keeps the version from before their wave.`
    : conflict.taskDirectoryChanged === true
      ? `${conflict.path}: ${who} changed it while the work directory itself changed too; it keeps the version from before their wave.`
      : `${conflict.path}: ${who} changed it differently; it keeps the version from before their wave.`;
}

/** How the card names one staged path: a symbolic link with its target, an executable file as executable. */
function describeEntry(after: SocietyWorkDirectorySnapshot, relative: string): string {
  const entry = after.entries.get(relative);
  if (entry?.kind === "symlink") return `${relative} (symbolic link to ${entry.target})`;
  if (entry?.kind === "file" && (entry.mode & 0o111) !== 0) return `${relative} (executable)`;
  if (entry?.kind === "directory") return `${relative}/`;
  return relative;
}

function diffOf(before: SocietyWorkDirectorySnapshot, after: SocietyWorkDirectorySnapshot): SocietyStagedDiff {
  const added: string[] = [], changed: string[] = [], removed: string[] = [];
  const shown = (entries: SocietyWorkDirectorySnapshot["entries"], relative: string): boolean => {
    const entry = entries.get(relative);
    if (entry?.kind !== "directory") return true;
    // A folder is listed only when nothing listed under it says so already.
    const prefix = `${relative}/`;
    return ![...entries.keys()].some((other) => other.startsWith(prefix));
  };
  for (const [relative, entry] of after.entries) {
    const was = before.entries.get(relative);
    if (was === undefined) { if (shown(after.entries, relative)) added.push(describeEntry(after, relative)); }
    else if (!sameSocietyWorkDirectoryEntry(was, entry) && !(was.kind === "directory" && entry.kind === "directory")) changed.push(describeEntry(after, relative));
  }
  for (const relative of before.entries.keys()) {
    if (!after.entries.has(relative) && shown(before.entries, relative)) removed.push(relative);
  }
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

function diffSize(diff: SocietyStagedDiff): number {
  return diff.added.length + diff.changed.length + diff.removed.length;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The status line's first half: what core merged, and the conflicts. */
function mergeLine(mergedCopies: number, conflicts: readonly SocietyMemberCopiesConflict[]): string {
  const merged = `Merged ${plural(mergedCopies, "member copy", "member copies")}`;
  if (conflicts.length === 0) return `${merged}. No conflicts.`;
  const folders = [...new Set(conflicts.flatMap((conflict) => conflict.conflictsDirectory !== undefined ? [conflict.conflictsDirectory] : []))];
  const where = folders.length > 0 ? folders.join(", ") : "their paths, as they were at run start";
  return `${merged}; ${plural(new Set(conflicts.map((conflict) => conflict.path)).size, "file had conflicts", "files had conflicts")}, kept at ${where}.`;
}

/** The approval card: the diff against the user's tree at run start, and any conflicts. */
export function societyMemberCopiesApprovalRequest(input: {
  readonly run: Pick<SocietyMemberCopiesRun, "runId" | "workspaceRoot" | "stagingRoot" | "runDirectory">;
  readonly diff: SocietyStagedDiff;
  readonly conflicts: readonly SocietyMemberCopiesConflict[];
  readonly mergedCopies: number;
}): ChatConfirmRequest {
  const { run, diff, conflicts } = input;
  const lines = [
    `Society run ${run.runId}: ${mergeLine(input.mergedCopies, conflicts)}`,
    `Staged copy: ${run.stagingRoot}`,
    `Changes against your tree as it was at run start (${plural(diffSize(diff), "file", "files")}):`,
    ...diff.added.map((relative) => `  added    ${relative}`),
    ...diff.changed.map((relative) => `  changed  ${relative}`),
    ...diff.removed.map((relative) => `  removed  ${relative}`),
  ];
  if (diffSize(diff) === 0) lines.push("  (none)");
  if (conflicts.length > 0) {
    const folders = [...new Set(conflicts.flatMap((conflict) => conflict.conflictsDirectory !== undefined ? [conflict.conflictsDirectory] : []))];
    lines.push(`Open conflicts (${conflicts.length}): your tree keeps these paths as they are; approving does not change them.`);
    lines.push(...conflicts.map((conflict) => `  conflict ${conflict.note}`));
    if (folders.length > 0) lines.push(`Both versions are saved in ${folders.join(", ")}.`);
  }
  lines.push(`Approve applies the staged files to ${run.workspaceRoot}. Deny leaves your tree as it is and keeps the staged copy at ${run.stagingRoot}.`);
  return {
    command: `apply ${plural(diffSize(diff), "staged file change", "staged file changes")} from society run ${run.runId}`,
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    tool: "society_member_copies",
    detail: lines.join("\n"),
    grants: [],
    workspaceContained: true,
  };
}

/** The member copies a report's merges count: each record with something merged or conflicted, not left unmerged. */
function mergedCopiesOf(merges: readonly SocietyWorkDirectoryMerge[]): number {
  return merges.filter((merge) => merge.notMerged === undefined && (merge.merged.length > 0 || merge.conflicted.length > 0)).length;
}

function reviewDiffOf(merge: SocietyWorkDirectoryMerge): SocietyReviewDiff {
  const added: string[] = [], changed: string[] = [], removed: string[] = [];
  for (const change of merge.merged) {
    if (change.change === "added") added.push(change.path);
    else if (change.change === "deleted") removed.push(change.path);
    else changed.push(change.path);
  }
  return {
    added: added.sort(),
    changed: changed.sort(),
    removed: removed.sort(),
    ...(merge.conflicted.length > 0 ? { conflicted: [...merge.conflicted].sort() } : {}),
  };
}

function eventMemberId(event: SocietyEvent): string | undefined {
  if (event.kind === "agent.start" || event.kind === "agent.delta" || event.kind === "agent.tool" || event.kind === "agent.end") return event.agentId;
  if (event.kind === "check" || event.kind === "rollup") return event.memberId;
  return undefined;
}

function verdictForMemberCopy(merge: SocietyWorkDirectoryMerge, memberEvents: readonly SocietyEvent[]): SocietyReviewVerdict {
  if (merge.notMerged !== undefined || merge.failed !== undefined || merge.conflicted.length > 0) return "failed";
  if (memberEvents.some((event) => event.kind === "agent.end" && !event.ok)) return "failed";
  const checks = memberEvents.filter((event): event is Extract<SocietyEvent, { readonly kind: "check" }> => event.kind === "check");
  if (checks.some((event) => event.ok === false)) return "failed";
  if (checks.some((event) => event.verified === false)) return "unverified";
  if (checks.some((event) => event.ok === true && event.verified !== false)) return "verified";
  return "unverified";
}

/** Builds the post-run queue from member-copy reports and check/rollup events. */
export function societyMemberCopyReviewQueue(
  reports: readonly SocietyWorkDirectoryReport[],
  events: readonly SocietyEvent[] = [],
): SocietyReviewQueue {
  const rollups = new Map<string, string>();
  const byMember = new Map<string, SocietyEvent[]>();
  for (const event of events) {
    if (event.kind === "rollup") rollups.set(event.memberId ?? event.nodeId, event.summary);
    const memberId = eventMemberId(event);
    if (memberId === undefined) continue;
    const own = byMember.get(memberId);
    if (own === undefined) byMember.set(memberId, [event]);
    else own.push(event);
  }
  const entries: SocietyReviewEntry[] = reports.flatMap((report) => report.merges.map((merge) => ({
    id: `${merge.memberId}:${merge.subtaskId}:${merge.waveIndex}`,
    memberId: merge.memberId,
    nodeId: report.path,
    subtaskId: merge.subtaskId,
    verdict: verdictForMemberCopy(merge, byMember.get(merge.memberId) ?? []),
    rollup: rollups.get(merge.memberId) ?? rollups.get(report.path) ?? "No rollup recorded.",
    diff: reviewDiffOf(merge),
    decision: "pending" as const,
  })));
  return createSocietyReviewQueue(entries);
}

/** Applies only rows the review queue accepted; rejected and pending rows are never handed to the merger. */
export async function mergeAcceptedSocietyMemberCopies(
  queue: SocietyReviewQueue,
  merge: (entry: SocietyReviewEntry) => void | Promise<void>,
): Promise<SocietyReviewQueue> {
  return applyAcceptedSocietyReviews(queue, merge);
}

/**
 * Starts a run's member copies: makes `.omega/society-copies/<runId>` in the workspace, snapshots the workspace (Omega's
 * own `.omega` state is left out) and makes the staging copy at `<runDirectory>/root` with core's copy helper.
 *
 * @throws Error - When the workspace cannot be snapshotted (over core's copy limits, for example) or the copy cannot
 * be made; the run's folder is removed first.
 */
export async function startSocietyMemberCopies(input: {
  readonly workspaceRoot: string;
  readonly runId?: string;
  /**
   * A per-member review after the run, in place of the one change card. Only then is a run-start copy kept, to
   * restore the paths of rows the review did not accept.
   */
  readonly review?: SocietyMemberCopiesReviewHandler;
}): Promise<SocietyMemberCopiesRun> {
  const review = input.review;
  const workspaceRoot = path.resolve(input.workspaceRoot);
  const runId = input.runId ?? newRunId();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(runId)) throw new TypeError(`a society run id is letters, digits, ".", "_" and "-", not ${JSON.stringify(runId)}`);
  const runDirectory = path.join(workspaceRoot, SOCIETY_COPIES_DIRECTORY, runId);
  const membersDirectory = path.join(runDirectory, "members");
  const teamsDirectory = path.join(runDirectory, "teams");
  const options = copyOptions(runDirectory);
  let startSnapshot: SocietyWorkDirectorySnapshot;
  let base: SocietyWorkDirectoryCopy | undefined;
  let staging: SocietyWorkDirectoryCopy;
  await mkdir(membersDirectory, { recursive: true });
  try {
    await writeFile(path.join(runDirectory, ".git"), NO_REPOSITORY_GITFILE, { flag: "wx" });
    await mkdir(teamsDirectory, { recursive: true });
    startSnapshot = await snapshotSocietyWorkDirectory(workspaceRoot, options);
    if (review !== undefined) base = await placeCopy(await createSocietyWorkDirectoryCopy(startSnapshot, options), path.join(runDirectory, "base"));
    staging = await placeCopy(await createSocietyWorkDirectoryCopy(startSnapshot, options), path.join(runDirectory, "root"));
  } catch (error) {
    await rm(runDirectory, { recursive: true, force: true });
    throw error;
  }
  const stagingRoot = staging.path;

  interface Folder { readonly path: string; readonly members: string; readonly copy?: SocietyWorkDirectoryCopy }
  interface PendingTeam { readonly nodeId: string; readonly copy: SocietyWorkDirectoryCopy; readonly snapshot: SocietyWorkDirectorySnapshot }
  const folders = new Map<string, Folder>();
  const parents = new Map<string, string>();
  const pendingTeams = new Map<string, PendingTeam[]>();
  const parentSnapshots = new Map<string, SocietyWorkDirectorySnapshot>();
  const settledNodes = new Map<string, SocietyNodeTerminalLifecycleInput["outcome"]>();
  const teamMerges: SocietyWorkDirectoryMerge[] = [];
  const teamConflicts: SocietyWorkDirectoryConflict[] = [];
  let teamConflictsDirectory: string | undefined;
  let teamWave = 0;
  const runOptions = copyOptions(runDirectory);

  const folderOf = (nodeId: string): Folder | undefined => folders.get(nodeId);

  /**
   * Merges a node's settled teams into its folder, each team's own settled teams first (a helper team the tree grew
   * after its parent's turn included). Teams copied from one state of the folder merge together, so two teams that
   * changed one path differently are a conflict. A canceled team's copy is not merged. Every merged copy is removed.
   */
  const mergeSettledTeamsInto = async (nodeId: string): Promise<void> => {
    const folder = folderOf(nodeId);
    const pending = pendingTeams.get(nodeId) ?? [];
    const settled = pending.filter((team) => settledNodes.has(team.nodeId));
    if (folder === undefined || settled.length === 0) return;
    pendingTeams.set(nodeId, pending.filter((team) => !settled.includes(team)));
    for (const team of settled) await mergeSettledTeamsInto(team.nodeId);
    const merging = settled.filter((team) => settledNodes.get(team.nodeId) !== "canceled");
    for (const snapshot of [...new Set(merging.map((team) => team.snapshot))]) {
      const group = merging.filter((team) => team.snapshot === snapshot);
      const outcome = await mergeSocietyWorkDirectoryCopies({
        snapshot,
        copies: group.map((team) => ({ subtaskId: `team ${team.nodeId}`, memberId: team.nodeId, copy: team.copy })),
        waveIndex: teamWave++,
        options: runOptions,
        ...(teamConflictsDirectory !== undefined ? { conflictsDirectory: teamConflictsDirectory } : {}),
      });
      teamConflictsDirectory = outcome.conflictsDirectory ?? teamConflictsDirectory;
      teamMerges.push(...outcome.merges);
      teamConflicts.push(...outcome.conflicts);
    }
    parentSnapshots.delete(nodeId);
    for (const team of settled) await removeSocietyWorkDirectoryCopy(team.copy);
  };

  const removeTeams = async (): Promise<void> => {
    for (const [, teams] of pendingTeams) for (const team of teams) await removeSocietyWorkDirectoryCopy(team.copy);
    pendingTeams.clear();
  };

  const stagedDiff = async (): Promise<SocietyStagedDiff> => diffOf(startSnapshot, await snapshotSocietyWorkDirectory(stagingRoot, options));

  const restoreUnacceptedPaths = async (queue: SocietyReviewQueue, base: SocietyWorkDirectoryCopy): Promise<void> => {
    const accepted = new Set(queue.entries.filter((entry) => entry.decision === "accepted").flatMap((entry) => [
      ...entry.diff.added, ...entry.diff.changed, ...entry.diff.removed,
    ]));
    const unaccepted = new Set(queue.entries.filter((entry) => entry.decision !== "accepted").flatMap((entry) => [
      ...entry.diff.added, ...entry.diff.changed, ...entry.diff.removed,
    ]));
    for (const relative of unaccepted) {
      if (accepted.has(relative)) continue;
      const destination = path.resolve(stagingRoot, relative);
      const root = path.resolve(stagingRoot);
      if (destination !== root && !destination.startsWith(`${root}${path.sep}`)) continue;
      await rm(destination, { recursive: true, force: true });
      const source = path.resolve(base.path, relative);
      const baseRoot = path.resolve(base.path);
      if (source === baseRoot || !source.startsWith(`${baseRoot}${path.sep}`)) continue;
      try {
        await mkdir(path.dirname(destination), { recursive: true });
        await cp(source, destination, { recursive: true, force: true, dereference: false });
      } catch {
        // An added path was not present at run start; removing it above is the desired restoration.
      }
    }
  };

  const conflictsOf = (reports: readonly SocietyWorkDirectoryReport[]): SocietyMemberCopiesConflict[] => [
    ...reports.flatMap((report) => report.conflicts.filter((conflict) => conflict.resolved !== true).map((conflict) => ({ conflict, folder: report.conflictsDirectory }))),
    ...teamConflicts.map((conflict) => ({ conflict, folder: teamConflictsDirectory })),
  ].map(({ conflict, folder }) => ({
    path: conflict.path,
    note: conflictNote(conflict),
    ...(folder !== undefined && conflict.members.some((member) => member.savedPath !== undefined) ? { conflictsDirectory: folder } : {}),
  }));

  const run: SocietyMemberCopiesRun = {
    runId,
    workspaceRoot,
    runDirectory,
    stagingRoot,
    membersDirectory,
    teamsDirectory,
    runtimeOptions: (width) => ({
      workDirectory: stagingRoot,
      memberWorkDirectories: { parentDirectory: membersDirectory },
      integrate: true,
      integratorMode: width.integratorMode ?? "rewrite",
      maxConcurrentSubtasks: width.maxConcurrentSubtasks,
    }),
    folderOf: (nodeId) => folderOf(nodeId)?.path,
    nodeStarted: async (node) => {
      if (node.parentId === undefined) {
        folders.set(node.nodeId, { path: stagingRoot, members: membersDirectory });
        return;
      }
      parents.set(node.nodeId, node.parentId);
      const parent = folderOf(node.parentId);
      if (parent === undefined) throw new Error(`society member copies: team ${node.nodeId} started before its parent ${node.parentId}`);
      // Every team of one parent copies the parent's folder as it was before any of them merged back.
      let snapshot = parentSnapshots.get(node.parentId);
      if (snapshot === undefined) {
        snapshot = await snapshotSocietyWorkDirectory(parent.path, options);
        parentSnapshots.set(node.parentId, snapshot);
      }
      const teamDirectory = path.join(teamsDirectory, folderName(node.nodeId));
      const members = path.join(teamDirectory, "members");
      await mkdir(members, { recursive: true });
      const copy = await placeCopy(await createSocietyWorkDirectoryCopy(snapshot, copyOptions(teamDirectory)), path.join(teamDirectory, "root"));
      folders.set(node.nodeId, { path: copy.path, members, copy });
      const siblings = pendingTeams.get(node.parentId) ?? [];
      siblings.push({ nodeId: node.nodeId, copy, snapshot });
      pendingTeams.set(node.parentId, siblings);
    },
    nodeSettled: (node) => { settledNodes.set(node.nodeId, node.outcome); },
    nodeWorkDirectory: async (node) => {
      const folder = folderOf(node.nodeId) ?? (node.parentId === undefined ? { path: stagingRoot, members: membersDirectory } : undefined);
      if (folder === undefined) return undefined;
      // This node's settled teams come back into its folder here, before its own turn: the integrating step of the teams.
      await mergeSettledTeamsInto(node.nodeId);
      return { workDirectory: folder.path, memberWorkDirectories: { parentDirectory: folder.members } };
    },
    stagedDiff,
    settle: async ({ reports, events = [], confirm }) => {
      // A team the tree grew after the root's own turn settles before the run ends: its work comes back here.
      for (const [nodeId, folder] of folders) if (folder.path === stagingRoot) await mergeSettledTeamsInto(nodeId);
      await removeTeams();
      const conflicts = conflictsOf(reports);
      const mergedCopies = reports.reduce((sum, report) => sum + mergedCopiesOf(report.merges), 0) + mergedCopiesOf(teamMerges);
      const diff = await stagedDiff();
      const keptLine = (why: string): string => `${why}; your tree is as it was, and the staged copy is kept at ${stagingRoot}.`;
      if (diffSize(diff) === 0 && conflicts.length === 0) {
        if (base !== undefined) await removeSocietyWorkDirectoryCopy(base);
        await removeSocietyWorkDirectoryCopy(staging);
        await rm(runDirectory, { recursive: true, force: true });
        return { runId, mergedCopies, diff, conflicts, asked: false, approved: false, applied: [], heldBack: [],
          status: `${mergeLine(mergedCopies, conflicts)} No file changed, so nothing was applied.` };
      }
      // Without a review: the one change card, exactly as it was. A declined or failed card applies nothing.
      let reviewQueue: SocietyReviewQueue | undefined;
      let approved = false;
      if (review === undefined) {
        if (confirm !== undefined) {
          try { approved = (await confirm(societyMemberCopiesApprovalRequest({ run, diff, conflicts, mergedCopies }))) === true; } catch { approved = false; }
        }
      } else {
        const queue = societyMemberCopyReviewQueue(reports, events);
        try { reviewQueue = await review(queue); } catch { reviewQueue = queue; }
        approved = reviewQueue.entries.some((entry) => entry.decision === "accepted");
      }
      if (!approved) {
        const why = review !== undefined ? "Not applied: the review accepted nothing"
          : confirm === undefined ? "Not applied: nobody could answer the change card" : "Not applied: the change card was declined";
        return { runId, mergedCopies, diff, conflicts, asked: confirm !== undefined || review !== undefined, approved: false, applied: [], heldBack: [],
          kept: runDirectory, stagingRoot, ...(reviewQueue !== undefined ? { review: reviewQueue } : {}), status: `${mergeLine(mergedCopies, conflicts)} ${keptLine(why)}` };
      }
      // Rebuild the staging view from the run-start copy for rows the review left pending or rejected.
      if (reviewQueue !== undefined && base !== undefined) {
        await restoreUnacceptedPaths(reviewQueue, base);
        await removeSocietyWorkDirectoryCopy(base);
      }
      // Core's merge of the staged copy into the user's tree: a path the user changed during the run is held back.
      const applied = await mergeSocietyWorkDirectoryCopies({
        snapshot: startSnapshot,
        copies: [{ subtaskId: "staged", memberId: "integrator", copy: staging }],
        waveIndex: 0,
        options: runOptions,
      });
      const record = applied.merges[0];
      const appliedPaths = (record?.merged ?? []).map((change) => change.path).sort();
      const heldBack = [...new Set([...applied.conflicts.map((conflict) => conflict.path), ...(record?.failed ?? []).map((failure) => failure.path)])].sort();
      const failed = record?.notMerged;
      const keep = conflicts.length > 0 || heldBack.length > 0 || failed !== undefined;
      if (!keep) {
        await removeSocietyWorkDirectoryCopy(staging);
        await rm(runDirectory, { recursive: true, force: true });
      }
      const appliedLine = failed !== undefined
        ? `Not applied: ${failed}; the staged copy is kept at ${stagingRoot}.`
        : heldBack.length > 0
          ? `Applied ${plural(appliedPaths.length, "file", "files")} to your tree; ${heldBack.join(", ")} changed in your tree during the run, so ${heldBack.length === 1 ? "it was" : "they were"} not applied, and the staged copy is kept at ${stagingRoot}.`
          : `Applied ${plural(appliedPaths.length, "file", "files")} to your tree${keep ? `; the run's folder is kept at ${runDirectory}` : ""}.`;
      return { runId, mergedCopies, diff, conflicts, asked: true, approved: failed === undefined, applied: appliedPaths, heldBack,
        ...(keep ? { kept: runDirectory, stagingRoot } : {}), ...(reviewQueue !== undefined ? { review: reviewQueue } : {}),
        status: `${mergeLine(mergedCopies, conflicts)} ${appliedLine}` };
    },
    abandon: async (error) => {
      await removeTeams().catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      return { runId, mergedCopies: 0, diff: { added: [], changed: [], removed: [] }, conflicts: [], asked: false, approved: false,
        applied: [], heldBack: [], kept: runDirectory, stagingRoot,
        status: `The member copies stopped (${cutForDisplay(message.replace(/\s+/gu, " "), 200)}); nothing more was applied to your tree, and the staged copy is kept at ${stagingRoot}.` };
    },
  };
  return run;
}

/**
 * Every work-directory report of a society tree's nodes (core's `SocietyRunResult.workDirectory`), root first.
 */
export function societyTreeWorkDirectoryReports(node: { readonly runResult: { readonly workDirectory?: SocietyWorkDirectoryReport }; readonly subResults: ReadonlyMap<string, unknown> }): SocietyWorkDirectoryReport[] {
  const own = node.runResult.workDirectory !== undefined ? [node.runResult.workDirectory] : [];
  return [...own, ...[...node.subResults.values()].flatMap((child) => societyTreeWorkDirectoryReports(child as typeof node))];
}

/** Parses `--max-concurrent-subtasks <2-32>`; undefined when absent, NaN when not a whole number in range. */
export function parseSocietyMemberCopiesWidth(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[1-9][0-9]*$/u.test(raw)) return Number.NaN;
  const width = Number(raw);
  return width >= SOCIETY_MEMBER_COPIES_MIN_WIDTH && width <= SOCIETY_MEMBER_COPIES_MAX_WIDTH ? width : Number.NaN;
}

/** `text` ending with a member-copies run's status line (once); `text` as it is without one. */
export function withSocietyMemberCopiesStatus(text: string, outcome: Pick<SocietyMemberCopiesOutcome, "status"> | undefined): string {
  if (outcome === undefined) return text;
  const trimmed = text.trimEnd();
  if (trimmed.endsWith(outcome.status)) return text;
  return trimmed.length > 0 ? `${trimmed}\n\n${outcome.status}` : outcome.status;
}
