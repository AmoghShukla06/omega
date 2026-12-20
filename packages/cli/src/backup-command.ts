import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
  chmod,
} from "node:fs/promises";
import path from "node:path";
import { connectHomeDir } from "./connect/store.js";

export const BACKUP_PROTOCOL = "omega-backup/v1" as const;

const BACKUPABLE_ROOTS = [
  { relativePath: ".omega/skills.json", kind: "skills" },
  { relativePath: ".omega/learning-skills.json", kind: "skills" },
  { relativePath: ".omega/memory.json", kind: "memory" },
  { relativePath: ".omega/chat-memory.json", kind: "memory" },
  { relativePath: ".omega/memory.sqlite", kind: "memory" },
  { relativePath: ".omega/chat-sessions.json", kind: "sessions" },
  { relativePath: ".omega/chat-sessions.v2", kind: "sessions" },
] as const;

interface BackupItem {
  readonly relativePath: string;
  readonly kind: (typeof BACKUPABLE_ROOTS)[number]["kind"];
  readonly exists: boolean;
  readonly bytes: number;
}

interface BackupManifest {
  readonly protocol: typeof BACKUP_PROTOCOL;
  readonly id: string;
  readonly createdAt: string;
  readonly label?: string;
  readonly workspace: string;
  readonly items: readonly BackupItem[];
}

interface BackupCommandIo {
  readonly stdout?: { write(text: string): unknown };
  readonly stderr?: { write(text: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export const BACKUP_HELP = `omega backup create [--workspace <dir>] [--label <text>] [--json]
omega backup list [--json]
omega backup restore <id> [--workspace <dir>] --yes [--json]

Create a local, user-managed snapshot of skills, memory, and chat sessions. Snapshots are stored
under $OMEGA_HOME/backups and never include credentials. Restore replaces only those three state
areas; use --yes because existing state is overwritten. A restore does not remove unrelated files.
`;

export interface BackupSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly workspace: string;
  readonly label?: string;
  readonly items: readonly BackupItem[];
}

export async function backupCommand(
  args: readonly string[],
  io: BackupCommandIo = {},
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const subcommand = args[0];
  if (
    subcommand === undefined ||
    subcommand === "help" ||
    subcommand === "--help" ||
    subcommand === "-h"
  ) {
    out.write(BACKUP_HELP);
    return 0;
  }
  try {
    if (subcommand === "create") return await createBackup(args.slice(1), io, env, out);
    if (subcommand === "list") return await listBackups(args.slice(1), env, out);
    if (subcommand === "restore") return await restoreBackup(args.slice(1), io, env, out);
    throw new Error(`Unknown backup subcommand: ${subcommand}.\n${BACKUP_HELP}`);
  } catch (error) {
    err.write(`omega backup: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

async function createBackup(
  args: readonly string[],
  io: BackupCommandIo,
  env: NodeJS.ProcessEnv,
  out: { write(text: string): unknown },
): Promise<number> {
  const options = parseOptions(args, ["--workspace", "--label"]);
  const workspace = path.resolve(options.workspace ?? io.cwd ?? process.cwd());
  const home = connectHomeDir(env);
  const backupRoot = path.join(home, "backups");
  const id = backupId();
  const temporary = path.join(backupRoot, `.${id}.${randomUUID()}.tmp`);
  const destination = path.join(backupRoot, id);
  const items: BackupItem[] = [];
  await mkdir(path.join(temporary, "files", "workspace"), { recursive: true, mode: 0o700 });
  try {
    for (const root of BACKUPABLE_ROOTS) {
      const source = path.join(workspace, root.relativePath);
      const relativeDestination = path.join(temporary, "files", "workspace", root.relativePath);
      const found = await safeStat(source);
      if (found === undefined) {
        items.push({ ...root, exists: false, bytes: 0 });
        continue;
      }
      const bytes = await copyState(source, relativeDestination);
      items.push({ ...root, exists: true, bytes });
    }
    const manifest: BackupManifest = {
      protocol: BACKUP_PROTOCOL,
      id,
      createdAt: new Date().toISOString(),
      ...(options.label !== undefined ? { label: options.label } : {}),
      workspace,
      items,
    };
    await writeJson(path.join(temporary, "manifest.json"), manifest);
    await chmod(temporary, 0o700);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
  const summary: BackupSummary = {
    id,
    createdAt: (await readManifest(destination)).createdAt,
    workspace,
    ...(options.label !== undefined ? { label: options.label } : {}),
    items,
  };
  output(
    out,
    args,
    summary,
    `Created backup ${id} with ${items.filter((item) => item.exists).length} state item(s).\nStored at ${destination}\n`,
  );
  return 0;
}

async function listBackups(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  out: { write(text: string): unknown },
): Promise<number> {
  const options = parseOptions(args, []);
  const root = path.join(connectHomeDir(env), "backups");
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const summaries: BackupSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      const manifest = await readManifest(path.join(root, entry.name));
      summaries.push(manifest);
    } catch {
      // A partial or manually edited directory is not a restorable backup; leave it visible in no output.
    }
  }
  summaries.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  if (args.includes("--json")) {
    out.write(`${JSON.stringify({ backups: summaries }, null, 2)}\n`);
  } else if (summaries.length === 0) {
    out.write("No Omega backups found.\n");
  } else {
    out.write(
      `${summaries.map((item) => `${item.id}  ${item.createdAt}${item.label === undefined ? "" : `  ${item.label}`}  ${item.items.filter((entry) => entry.exists).length} item(s)`).join("\n")}\n`,
    );
  }
  return 0;
}

async function restoreBackup(
  args: readonly string[],
  io: BackupCommandIo,
  env: NodeJS.ProcessEnv,
  out: { write(text: string): unknown },
): Promise<number> {
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--workspace") {
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) positional.push(arg);
  }
  const id = positional.length === 1 ? positional[0] : undefined;
  if (id === undefined || !isSafeBackupId(id))
    throw new Error("Usage: omega backup restore <id> [--workspace <dir>] --yes [--json]");
  const options = parseOptions(
    args.filter((arg) => arg !== id),
    ["--workspace"],
  );
  if (!args.includes("--yes"))
    throw new Error(`Restoring ${id} overwrites skills, memory, and sessions. Re-run with --yes.`);
  const workspace = path.resolve(options.workspace ?? io.cwd ?? process.cwd());
  const backupPath = path.join(connectHomeDir(env), "backups", id);
  const manifest = await readManifest(backupPath);
  const sourceRoot = path.join(backupPath, "files", "workspace");
  await validateManifestFiles(manifest, sourceRoot);
  await ensureSafeOmegaDirectory(workspace);

  const temporary = path.join(
    path.dirname(workspace),
    `.${path.basename(workspace)}.omega-restore-${randomUUID()}`,
  );
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  try {
    for (const item of manifest.items) {
      if (!item.exists) continue;
      await copyState(
        path.join(sourceRoot, item.relativePath),
        path.join(temporary, item.relativePath),
      );
    }
    for (const item of manifest.items) {
      const target = path.join(workspace, item.relativePath);
      await removeStateTarget(target);
      if (item.exists) {
        await moveStagedState(path.join(temporary, item.relativePath), target);
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  const summary = {
    restored: id,
    workspace,
    items: manifest.items.filter((item) => item.exists).length,
  };
  output(out, args, summary, `Restored backup ${id} to ${workspace}.\n`);
  return 0;
}

function parseOptions(
  args: readonly string[],
  valueFlags: readonly string[],
): { readonly workspace?: string; readonly label?: string } {
  let workspace: string | undefined;
  let label: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json" || arg === "--yes") continue;
    if (!valueFlags.includes(arg)) throw new Error(`Unknown option: ${arg}`);
    const value = args[index + 1];
    if (
      value === undefined ||
      value.startsWith("--") ||
      (arg === "--workspace" && workspace !== undefined) ||
      (arg === "--label" && label !== undefined)
    ) {
      throw new Error(`${arg} needs one value.`);
    }
    if (arg === "--workspace") workspace = value;
    else label = value;
    index += 1;
  }
  return {
    ...(workspace !== undefined ? { workspace } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

function backupId(): string {
  return `${new Date().toISOString().replace(/[.:]/g, "-")}-${randomUUID().slice(0, 8)}`;
}

function isSafeBackupId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value);
}

async function readManifest(backupPath: string): Promise<BackupManifest> {
  const parsed = JSON.parse(
    await readFile(path.join(backupPath, "manifest.json"), "utf8"),
  ) as Partial<BackupManifest>;
  if (
    parsed.protocol !== BACKUP_PROTOCOL ||
    typeof parsed.id !== "string" ||
    !isSafeBackupId(parsed.id) ||
    !Array.isArray(parsed.items) ||
    typeof parsed.workspace !== "string" ||
    typeof parsed.createdAt !== "string"
  ) {
    throw new Error("Invalid Omega backup manifest.");
  }
  if (!isSafeBackupId(path.basename(backupPath)) || parsed.id !== path.basename(backupPath))
    throw new Error("Backup id does not match its directory.");
  const items = parsed.items.filter((item): item is BackupItem => isBackupItem(item));
  if (
    items.length !== BACKUPABLE_ROOTS.length ||
    new Set(items.map((item) => item.relativePath)).size !== items.length
  )
    throw new Error("Backup manifest has an invalid item list.");
  return {
    protocol: BACKUP_PROTOCOL,
    id: parsed.id,
    createdAt: parsed.createdAt,
    workspace: parsed.workspace,
    ...(typeof parsed.label === "string" ? { label: parsed.label } : {}),
    items,
  };
}

function isBackupItem(value: unknown): value is BackupItem {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<BackupItem>;
  return (
    typeof item.relativePath === "string" &&
    BACKUPABLE_ROOTS.some(
      (root) => root.relativePath === item.relativePath && root.kind === item.kind,
    ) &&
    typeof item.exists === "boolean" &&
    typeof item.bytes === "number" &&
    Number.isSafeInteger(item.bytes) &&
    item.bytes >= 0
  );
}

async function validateManifestFiles(manifest: BackupManifest, sourceRoot: string): Promise<void> {
  for (const item of manifest.items) {
    const source = path.join(sourceRoot, item.relativePath);
    const found = await safeStat(source);
    if (item.exists !== (found !== undefined))
      throw new Error(`Backup ${manifest.id} is incomplete for ${item.relativePath}.`);
    if (found !== undefined && !found.isFile() && !found.isDirectory())
      throw new Error(
        `Backup ${manifest.id} contains an unsupported file for ${item.relativePath}.`,
      );
  }
}

async function copyState(source: string, destination: string): Promise<number> {
  const info = await safeStat(source);
  if (info === undefined) throw new Error(`State item disappeared while backing up: ${source}`);
  if (info.isSymbolicLink()) throw new Error(`Refusing to copy a symbolic link: ${source}`);
  if (info.isFile()) {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await copyFile(source, destination);
    return typeof info.size === "bigint" ? Number(info.size) : info.size;
  }
  if (!info.isDirectory()) throw new Error(`Refusing to copy a non-file state item: ${source}`);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  let bytes = 0;
  for (const entry of await readdir(source)) {
    bytes += await copyState(path.join(source, entry), path.join(destination, entry));
  }
  return bytes;
}

async function moveStagedState(source: string, destination: string): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await rename(source, destination);
}

async function removeStateTarget(target: string): Promise<void> {
  const info = await safeStat(target);
  if (info?.isSymbolicLink())
    throw new Error(`Refusing to restore through a symbolic link: ${target}`);
  if (info !== undefined) await rm(target, { recursive: true, force: true });
}

async function ensureSafeOmegaDirectory(workspace: string): Promise<void> {
  const omega = path.join(workspace, ".omega");
  const info = await safeStat(omega);
  if (info?.isSymbolicLink() || (info !== undefined && !info.isDirectory()))
    throw new Error(`Refusing to restore into unsafe workspace state: ${omega}`);
}

async function safeStat(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function output(
  out: { write(text: string): unknown },
  args: readonly string[],
  value: unknown,
  human: string,
): void {
  out.write(args.includes("--json") ? `${JSON.stringify(value, null, 2)}\n` : human);
}
