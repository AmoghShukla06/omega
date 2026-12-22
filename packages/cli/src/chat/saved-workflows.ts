// SUB-4: saved workflows as chat commands. A saved workflow is exactly the JSON `AgentWorkflow` that
// `omega workflow run` accepts (parseAgentWorkflow + validateAgentWorkflow, as cli-main.ts does); no new
// schema. Files live in `<workspace>/.omega/workflows/*.workflow.json` (admitted only when the directory
// trust posture allows relaxations, the same gate as workspace subagents) and in
// `<omega home>/workflows/*.workflow.json` (operator-owned, not gated). Each loads as `/<name>`.
// A workflow never shadows a built-in: `reserved` decides, and a reserved name is skipped with a note.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import path from "node:path";
import { parseAgentWorkflow, validateAgentWorkflow, type AgentWorkflow, type JsonValue } from "@omega/core";
import { connectHomeDir } from "../connect/store.js";
import { ownField, regExpTest } from "../own-fields.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";

export const SAVED_WORKFLOWS_DIR = path.join(".omega", "workflows");
export const SAVED_WORKFLOW_SUFFIX = ".workflow.json";
export const CHAT_SAVED_WORKFLOW_PROTOCOL = "omega-chat-saved-workflow/v1";

/** Files over this size are skipped (`too_large`), by their lstat size before any read and by the bytes read. */
export const SAVED_WORKFLOW_MAX_BYTES = 512 * 1024;
const SAVED_WORKFLOW_NAME = /^[a-z][a-z0-9-]{0,47}$/;

export function isSavedWorkflowName(value: string): boolean {
  return regExpTest(SAVED_WORKFLOW_NAME, value);
}

export interface SavedWorkflowDescriptor {
  /** `/<name>` */
  readonly command: string;
  readonly name: string;
  readonly summary: string;
  readonly scope: "workspace" | "user";
  /** Absolute path of the `.workflow.json` file. */
  readonly path: string;
  readonly workflow: AgentWorkflow;
}

export interface SavedWorkflowLoadNote {
  readonly path: string;
  readonly reason:
    | "invalid_json"
    | "invalid_workflow"
    | "invalid_name"
    | "too_large"
    | "symlink"
    | "not_regular_file"
    | "shadows_builtin"
    | "shadowed_by_workspace"
    | "directory_reduced";
  readonly message: string;
}

/** The part of an lstat result the loader checks before it reads a file. */
export interface SavedWorkflowFileStat {
  readonly size: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface SavedWorkflowIo {
  readonly readDir?: (dir: string) => readonly string[];
  /** Stats a candidate without following a symlink. Default: lstatSync. */
  readonly lstat?: (file: string) => SavedWorkflowFileStat;
  /** Default: opens without following a symlink or blocking on a FIFO, and reads at most one byte past the cap. */
  readonly readFile?: (file: string) => string;
  /** The environment naming the Omega home (user scope and the directory-trust log). Default: process.env. */
  readonly env?: NodeJS.ProcessEnv;
}

/** `<omega home>/workflows`, honouring OMEGA_HOME and OMEGA_PROFILE. */
export function userWorkflowsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "workflows");
}

/**
 * The saved workflows of `workspaceRoot` and of the user's Omega home. Workspace wins over user on the
 * same name; a name `reserved` claims (built-ins, aliases, extensions, palette tokens) is skipped.
 */
export function loadSavedWorkflows(
  workspaceRoot: string,
  reserved: (token: string) => boolean,
  io: SavedWorkflowIo = {}
): { readonly accepted: readonly SavedWorkflowDescriptor[]; readonly notes: readonly SavedWorkflowLoadNote[] } {
  const env = io.env ?? process.env;
  const readDir = io.readDir ?? ((dir: string) => readdirSync(dir));
  const accepted: SavedWorkflowDescriptor[] = [];
  const notes: SavedWorkflowLoadNote[] = [];
  const taken = new Set<string>();

  const scan = (dir: string, scope: SavedWorkflowDescriptor["scope"]) => {
    const files = listWorkflowFiles(dir, readDir);
    if (files.length === 0) return;
    if (scope === "workspace" && !directoryTrustAllowsRelaxations({ workspaceRoot, env })) {
      notes.push({
        path: dir,
        reason: "directory_reduced",
        message: `workflows: ${files.length} saved workflow${files.length === 1 ? "" : "s"} in ${SAVED_WORKFLOWS_DIR} not loaded: this directory runs reduced.`
      });
      return;
    }
    for (const file of files) {
      const full = path.join(dir, file);
      const name = file.slice(0, -SAVED_WORKFLOW_SUFFIX.length);
      const note = (reason: SavedWorkflowLoadNote["reason"], detail: string) =>
        notes.push({ path: full, reason, message: `workflows: skipped ${file} (${scope}): ${detail}` });
      if (!isSavedWorkflowName(name)) {
        note("invalid_name", "the name must be lower-case letters, digits and dashes, starting with a letter (at most 48).");
        continue;
      }
      const command = `/${name}`;
      if (reserved(command)) {
        note("shadows_builtin", `${command} is a built-in command; a saved workflow never shadows it.`);
        continue;
      }
      if (taken.has(command)) {
        note("shadowed_by_workspace", `the workspace workflow ${command} takes precedence.`);
        continue;
      }
      const loaded = loadSavedWorkflowFile(full, io);
      if (!loaded.ok) {
        note(loaded.reason, loaded.detail);
        continue;
      }
      const { workflow } = loaded;
      taken.add(command);
      accepted.push({
        command,
        name,
        summary: `workflow: ${workflow.name ?? workflow.id} (${scope})`,
        scope,
        path: full,
        workflow
      });
    }
  };

  scan(path.join(workspaceRoot, SAVED_WORKFLOWS_DIR), "workspace");
  scan(userWorkflowsDir(env), "user");
  return { accepted, notes };
}

/** Resolve a saved workflow target at the moment it is scheduled, using the same trust and validation gates as chat. */
export function resolveSavedWorkflowTarget(
  workspaceRoot: string,
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  reserved: (token: string) => boolean = () => false
): SavedWorkflowDescriptor | undefined {
  return loadSavedWorkflows(workspaceRoot, reserved, { env }).accepted.find((workflow) => workflow.command === command);
}

export type SavedWorkflowFileResult =
  | { readonly ok: true; readonly workflow: AgentWorkflow }
  | { readonly ok: false; readonly reason: "invalid_json" | "invalid_workflow" | "too_large" | "symlink" | "not_regular_file"; readonly detail: string };

/** Parse and validate one workflow value. Importers use this same schema gate as file discovery. */
export function parseSavedWorkflowValue(json: unknown): SavedWorkflowFileResult {
  try {
    const workflow = parseAgentWorkflow(json);
    const errors = validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error");
    if (errors.length > 0) {
      return {
        ok: false,
        reason: "invalid_workflow",
        detail: `not a valid workflow: ${errors.slice(0, 3).map((issue) => `${issue.path} ${issue.message}`).join("; ")}`
      };
    }
    return { ok: true, workflow };
  } catch (error) {
    return { ok: false, reason: "invalid_workflow", detail: `not a valid workflow: ${errorMessage(error)}` };
  }
}

/** Parse and validate workflow JSON text without touching the filesystem. */
export function parseSavedWorkflowText(raw: string): SavedWorkflowFileResult {
  if (Buffer.byteLength(raw, "utf8") > SAVED_WORKFLOW_MAX_BYTES) {
    return { ok: false, reason: "too_large", detail: `larger than ${SAVED_WORKFLOW_MAX_BYTES / 1024} KiB.` };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: "invalid_json", detail: `not valid JSON: ${errorMessage(error)}` };
  }
  return parseSavedWorkflowValue(json);
}

/** Reads one exact path with the same file and definition checks at discovery and approval. */
export function loadSavedWorkflowFile(file: string, io: Pick<SavedWorkflowIo, "lstat" | "readFile"> = {}): SavedWorkflowFileResult {
  const tooLarge = { ok: false, reason: "too_large", detail: `larger than ${SAVED_WORKFLOW_MAX_BYTES / 1024} KiB.` } as const;
  let raw: string;
  try {
    const stat = (io.lstat ?? lstatSync)(file);
    if (stat.isSymbolicLink()) return { ok: false, reason: "symlink", detail: "a symlink is not followed; save the workflow as a regular file." };
    if (!stat.isFile()) return { ok: false, reason: "not_regular_file", detail: "not a regular file." };
    if (stat.size > SAVED_WORKFLOW_MAX_BYTES) return tooLarge;
    raw = (io.readFile ?? readWorkflowFile)(file);
  } catch (error) {
    return { ok: false, reason: "invalid_json", detail: `could not be read: ${errorMessage(error)}` };
  }
  return parseSavedWorkflowText(raw);
}

/** The workflow input for `/<name> <args>`: a JSON object or array when the args parse as one, else the text. */
export function savedWorkflowInput(args: string): JsonValue {
  const text = args.trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text) as JsonValue;
    } catch {
      // Not JSON: the text itself is the input.
    }
  }
  return text;
}

/**
 * A workflow file's text: opened without following a symlink and without blocking on a FIFO, then the descriptor
 * must be a regular file within the cap, and the read stops one byte past the cap even if the file grows (the
 * loader's byte check then refuses it). This covers a file swapped after the lstat check.
 */
function readWorkflowFile(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = error !== null && typeof error === "object" ? ownField(error as NodeJS.ErrnoException, "code") : undefined;
    if (code === "ELOOP" || code === "EMLINK") throw new Error("a symlink is not followed");
    throw error;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error("not a regular file");
    if (opened.size > SAVED_WORKFLOW_MAX_BYTES) throw new Error(`larger than ${SAVED_WORKFLOW_MAX_BYTES / 1024} KiB`);
    const buffer = Buffer.alloc(SAVED_WORKFLOW_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

function listWorkflowFiles(dir: string, readDir: (dir: string) => readonly string[]): string[] {
  try {
    return [...readDir(dir)].filter((name) => name.endsWith(SAVED_WORKFLOW_SUFFIX) || name.toLowerCase().endsWith(SAVED_WORKFLOW_SUFFIX)).sort();
  } catch {
    return [];
  }
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}
