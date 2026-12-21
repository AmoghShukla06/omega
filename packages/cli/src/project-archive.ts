import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDurableRunRecord, type DurableRunRecord, type JsonObject } from "@omega/core";
import { knownSecretValues, stringifyRedacted } from "./connect/known-secret-values.js";
import { projectChatConfigPath } from "./chat/config.js";
import { openChatSessionStore, resolveSessionStorePath } from "./chat/session-controls.js";
import { chatSessionStoreV2Root } from "./chat/session-store-v2.js";
import { regExpTest } from "./own-fields.js";

export const PROJECT_ARCHIVE_PROTOCOL = "omega-project-snapshot/v1" as const;
const WORKSPACE_PLACEHOLDER = "$OMEGA_WORKSPACE";
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 10_000;
const CONFIG_KEYS = new Set([
  "backend",
  "model",
  "maxRetries",
  "plain",
  "learning",
  "memoryBlocks",
  "verifyGate",
  "verifyMode",
  "mcpDeferLoading",
  "telemetry",
  "thinking",
  "permissionMode",
  "societyAuto",
  "preactionDeny",
  "tokenBudget",
  "costBudgetUsd",
  "terminalPreferences",
  "browser",
  "gateway",
  "instructions",
  "setup",
]);
const DROPPED_KEYS =
  /^(?:mcpServers|connectors?|skills?|memory(?:Store|Path)?|(?:external)?RunHistory)$/iu;
const SECRET_KEY =
  /(?:api[-_]?key|secret|password|passwd|credential|authorization|cookie|private[-_]?key|access[-_]?token|refresh[-_]?token|token$)/iu;
const SECRET_VALUE =
  /(?:api[-_]?key|secret|password|passwd|credential|authorization|cookie|private[-_]?key)\s*(?:[:=]|\bis\b)|(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{16,}|Bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/u;
interface ProjectArchive {
  readonly protocol: typeof PROJECT_ARCHIVE_PROTOCOL;
  readonly createdAt: string;
  readonly sourceProject: string;
  readonly config?: Record<string, unknown>;
  readonly sessions: readonly DurableRunRecord[];
}

interface ProjectCommandIo {
  readonly cwd?: string;
  readonly print?: (line: string) => void;
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeKey(key: string): boolean {
  return key !== "__proto__" && key !== "prototype" && key !== "constructor";
}

function remapText(
  value: string,
  sourceRoot: string | undefined,
  targetRoot: string | undefined,
): string {
  if (sourceRoot !== undefined && path.isAbsolute(value)) {
    const resolvedSource = path.resolve(sourceRoot);
    const resolvedValue = path.resolve(value);
    const destination = targetRoot ?? WORKSPACE_PLACEHOLDER;
    if (resolvedValue === resolvedSource) return destination;
    if (resolvedValue.startsWith(`${resolvedSource}${path.sep}`)) {
      return path.join(destination, path.relative(resolvedSource, resolvedValue));
    }
  }
  return targetRoot === undefined ? value : value.replaceAll(WORKSPACE_PLACEHOLDER, targetRoot);
}

function sanitizeValue(
  value: unknown,
  sourceRoot?: string,
  targetRoot?: string,
  omitWorktrees = false,
): unknown {
  if (typeof value === "string") {
    const remapped =
      sourceRoot === undefined && targetRoot === undefined
        ? value
        : remapText(value, sourceRoot, targetRoot);
    return regExpTest(SECRET_VALUE, remapped) ? "[redacted]" : remapped;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeValue(entry, sourceRoot, targetRoot, omitWorktrees));
  }
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (
      !safeKey(key) ||
      (omitWorktrees && key === "worktree") ||
      regExpTest(DROPPED_KEYS, key) ||
      regExpTest(SECRET_KEY, key)
    )
      continue;
    result[key] = sanitizeValue(child, sourceRoot, targetRoot, omitWorktrees);
  }
  return result;
}

function safeJson<T>(value: T, sourceRoot?: string, targetRoot?: string, omitWorktrees = false): T {
  const sanitized = sanitizeValue(value, sourceRoot, targetRoot, omitWorktrees);
  return JSON.parse(JSON.stringify(sanitized)) as T;
}

function projectConfig(value: unknown, sourceRoot: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const selected: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (CONFIG_KEYS.has(key) && !regExpTest(DROPPED_KEYS, key) && !regExpTest(SECRET_KEY, key)) {
      selected[key] = sanitizeValue(child, sourceRoot, undefined, false);
    }
  }
  return JSON.parse(stringifyRedacted(selected, [])) as Record<string, unknown>;
}

function archiveMetadata(record: DurableRunRecord, sourceRoot: string): JsonObject {
  const source = record.metadata ?? {};
  const metadata: Record<string, unknown> = {};
  for (const key of [
    "chatSessionId",
    "chatSessionProtocol",
    "projectId",
    "userId",
    "sessionTitle",
    "transcript",
    "backgroundTasks",
    "backgroundArtifacts",
  ]) {
    const child = own(source, key);
    if (child === undefined) continue;
    metadata[key] = sanitizeValue(
      child,
      sourceRoot,
      undefined,
      key === "backgroundTasks" || key === "backgroundArtifacts",
    );
  }
  return safeJson(metadata) as JsonObject;
}

function archiveRecord(record: DurableRunRecord, sourceRoot: string): DurableRunRecord {
  const sessionId = own(record.input, "sessionId");
  const userId = own(record.input, "userId");
  const input = {
    input: "",
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    ...(typeof userId === "string" ? { userId } : {}),
    workspaceId: own(record.metadata ?? {}, "projectId") as string | undefined,
  };
  const value = {
    id: record.id,
    agent: safeJson(record.agent, sourceRoot, undefined, true),
    input: safeJson(input, sourceRoot),
    status: record.status,
    sessionId: record.sessionId,
    traceId: record.traceId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    metadata: archiveMetadata(record, sourceRoot),
    checkpoints: [],
  };
  return JSON.parse(stringifyRedacted(JSON.parse(JSON.stringify(value)), [])) as DurableRunRecord;
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return false;
    throw error;
  }
}

async function assertRealDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error(`omega project: expected a real directory: ${directory}`);
}

async function assertArchiveParent(file: string): Promise<void> {
  await assertRealDirectory(path.dirname(file));
  if (await exists(file))
    throw new Error(`omega project export: refusing to overwrite existing archive ${file}`);
}

async function readJsonFile(file: string): Promise<unknown> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ARCHIVE_BYTES)
    throw new Error(`omega project: archive must be a regular file of at most 64 MiB`);
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    throw new Error(`omega project: archive is not valid JSON: ${file}`);
  }
}

async function readProjectConfig(
  root: string,
  sourceRoot: string,
): Promise<Record<string, unknown> | undefined> {
  const file = projectChatConfigPath(root);
  if (!(await exists(file))) return undefined;
  const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
  return projectConfig(parsed, sourceRoot);
}

async function readSessions(root: string): Promise<DurableRunRecord[]> {
  const legacy = resolveSessionStorePath([], root);
  const v2 = chatSessionStoreV2Root(legacy);
  if (!(await exists(legacy)) && !(await exists(v2))) return [];
  const store = openChatSessionStore([], root, { notify: () => undefined });
  return store.list();
}

export async function exportProjectArchive(
  archiveFile: string,
  cwd = process.cwd(),
): Promise<{ readonly archive: string; readonly sessions: number }> {
  const root = path.resolve(cwd);
  await assertRealDirectory(root);
  const output = path.resolve(root, archiveFile);
  await assertArchiveParent(output);
  const sessions = (await readSessions(root))
    .slice(0, MAX_SESSIONS)
    .map((record) => archiveRecord(record, root));
  const config = await readProjectConfig(root, root);
  const values = await knownSecretValues(process.env);
  const archive: ProjectArchive = {
    protocol: PROJECT_ARCHIVE_PROTOCOL,
    createdAt: new Date().toISOString(),
    sourceProject: path.basename(root) || "project",
    ...(config === undefined ? {} : { config }),
    sessions,
  };
  const text = stringifyRedacted(archive, values, 2);
  await writeFile(output, `${text}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await chmod(output, 0o600).catch(() => undefined);
  return { archive: output, sessions: sessions.length };
}

function validateArchive(value: unknown): ProjectArchive {
  if (
    !isRecord(value) ||
    own(value, "protocol") !== PROJECT_ARCHIVE_PROTOCOL ||
    !Array.isArray(own(value, "sessions"))
  ) {
    throw new Error("omega project import: unsupported project archive");
  }
  const sessions = own(value, "sessions") as unknown[];
  if (sessions.length > MAX_SESSIONS || sessions.some((entry) => !isDurableRunRecord(entry))) {
    throw new Error("omega project import: archive contains invalid session records");
  }
  const createdAt = own(value, "createdAt");
  const sourceProject = own(value, "sourceProject");
  if (typeof createdAt !== "string" || typeof sourceProject !== "string")
    throw new Error("omega project import: archive metadata is invalid");
  const config = own(value, "config");
  if (config !== undefined && !isRecord(config))
    throw new Error("omega project import: archive config is invalid");
  return {
    protocol: PROJECT_ARCHIVE_PROTOCOL,
    createdAt,
    sourceProject,
    ...(config === undefined ? {} : { config }),
    sessions: sessions as DurableRunRecord[],
  };
}

function importedMetadata(
  record: DurableRunRecord,
  targetProject: string,
  targetRoot: string,
): JsonObject {
  const source = record.metadata ?? {};
  const metadata: Record<string, unknown> = {};
  for (const key of [
    "chatSessionId",
    "chatSessionProtocol",
    "userId",
    "sessionTitle",
    "transcript",
    "backgroundTasks",
    "backgroundArtifacts",
  ]) {
    const child = own(source, key);
    if (child === undefined) continue;
    let next = sanitizeValue(
      child,
      undefined,
      targetRoot,
      key === "backgroundTasks" || key === "backgroundArtifacts",
    );
    if (key === "backgroundTasks" && Array.isArray(next)) {
      next = next.map((task) =>
        isRecord(task) && own(task, "status") === "running" ? { ...task, status: "stale" } : task,
      );
    }
    metadata[key] = next;
  }
  metadata.projectId = targetProject;
  return safeJson(metadata) as JsonObject;
}

function importRecord(
  record: DurableRunRecord,
  targetProject: string,
  targetRoot: string,
): DurableRunRecord {
  const status = record.status === "running" ? "failed" : record.status;
  const userId = own(record.input, "userId");
  return {
    id: record.id,
    agent: safeJson(record.agent, undefined, targetRoot, true),
    input: {
      input: "",
      ...(typeof userId === "string" ? { userId } : {}),
      sessionId: record.sessionId,
      workspaceId: targetProject,
    },
    status,
    sessionId: record.sessionId,
    traceId: record.traceId,
    createdAt: record.createdAt,
    updatedAt: new Date().toISOString(),
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(status === "failed" && record.status === "running"
      ? { error: "Imported snapshot; the previous process was not restored." }
      : {}),
    checkpoints: [],
    metadata: importedMetadata(record, targetProject, targetRoot),
  };
}

async function assertImportTarget(root: string): Promise<void> {
  await assertRealDirectory(root);
  const omega = path.join(root, ".omega");
  if (await exists(omega)) await assertRealDirectory(omega);
  const managed = ["chat-sessions.json", "chat-sessions.v2", "chat.config.json"];
  for (const item of managed) {
    if (await exists(path.join(omega, item)))
      throw new Error(`omega project import: refusing to overwrite existing .omega/${item}`);
  }
}

export async function importProjectArchive(
  archiveFile: string,
  cwd = process.cwd(),
): Promise<{ readonly archive: string; readonly sessions: number; readonly staleTasks: number }> {
  const root = path.resolve(cwd);
  await assertImportTarget(root);
  const archive = validateArchive(await readJsonFile(path.resolve(root, archiveFile)));
  const targetProject = path.basename(root) || "project";
  const sessions = archive.sessions.map((record) => importRecord(record, targetProject, root));
  const staleTasks = sessions.reduce((count, record) => {
    const tasks = record.metadata?.["backgroundTasks"];
    return (
      count +
      (Array.isArray(tasks)
        ? tasks.filter((task) => isRecord(task) && own(task, "status") === "stale").length
        : 0)
    );
  }, 0);
  const omega = path.join(root, ".omega");
  await mkdir(omega, { recursive: true, mode: 0o700 });
  await chmod(omega, 0o700).catch(() => undefined);
  if (sessions.length > 0) {
    await writeFile(
      path.join(omega, "chat-sessions.json"),
      `${JSON.stringify(sessions, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
  }
  if (archive.config !== undefined) {
    const config = safeJson(archive.config, undefined, root, false);
    await writeFile(projectChatConfigPath(root), `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  }
  return { archive: path.resolve(root, archiveFile), sessions: sessions.length, staleTasks };
}

export function projectArchiveHelp(): string {
  return [
    "omega project export <archive> [--json]",
    "omega project import <archive> [--json]",
    "",
    "Export or import a portable local project snapshot.",
    "Snapshots carry chat sessions, transcripts, resumable background task/artifact records, and .omega/chat.config.json.",
    "Credentials, connectors, skills, memory, external run history, and live worktrees are never carried.",
    "Import targets the current directory and refuses to overwrite existing managed .omega state.",
    "",
  ].join("\n");
}

function parseProjectArgs(args: readonly string[]): {
  readonly action: "export" | "import";
  readonly archive: string;
  readonly json: boolean;
} {
  const action = args[0];
  if (action !== "export" && action !== "import") throw new Error(projectArchiveHelp());
  const positional: string[] = [];
  let json = false;
  for (const arg of args.slice(1)) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("-")) throw new Error(projectArchiveHelp());
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error(projectArchiveHelp());
  return { action, archive: positional[0]!, json };
}

export async function projectArchiveCommand(
  args: readonly string[],
  io: ProjectCommandIo = {},
): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    (io.print ?? ((line) => process.stdout.write(`${line}\n`)))(projectArchiveHelp());
    return 0;
  }
  const parsed = parseProjectArgs(args);
  const print = io.print ?? ((line) => process.stdout.write(`${line}\n`));
  if (parsed.action === "export") {
    const result = await exportProjectArchive(parsed.archive, io.cwd);
    print(
      parsed.json
        ? JSON.stringify({
            action: parsed.action,
            archive: result.archive,
            sessions: result.sessions,
          })
        : `Exported project snapshot ${result.archive} (${result.sessions} session${result.sessions === 1 ? "" : "s"}).`,
    );
  } else {
    const result = await importProjectArchive(parsed.archive, io.cwd);
    print(
      parsed.json
        ? JSON.stringify({
            action: parsed.action,
            archive: result.archive,
            sessions: result.sessions,
            staleTasks: result.staleTasks,
          })
        : `Imported project snapshot ${result.archive} (${result.sessions} session${result.sessions === 1 ? "" : "s"}).`,
    );
  }
  return 0;
}
