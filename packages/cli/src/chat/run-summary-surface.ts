import { execFile } from "node:child_process";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { ChatEditDelta, ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const execFileAsync = promisify(execFile);
const RUN_SUMMARY_PROTOCOL = "omega-chat-run-summary/v0" as const;
const MAX_DISPLAY_ITEMS = 50;

export interface RunSummaryGitFile {
  readonly status: string;
  readonly path: string;
}

export interface RunSummaryCommit {
  readonly sha: string;
  readonly subject: string;
}

export interface RunSummaryLane {
  readonly id: string;
  readonly target: string;
  readonly status: string;
  readonly task: string;
}

export interface ChatRunSummary {
  readonly protocol: typeof RUN_SUMMARY_PROTOCOL;
  readonly generatedAt: string;
  readonly session: {
    readonly startedAt?: string;
    readonly editedFiles: number;
  };
  readonly files: {
    readonly edited: readonly string[];
    readonly git: readonly RunSummaryGitFile[];
    readonly extras: readonly RunSummaryGitFile[];
  };
  readonly commits: readonly RunSummaryCommit[];
  readonly lanes: readonly RunSummaryLane[];
  readonly actions: {
    readonly keep: readonly string[];
    readonly discard: readonly string[];
    readonly export: string;
  };
  readonly boundary: {
    readonly modelTurn: false;
    readonly writes: false;
    readonly readsSecrets: false;
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
}

export interface RunSummarySlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly getDeltas: () => readonly ChatEditDelta[];
  readonly getBackgroundTasks: () => readonly ChatBackgroundTask[];
  readonly getSessionStartedAt?: () => string | undefined;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

type RunSummaryArgs =
  | { readonly ok: true; readonly json: boolean; readonly exportPath?: string }
  | { readonly ok: false; readonly json: boolean; readonly reason: string };

export function createRunSummarySlashCommand<Ctx>(
  input: RunSummarySlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/run-summary",
    summary: "review this run's edits, commits, lanes, and extra files",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/run-summary",
    run: async (line) => {
      const args = parseRunSummaryArgs(line, input.json);
      if (!args.ok) {
        writeOut(input.io, formatRunSummaryArgumentError(args.reason, args.json));
        return;
      }
      const summary = await buildRunSummary(input);
      if (args.exportPath !== undefined) {
        const destination = await exportRunSummary(input.workspaceRoot, args.exportPath, summary);
        if (destination === undefined) {
          writeOut(input.io, formatRunSummaryExportError(args.exportPath, args.json));
          return;
        }
        writeOut(input.io, formatRunSummary(summary, args.json, destination));
        return;
      }
      writeOut(input.io, formatRunSummary(summary, args.json));
    },
  };
}

export async function buildRunSummary(input: RunSummarySlashCommandInput): Promise<ChatRunSummary> {
  const edited = unique(input.getDeltas().map((delta) => delta.path));
  const startedAt = input.getSessionStartedAt?.();
  const git = await readGitSnapshot(input.workspaceRoot, startedAt);
  const generated = await readGeneratedFiles(input.workspaceRoot, startedAt);
  const lanes = input.getBackgroundTasks().map((task) => ({
    id: task.id,
    target: task.target,
    status: task.status,
    task: task.task,
  }));
  const extras = uniqueRunFiles([
    ...git.files.filter((file) => isExtraFile(file.path)),
    ...generated,
  ]);
  const workflowReceipt = input.getLastWorkflowReceipt?.();
  return {
    protocol: RUN_SUMMARY_PROTOCOL,
    generatedAt: new Date().toISOString(),
    session: {
      ...(startedAt !== undefined ? { startedAt } : {}),
      editedFiles: edited.length,
    },
    files: {
      edited,
      git: git.files,
      extras,
    },
    commits: git.commits,
    lanes,
    actions: buildActions(git.files, extras),
    boundary: {
      modelTurn: false,
      writes: false,
      readsSecrets: false,
    },
    ...(workflowReceipt !== undefined
      ? { workflow: buildWorkflowCockpitSummary(workflowReceipt) }
      : {}),
  };
}

export function formatRunSummary(
  summary: ChatRunSummary,
  json: boolean,
  exportedTo?: string,
): string {
  const receipt = exportedTo === undefined ? summary : { ...summary, exportedTo };
  if (json) {
    return `${JSON.stringify({ runSummary: receipt })}\n`;
  }
  const workflow =
    summary.workflow !== undefined
      ? [`    workflow     : ${formatWorkflowCockpitSummary(summary.workflow)}`]
      : [];
  return [
    "",
    "  run summary:",
    `    edited       : ${summary.files.edited.length} file(s)${summary.files.edited.length === 0 ? "" : ` (${summary.files.edited.join(", ")})`}`,
    `    git changes  : ${summary.files.git.length}`,
    `    commits      : ${summary.commits.length}`,
    ...(summary.commits.length > 0
      ? summary.commits
          .slice(0, MAX_DISPLAY_ITEMS)
          .map((commit) => `      ${commit.sha.slice(0, 8)} ${commit.subject}`)
      : ["      none recorded in this session"]),
    `    lanes        : ${summary.lanes.length}`,
    ...(summary.lanes.length > 0
      ? summary.lanes
          .slice(0, MAX_DISPLAY_ITEMS)
          .map((lane) => `      ${lane.id} ${lane.status} · ${lane.target}`)
      : ["      none"]),
    `    extras       : ${summary.files.extras.length}`,
    ...(summary.files.extras.length > 0
      ? summary.files.extras
          .slice(0, MAX_DISPLAY_ITEMS)
          .map((file) => `      ${file.status} ${file.path}`)
      : ["      none detected"]),
    `    keep         : ${summary.actions.keep.join(" | ")}`,
    `    discard      : ${summary.actions.discard.join(" | ")}`,
    `    export       : ${summary.actions.export}`,
    ...(exportedTo !== undefined ? [`    exported     : ${exportedTo}`] : []),
    ...workflow,
    "    boundary     : local read-only summary | no model turn | no secret reads",
    "",
  ].join("\n");
}

async function readGitSnapshot(
  workspaceRoot: string,
  startedAt: string | undefined,
): Promise<{
  readonly files: readonly RunSummaryGitFile[];
  readonly commits: readonly RunSummaryCommit[];
}> {
  const files = await readGitFiles(workspaceRoot);
  const commits = await readGitCommits(workspaceRoot, startedAt);
  return { files, commits };
}

async function readGitFiles(workspaceRoot: string): Promise<readonly RunSummaryGitFile[]> {
  try {
    const result = await execFileAsync(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      {
        cwd: workspaceRoot,
        maxBuffer: 1024 * 1024,
      },
    );
    return parsePorcelainZ(result.stdout);
  } catch {
    return [];
  }
}

/** `XY path\0` entries, unquoted; a rename or copy is `XY new\0old\0`, and the row keeps the new path. */
function parsePorcelainZ(stdout: string): RunSummaryGitFile[] {
  const fields = stdout.split("\0");
  const files: RunSummaryGitFile[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    files.push({ status, path: entry.slice(3) });
    if (status.includes("R") || status.includes("C")) index += 1;
  }
  return files;
}

/** A path as one literal shell word, so a suggested `/run` line never redirects, expands or splits on it. */
function shellQuotePath(value: string): string {
  return /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

async function readGeneratedFiles(
  workspaceRoot: string,
  startedAt: string | undefined,
): Promise<readonly RunSummaryGitFile[]> {
  const roots = [".tool-output", ".omega/backups", ".omega/reports", ".omega/state"];
  const found: RunSummaryGitFile[] = [];
  const since = startedAt === undefined ? undefined : Date.parse(startedAt);
  const visit = async (relative: string): Promise<void> => {
    const absolute = path.join(workspaceRoot, relative);
    let entries;
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        await visit(child);
        continue;
      }
      if (since !== undefined) {
        try {
          const fileStat = await stat(path.join(workspaceRoot, child));
          if (fileStat.mtimeMs < since) continue;
        } catch {
          continue;
        }
      }
      found.push({ status: "generated", path: child });
    }
  };
  for (const root of roots) await visit(root);
  return found;
}

async function readGitCommits(
  workspaceRoot: string,
  startedAt: string | undefined,
): Promise<readonly RunSummaryCommit[]> {
  const args = ["log", "--format=%H%x09%s"];
  if (startedAt !== undefined) args.push(`--since=${startedAt}`);
  try {
    const result = await execFileAsync("git", args, { cwd: workspaceRoot, maxBuffer: 1024 * 1024 });
    return result.stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        const [sha = "", ...subjectParts] = line.split("\t");
        return { sha, subject: subjectParts.join("\t") };
      });
  } catch {
    return [];
  }
}

function buildActions(
  files: readonly RunSummaryGitFile[],
  extras: readonly RunSummaryGitFile[],
): ChatRunSummary["actions"] {
  const changed = files.slice(0, MAX_DISPLAY_ITEMS).map((file) => shellQuotePath(file.path));
  const keep = changed.length > 0 ? [`/run git add -- ${changed.join(" ")}`] : ["nothing to stage"];
  const discard =
    extras.length > 0
      ? [`/run git clean -nd -- ${extras.map((file) => shellQuotePath(file.path)).join(" ")}`]
      : ["review /diff, then /run git restore -- <path>"];
  return {
    keep,
    discard,
    export: "/run-summary --export .omega/run-summary.json",
  };
}

function isExtraFile(filePath: string): boolean {
  const normalized = filePath.toLowerCase().replaceAll("\\", "/");
  return (
    normalized.includes(".tool-output/") ||
    normalized.includes("/backups/") ||
    normalized.endsWith(".bak") ||
    (normalized.includes("/.omega/") &&
      (normalized.includes("report") || normalized.includes("state")))
  );
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function uniqueRunFiles(values: readonly RunSummaryGitFile[]): readonly RunSummaryGitFile[] {
  const seen = new Set<string>();
  return values.filter((file) => {
    if (seen.has(file.path)) return false;
    seen.add(file.path);
    return true;
  });
}

function parseRunSummaryArgs(line: string, globalJson: boolean): RunSummaryArgs {
  const args = line.trim().split(/\s+/).slice(1);
  let json = globalJson;
  let exportPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      json = true;
    } else if (
      arg === "--export" &&
      exportPath === undefined &&
      args[index + 1] !== undefined &&
      args[index + 1] !== "--json"
    ) {
      exportPath = args[++index];
    } else {
      return { ok: false, json, reason: "expected only --json or --export <path>" };
    }
  }
  return { ok: true, json, ...(exportPath !== undefined ? { exportPath } : {}) };
}

async function exportRunSummary(
  workspaceRoot: string,
  requestedPath: string,
  summary: ChatRunSummary,
): Promise<string | undefined> {
  const destination = path.resolve(workspaceRoot, requestedPath);
  const root = path.resolve(workspaceRoot);
  if (destination !== root && !destination.startsWith(`${root}${path.sep}`)) return undefined;
  try {
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, `${JSON.stringify({ runSummary: summary }, null, 2)}\n`, "utf8");
    return path.relative(root, destination) || path.basename(destination);
  } catch {
    return undefined;
  }
}

function formatRunSummaryArgumentError(reason: string, json: boolean): string {
  const receipt = {
    protocol: "omega-chat-command-error/v0",
    command: "/run-summary",
    reason,
    valid: ["--json", "--export <path>"],
  };
  return json
    ? `${JSON.stringify({ commandError: receipt })}\n`
    : `\n  Command not run: /run-summary ${reason}.\n  Try: /run-summary --json or /run-summary --export .omega/run-summary.json\n\n`;
}

function formatRunSummaryExportError(requestedPath: string, json: boolean): string {
  const receipt = {
    protocol: RUN_SUMMARY_PROTOCOL,
    exported: false,
    path: requestedPath,
    reason: "path must be inside the workspace and writable",
  };
  return json
    ? `${JSON.stringify({ runSummary: receipt })}\n`
    : `\n  Could not export run summary to ${requestedPath}; use a writable path inside the workspace.\n\n`;
}
