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
import { lstat, mkdir, rename, writeFile } from "node:fs/promises";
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
  type SocietyWorkDirectoryMerge, type SocietyWorkDirectoryMergeFailure,
  type SocietyWorkDirectoryReport,
  type SocietyWorkDirectorySnapshot,
} from "@omega/core";
import type { ChatConfirmRequest } from "../chat/types.js";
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
  readonly memberWorkDirectories: { readonly parentDirectory: string } & SocietyMemberCopiesLimits;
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
  /** The other approved paths that could not be applied, with why; the user's tree keeps what it had at them. */
  readonly notApplied?: readonly SocietyWorkDirectoryMergeFailure[];
  /** Members' changes that never reached the staged copy, with why and whose they were. */
  readonly leftOut?: readonly SocietyWorkDirectoryMergeFailure[];
  /** The run's folder, when it was kept (deny, conflicts, a held-back path, or an error) or could not be removed. */
  readonly kept?: string;
  /** The staging copy, when it was kept. */
  readonly stagingRoot?: string;
  /** The one status line: in the final answer and the society status. */
  readonly status: string;
}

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
function copyOptions(parentDirectory: string, limits: SocietyMemberCopiesLimits = {}): ResolvedSocietyMemberWorkDirectoryOptions {
  const defaults = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory });
  return resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory, ...limits,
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

/** Removes a run's folder, read-only folders in it included; false when some of it is left. Never throws. */
async function removeRunDirectory(runDirectory: string): Promise<boolean> {
  await removeSocietyWorkDirectoryCopy({ path: runDirectory, given: new Map() });
  return lstat(runDirectory).then(() => false, () => true);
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
    ? `${shownName(conflict.path)}: ${who} changed it under ${shownName(conflict.underConflict)}, which is a conflict; it keeps the version from before their wave.`
    : conflict.taskDirectoryChanged === true
      ? `${shownName(conflict.path)}: ${who} changed it while the work directory itself changed too; it keeps the version from before their wave.`
      : `${shownName(conflict.path)}: ${who} changed it differently; it keeps the version from before their wave.`;
}

/** How the card names one staged path: a symbolic link with its target, an executable file as executable. */
function describeEntry(after: SocietyWorkDirectorySnapshot, relative: string): string {
  const entry = after.entries.get(relative);
  const name = shownName(relative);
  if (entry?.kind === "symlink") return `${name} (symbolic link to ${shownName(entry.target)})`;
  if (entry?.kind === "file" && (entry.mode & 0o111) !== 0) return `${name} (executable)`;
  if (entry?.kind === "directory") return `${name}/`;
  return name;
}

/** What `after` changed against `before`, leaving out the paths in `without`. */
function diffOf(before: SocietyWorkDirectorySnapshot, after: SocietyWorkDirectorySnapshot, without: ReadonlySet<string> = new Set()): SocietyStagedDiff {
  const added: string[] = [], changed: string[] = [], removed: string[] = [];
  const shown = (entries: SocietyWorkDirectorySnapshot["entries"], relative: string): boolean => {
    const entry = entries.get(relative);
    if (entry?.kind !== "directory") return true;
    // A folder is listed only when nothing listed under it says so already.
    const prefix = `${relative}/`;
    return ![...entries.keys()].some((other) => other.startsWith(prefix) && !without.has(other));
  };
  for (const [relative, entry] of after.entries) {
    const was = before.entries.get(relative);
    if (without.has(relative)) continue;
    if (was === undefined) { if (shown(after.entries, relative)) added.push(describeEntry(after, relative)); }
    else if (!sameSocietyWorkDirectoryEntry(was, entry) && !(was.kind === "directory" && entry.kind === "directory")) changed.push(describeEntry(after, relative));
  }
  for (const relative of before.entries.keys()) {
    if (!without.has(relative) && !after.entries.has(relative) && shown(before.entries, relative)) removed.push(shownName(relative));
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
  /** Staged changes that cannot be applied as the user's tree is now, with why. */
  readonly blocked?: readonly SocietyWorkDirectoryMergeFailure[];
  /** Members' changes that are not in the staged copy, with why. */
  readonly leftOut?: readonly SocietyWorkDirectoryMergeFailure[];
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
  const { blocked = [], leftOut = [] } = input;
  const named = (what: string) => (failure: SocietyWorkDirectoryMergeFailure): string => `  ${what} ${shownName(failure.path)}: ${shownName(failure.reason)}`;
  if (blocked.length > 0) {
    lines.push(`Cannot be applied (${blocked.length}): your tree keeps these paths, unless what stops them is gone when you approve.`);
    lines.push(...blocked.map(named("blocked ")));
  }
  if (leftOut.length > 0) {
    lines.push(`Left out (${leftOut.length}): these changes by members are not in the staged copy, so approving does not apply them.`);
    lines.push(...leftOut.map(named("left out")));
  }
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

/**
 * Starts a run's member copies: makes `.omega/society-copies/<runId>` in the workspace, snapshots the workspace (Omega's
 * own `.omega` state is left out) and makes the staging copy at `<runDirectory>/root` with core's copy helper.
 *
 * @throws Error - When the workspace cannot be snapshotted (over core's copy limits, for example) or the copy cannot
 * be made; the run's folder is removed first.
 */
export async function startSocietyMemberCopies(input: { readonly workspaceRoot: string; readonly runId?: string; readonly copiesDirectory?: string; readonly limits?: SocietyMemberCopiesLimits }): Promise<SocietyMemberCopiesRun> {
  const workspaceRoot = path.resolve(input.workspaceRoot);
  const runId = input.runId ?? newRunId();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(runId)) throw new TypeError(`a society run id is letters, digits, ".", "_" and "-", not ${JSON.stringify(runId)}`);
  const runDirectory = path.join(path.resolve(workspaceRoot, input.copiesDirectory ?? SOCIETY_COPIES_DIRECTORY), runId);
  const membersDirectory = path.join(runDirectory, "members");
  const teamsDirectory = path.join(runDirectory, "teams");
  const options = copyOptions(runDirectory, input.limits);
  let startSnapshot: SocietyWorkDirectorySnapshot;
  let staging: SocietyWorkDirectoryCopy;
  await mkdir(membersDirectory, { recursive: true });
  try {
    await writeFile(path.join(runDirectory, ".git"), NO_REPOSITORY_GITFILE, { flag: "wx" });
    await mkdir(teamsDirectory, { recursive: true });
    startSnapshot = await snapshotSocietyWorkDirectory(workspaceRoot, options);
    staging = await placeCopy(await createSocietyWorkDirectoryCopy(startSnapshot, options), path.join(runDirectory, "root"));
  } catch (error) {
    await removeRunDirectory(runDirectory);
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
  const runOptions = copyOptions(runDirectory, input.limits);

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
      memberWorkDirectories: { parentDirectory: membersDirectory, ...input.limits },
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
      const copy = await placeCopy(await createSocietyWorkDirectoryCopy(snapshot, copyOptions(teamDirectory, input.limits)), path.join(teamDirectory, "root"));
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
      return { workDirectory: folder.path, memberWorkDirectories: { parentDirectory: folder.members, ...input.limits } };
    },
    stagedDiff,
    settle: async ({ reports, confirm }) => {
      // A team the tree grew after the root's own turn settles before the run ends: its work comes back here.
      for (const [nodeId, folder] of folders) if (folder.path === stagingRoot) await mergeSettledTeamsInto(nodeId);
      await removeTeams();
      const conflicts = conflictsOf(reports);
      const mergedCopies = reports.reduce((sum, report) => sum + mergedCopiesOf(report.merges), 0) + mergedCopiesOf(teamMerges);
      const staged = await snapshotSocietyWorkDirectory(stagingRoot, options);
      const apply = (dryRun: boolean) => mergeSocietyWorkDirectoryCopies({
        snapshot: startSnapshot,
        copies: [{ subtaskId: "staged", memberId: "integrator", copy: staging, expected: staged }],
        waveIndex: 0,
        options: runOptions,
        dryRun,
      });
      const check = await apply(true);
      const blocked = [...check.conflicts.map((conflict) => ({ path: conflict.path, reason: heldReason(conflict) })), ...(check.merges[0]?.failed ?? [])];
      const leftOut = leftOutOf([...reports.flatMap((report) => report.merges), ...teamMerges]);
      const leftOutLine = leftOut.length > 0 ? ` Left out, as they could not be merged: ${failureList(leftOut)}.` : "";
      const diff = diffOf(startSnapshot, staged, new Set(blocked.map((failure) => failure.path)));
      const leftoverLine = `The run's folder could not be removed, so it is left at ${runDirectory}; you can delete it.`;
      const keptLine = (why: string): string => `${why}; your tree is as it was, and the staged copy is kept at ${stagingRoot}.`;
      if (diffSize(diff) === 0 && conflicts.length === 0 && blocked.length > 0) {
        return { runId, mergedCopies, diff, conflicts, asked: false, approved: false, applied: [], heldBack: [], notApplied: blocked, ...(leftOut.length > 0 ? { leftOut } : {}), kept: runDirectory, stagingRoot,
          status: `${mergeLine(mergedCopies, conflicts)} ${keptLine(`Not applied: ${failureList(blocked)}`)}${leftOutLine}` };
      }
      if (diffSize(diff) === 0 && conflicts.length === 0) {
        await removeSocietyWorkDirectoryCopy(staging);
        const left = await removeRunDirectory(runDirectory) ? "" : ` ${leftoverLine}`;
        const unmerged = [...reports.flatMap((report) => report.merges), ...teamMerges]
          .filter((merge) => merge.notMerged !== undefined || (merge.failed?.length ?? 0) > 0).length;
        const why = unmerged > 0 ? `A change in ${plural(unmerged, "member copy", "member copies")} could not be merged` : "No file changed";
        return { runId, mergedCopies, diff, conflicts, asked: false, approved: false, applied: [], heldBack: [], ...(leftOut.length > 0 ? { leftOut } : {}),
          status: `${mergeLine(mergedCopies, conflicts)} ${why}, so nothing was applied.${leftOutLine}${left}` };
      }
      const request = societyMemberCopiesApprovalRequest({ run, diff, conflicts, mergedCopies, blocked, leftOut });
      let approved = false;
      if (confirm !== undefined) {
        try { approved = (await confirm(request)) === true; } catch { approved = false; }
      }
      // What is applied is what the card listed: a staged copy that changed since is not.
      const changed = approved && !sameSnapshot(staged, await snapshotSocietyWorkDirectory(stagingRoot, options));
      if (!approved || changed) {
        const why = confirm === undefined ? "Not applied: nobody could answer the change card"
          : changed ? "Not applied: the staged copy changed while the change card was open" : "Not applied: the change card was not approved";
        return { runId, mergedCopies, diff, conflicts, asked: confirm !== undefined, approved: false, applied: [], heldBack: [], ...(leftOut.length > 0 ? { leftOut } : {}),
          kept: runDirectory, stagingRoot, status: `${mergeLine(mergedCopies, conflicts)} ${keptLine(why)}${leftOutLine}` };
      }
      // Core's merge of the staged copy into the user's tree: a path the user changed during the run is held back.
      const applied = await apply(false);
      const record = applied.merges[0];
      const appliedPaths = (record?.merged ?? []).map((change) => change.path).sort();
      const heldBack = applied.conflicts.filter((conflict) => conflict.underConflict === undefined).map((conflict) => conflict.path).sort();
      const notApplied = [...applied.conflicts.filter((conflict) => conflict.underConflict !== undefined)
        .map((conflict) => ({ path: conflict.path, reason: heldReason(conflict) })), ...(record?.failed ?? [])];
      const failed = record?.notMerged;
      const keep = conflicts.length > 0 || heldBack.length > 0 || notApplied.length > 0 || failed !== undefined;
      let left = "";
      if (!keep) {
        await removeSocietyWorkDirectoryCopy(staging);
        if (!(await removeRunDirectory(runDirectory))) left = ` ${leftoverLine}`;
      }
      const appliedLine = failed !== undefined
        ? `Not applied: ${failed}; the staged copy is kept at ${stagingRoot}.`
        : heldBack.length + notApplied.length > 0
          ? `Applied ${plural(appliedPaths.length, "file", "files")} to your tree; ${[
            ...(heldBack.length > 0 ? [`${heldBack.map(shownName).join(", ")} changed in your tree during the run, so ${heldBack.length === 1 ? "it was" : "they were"} not applied`] : []),
            ...(notApplied.length > 0 ? [`${plural(notApplied.length, "file", "files")} could not be applied: ${failureList(notApplied)}`] : []),
          ].join("; ")}. The staged copy is kept at ${stagingRoot}.`
          : `Applied ${plural(appliedPaths.length, "file", "files")} to your tree${keep ? `; the run's folder is kept at ${runDirectory}` : ""}.`;
      return { runId, mergedCopies, diff, conflicts, asked: true, approved: failed === undefined, applied: appliedPaths, heldBack, ...(notApplied.length > 0 ? { notApplied } : {}), ...(leftOut.length > 0 ? { leftOut } : {}),
        ...(keep ? { kept: runDirectory, stagingRoot } : left !== "" ? { kept: runDirectory } : {}), status: `${mergeLine(mergedCopies, conflicts)} ${appliedLine}${leftOutLine}${left}` };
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

/** A path as one entry on the card: one with a line break or another control character is quoted, with it escaped. */
function shownName(name: string): string {
  return hasHiddenApprovalText(name) || /[\n\t]/u.test(name) ? stringifyTerminalSafeJson(name) : name;
}

/** Why the user's tree keeps a path at the apply: it changed there during the run, or a folder above it did. */
function heldReason(conflict: SocietyWorkDirectoryConflict): string {
  return conflict.underConflict !== undefined
    ? `it is under ${conflict.underConflict}, which changed in your tree during the run`
    : "it changed in your tree during the run";
}
/** The changes core's merges could not bring in, or a whole copy that was not merged, with why and whose they were. */
function leftOutOf(merges: readonly SocietyWorkDirectoryMerge[]): SocietyWorkDirectoryMergeFailure[] {
  return merges.flatMap((merge) => [
    ...(merge.notMerged !== undefined ? [{ path: `the copy of ${merge.memberId} (${merge.subtaskId})`, reason: merge.notMerged }] : []),
    ...(merge.failed ?? []).map((failure) => ({ path: failure.path, reason: `${failure.reason}; changed by ${merge.memberId} (${merge.subtaskId})` })),
  ]);
}
/** The paths that were not applied, each with why: the first ten, then how many more. */
function failureList(failures: readonly SocietyWorkDirectoryMergeFailure[]): string {
  const more = failures.length - 10;
  return `${failures.slice(0, 10).map((failure) => `${shownName(failure.path)} (${shownName(failure.reason)})`).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
function sameSnapshot(left: SocietyWorkDirectorySnapshot, right: SocietyWorkDirectorySnapshot): boolean {
  return left.entries.size === right.entries.size && left.skipped.length === right.skipped.length
    && [...left.entries].every(([relative, entry]) => sameSocietyWorkDirectoryEntry(entry, right.entries.get(relative)));
}

/**
 * The most a workspace may hold for a run to copy it (core's `maxFiles` and `maxBytes`; defaults 20,000 files and
 * 256 MiB). `omega society run --copies-max-files` and `--copies-max-mb` set them, to any value.
 */
export interface SocietyMemberCopiesLimits {
  readonly maxFiles?: number;
  readonly maxBytes?: number;
}

// Imported at the end so the cited lines above keep their numbers.
import { hasHiddenApprovalText, stringifyTerminalSafeJson } from "../chat/terminal-text-sanitizer.js";
