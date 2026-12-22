import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import type {
  MigrationApplyResult,
  MigrationBackupFileEntry,
  MigrationBackupManifest,
  MigrationPlan,
  MigrationRollbackResult
} from "./types.js";

const MIGRATED_BLOCK_START = "<!-- omega:migrated:start -->";
const MIGRATED_BLOCK_END = "<!-- omega:migrated:end -->";
const BACKUPS_REL_DIR = path.join(".omega", "backups");
const LATEST_BACKUP_FILE = "latest-migration.json";
const VALID_BACKUP_ID_RE = /^[A-Za-z0-9._-]+$/;

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isValidBackupId(id: string): boolean {
  if (id.length === 0 || id.length > 128) return false;
  if (id === "." || id === ".." || id.includes("..") || id.includes("/") || id.includes("\\") || id.includes("\0")) {
    return false;
  }
  return VALID_BACKUP_ID_RE.test(id);
}

function isStrictlyInside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolve `relativePath` strictly inside `rootDir`, rejecting absolute paths, NUL bytes,
 * `..` traversal, and ANY symlink component along the path (including existing target files).
 */
function resolveConfinedPath(rootDir: string, relativePath: string): string | undefined {
  if (typeof relativePath !== "string" || relativePath.length === 0 || relativePath.includes("\0")) {
    return undefined;
  }
  if (path.isAbsolute(relativePath) || relativePath.startsWith("/") || relativePath.startsWith("\\")) {
    return undefined;
  }
  const absRoot = path.resolve(rootDir);
  const candidate = path.resolve(absRoot, relativePath);
  if (!isStrictlyInside(candidate, absRoot)) {
    return undefined;
  }

  // Canonical root (if root exists on disk)
  let canonicalRoot = absRoot;
  if (existsSync(absRoot)) {
    try {
      if (lstatSync(absRoot).isSymbolicLink()) return undefined;
      canonicalRoot = realpathSync(absRoot);
    } catch {
      return undefined;
    }
  }

  // Walk every path segment under absRoot and refuse any symlink component.
  const relSegments = path.relative(absRoot, candidate).split(path.sep).filter(Boolean);
  let current = absRoot;
  let deepestExisting = existsSync(absRoot) ? absRoot : undefined;
  for (const seg of relSegments) {
    current = path.join(current, seg);
    try {
      const lst = lstatSync(current);
      if (lst.isSymbolicLink()) return undefined;
      deepestExisting = current;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        // Non-existent suffix is allowed for writes; no further segments can exist.
        break;
      }
      return undefined;
    }
  }

  if (deepestExisting !== undefined && deepestExisting !== absRoot) {
    try {
      const canonicalDeepest = realpathSync(deepestExisting);
      if (!isStrictlyInside(canonicalDeepest, canonicalRoot)) {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }

  return candidate;
}

function assertNotSymlinkIfExists(filePath: string): void {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlink operation on "${filePath}"`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return;
    throw err;
  }
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeAtomic(filePath: string, content: string, mode?: number): void {
  assertNotSymlinkIfExists(filePath);
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
  assertNotSymlinkIfExists(filePath);
  renameSync(tmpPath, filePath);
}

function readJsonRecordSafe(workspaceRoot: string, relPath: string): Record<string, unknown> {
  try {
    const confined = resolveConfinedPath(workspaceRoot, relPath);
    if (!confined || !existsSync(confined)) return {};
    const parsed: unknown = JSON.parse(readFileSync(confined, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildOmegaMdContent(existing: string | undefined, plan: MigrationPlan): string {
  const sections: string[] = [
    MIGRATED_BLOCK_START,
    "## Migrated Workspace Instructions",
    "",
    `_Imported automatically by \`omega migrate\` from: ${plan.selectedSources.join(", ")}. Source files were kept untouched (read-only)._`,
    ""
  ];

  for (const instr of plan.instructions) {
    sections.push(`### ${instr.title} (\`${instr.displayPath}\`)`);
    sections.push("");
    sections.push(instr.content);
    sections.push("");
  }
  sections.push(MIGRATED_BLOCK_END);
  const block = sections.join("\n");

  if (!existing || existing.trim().length === 0) {
    return `# OMEGA.md\n\n${block}\n`;
  }

  const startIdx = existing.indexOf(MIGRATED_BLOCK_START);
  const endIdx = existing.indexOf(MIGRATED_BLOCK_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + MIGRATED_BLOCK_END.length).trimStart();
    return [before, block, after].filter((part) => part.length > 0).join("\n\n") + "\n";
  }

  return `${existing.trimEnd()}\n\n${block}\n`;
}

function buildTargetWrites(workspaceRoot: string, plan: MigrationPlan): Map<string, string> {
  const writes = new Map<string, string>();

  if (plan.instructions.length > 0) {
    const omegaMdPath = resolveConfinedPath(workspaceRoot, "OMEGA.md");
    if (!omegaMdPath) {
      throw new Error("Refusing to write OMEGA.md: path is a symlink or escapes workspace.");
    }
    const existing = existsSync(omegaMdPath) ? readFileSync(omegaMdPath, "utf8") : undefined;
    writes.set("OMEGA.md", buildOmegaMdContent(existing, plan));
  }

  if (plan.mcpServers.length > 0) {
    const existing = readJsonRecordSafe(workspaceRoot, ".omega/mcp.json");
    const existingServers =
      existing["mcpServers"] !== null && typeof existing["mcpServers"] === "object" && !Array.isArray(existing["mcpServers"])
        ? { ...(existing["mcpServers"] as Record<string, unknown>) }
        : {};

    for (const srv of plan.mcpServers) {
      existingServers[srv.name] = {
        transport: srv.transport,
        ...(srv.command !== undefined ? { command: srv.command } : {}),
        ...(srv.args !== undefined ? { args: [...srv.args] } : {}),
        ...(srv.url !== undefined ? { url: srv.url } : {}),
        ...(Object.keys(srv.safeEnv).length > 0 ? { env: { ...srv.safeEnv } } : {}),
        trusted: false,
        migratedFrom: srv.sourceId
      };
    }

    writes.set(
      ".omega/mcp.json",
      `${JSON.stringify({ ...existing, version: 1, mcpServers: existingServers }, null, 2)}\n`
    );
  }

  if (plan.rulesAndHooks.length > 0) {
    const existing = readJsonRecordSafe(workspaceRoot, ".omega/migrated-rules.json");
    const entries = plan.rulesAndHooks.map((item) => ({
      sourceId: item.sourceId,
      kind: item.kind,
      name: item.name,
      summary: item.summary,
      payload: item.payload
    }));
    writes.set(
      ".omega/migrated-rules.json",
      `${JSON.stringify({ ...existing, version: 1, migratedAt: new Date().toISOString(), entries }, null, 2)}\n`
    );
  }

  if (plan.providerPref !== undefined) {
    const existing = readJsonRecordSafe(workspaceRoot, ".omega/chat.config.json");
    const nextCfg: Record<string, unknown> = {
      ...existing,
      ...(plan.providerPref.model !== undefined ? { defaultModel: plan.providerPref.model } : {}),
      ...(plan.providerPref.provider !== undefined ? { defaultProvider: plan.providerPref.provider } : {}),
      migratedFrom: plan.providerPref.sourceId
    };
    writes.set(".omega/chat.config.json", `${JSON.stringify(nextCfg, null, 2)}\n`);
  }

  if (plan.frameworkConfigs.length > 0) {
    const existing = readJsonRecordSafe(workspaceRoot, ".omega/frameworks.json");
    const frameworks = plan.frameworkConfigs.map((fw) => ({
      sourceId: fw.sourceId,
      displayPath: fw.displayPath,
      summary: fw.summary,
      metadata: fw.metadata
    }));
    writes.set(
      ".omega/frameworks.json",
      `${JSON.stringify({ ...existing, version: 1, migratedAt: new Date().toISOString(), frameworks }, null, 2)}\n`
    );
  }

  return writes;
}

/**
 * Apply a {@link MigrationPlan} atomically with timestamped backup under `.omega/backups/`.
 * When `dryRun` is true, returns the exact planned writes without touching disk.
 * Source competitor files are NEVER modified.
 */
export function applyMigrationPlan(
  plan: MigrationPlan,
  options?: { readonly dryRun?: boolean }
): MigrationApplyResult {
  const dryRun = options?.dryRun === true;
  try {
    const writes = buildTargetWrites(plan.workspaceRoot, plan);
    const targetList = [...writes.keys()].sort();

    if (targetList.length === 0) {
      return {
        ok: true,
        dryRun,
        writtenFiles: [],
        plan,
        summary: "Nothing to migrate — no detected items matched."
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        writtenFiles: targetList,
        plan,
        summary: `Dry run complete: would update ${targetList.length} target file(s) (${targetList.join(", ")}). Source files untouched.`
      };
    }

    // Validate all target paths before creating backup dirs or modifying disk.
    const confinedTargets = new Map<string, string>();
    for (const relPath of targetList) {
      const confined = resolveConfinedPath(plan.workspaceRoot, relPath);
      if (!confined) {
        return {
          ok: false,
          dryRun: false,
          writtenFiles: [],
          plan,
          summary: `Refusing to write unsafe or symlinked target path "${relPath}".`,
          error: "unsafe_target_path"
        };
      }
      confinedTargets.set(relPath, confined);
    }

    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/gu, "-");
    const backupId = `migrate-${stamp}-${randomBytes(3).toString("hex")}`;
    const backupsRoot = resolveConfinedPath(plan.workspaceRoot, BACKUPS_REL_DIR);
    if (!backupsRoot) {
      return {
        ok: false,
        dryRun: false,
        writtenFiles: [],
        plan,
        summary: "Refusing migration: .omega/backups is a symlink or escapes workspace.",
        error: "unsafe_backup_dir"
      };
    }
    const backupDir = path.join(backupsRoot, backupId);
    const snapshotFilesDir = path.join(backupDir, "files");
    mkdirSync(snapshotFilesDir, { recursive: true });

    const entries: MigrationBackupFileEntry[] = [];

    // Phase 1: Backup existing target files before modifying anything.
    for (const relPath of targetList) {
      const absTarget = confinedTargets.get(relPath)!;
      if (existsSync(absTarget)) {
        assertNotSymlinkIfExists(absTarget);
        const safeName = relPath.replace(/[\\/]/gu, "__");
        const backupFileAbs = path.join(snapshotFilesDir, safeName);
        copyFileSync(absTarget, backupFileAbs);
        entries.push({
          relativePath: relPath,
          existedBefore: true,
          backupFile: path.join("files", safeName),
          sha256Before: sha256File(absTarget)
        });
      } else {
        entries.push({
          relativePath: relPath,
          existedBefore: false
        });
      }
    }

    // Phase 2: Atomic write of every target file.
    const finalizedEntries: MigrationBackupFileEntry[] = [];
    for (const entry of entries) {
      const absTarget = confinedTargets.get(entry.relativePath)!;
      const content = writes.get(entry.relativePath)!;
      writeAtomic(absTarget, content, entry.relativePath === ".omega/mcp.json" ? 0o600 : undefined);
      finalizedEntries.push({
        ...entry,
        sha256After: sha256File(absTarget)
      });
    }

    // Phase 3: Write manifest + latest pointer atomically.
    const manifest: MigrationBackupManifest = {
      version: 1,
      backupId,
      createdAt: now.toISOString(),
      workspaceRoot: plan.workspaceRoot,
      sources: plan.selectedSources,
      files: finalizedEntries
    };

    writeAtomic(path.join(backupDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeAtomic(
      path.join(backupsRoot, LATEST_BACKUP_FILE),
      `${JSON.stringify({ backupId, createdAt: manifest.createdAt }, null, 2)}\n`
    );

    return {
      ok: true,
      dryRun: false,
      backupId,
      backupDir,
      writtenFiles: targetList,
      plan,
      summary: `Migrated ${plan.rows.length} item(s) into ${targetList.length} target file(s). Backup saved: ${backupId} (run \`omega migrate rollback\` to revert).`
    };
  } catch (err) {
    const detail = formatErrorMessage(err);
    return {
      ok: false,
      dryRun,
      writtenFiles: [],
      plan,
      summary: `Migration apply failed: ${detail}`,
      error: detail
    };
  }
}

/** List recorded migration backups in newest-first order. */
export function listMigrationBackups(workspaceRoot: string): readonly MigrationBackupManifest[] {
  const absWs = path.resolve(workspaceRoot);
  const backupsRoot = resolveConfinedPath(absWs, BACKUPS_REL_DIR);
  if (!backupsRoot || !existsSync(backupsRoot)) return [];
  const manifests: MigrationBackupManifest[] = [];
  let dirEntries: string[];
  try {
    dirEntries = readdirSync(backupsRoot);
  } catch {
    return [];
  }
  for (const entry of dirEntries) {
    if (!isValidBackupId(entry)) continue;
    const backupDir = resolveConfinedPath(backupsRoot, entry);
    if (!backupDir) continue;
    const manifestPath = resolveConfinedPath(backupDir, "manifest.json");
    if (!manifestPath || !existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as MigrationBackupManifest;
      if (parsed && parsed.version === 1 && typeof parsed.backupId === "string" && isValidBackupId(parsed.backupId)) {
        manifests.push(parsed);
      }
    } catch {
      // ignore corrupt backup manifests
    }
  }
  return manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * 1-Click Rollback: atomically restores every modified target file from the timestamped backup
 * and deletes any newly created target files.
 */
export function rollbackMigration(
  workspaceRoot: string,
  backupId?: string
): MigrationRollbackResult {
  const absWs = path.resolve(workspaceRoot);
  let targetBackupId = backupId?.trim();

  try {
    const backupsRoot = resolveConfinedPath(absWs, BACKUPS_REL_DIR);
    if (!backupsRoot) {
      return {
        ok: false,
        backupId: targetBackupId ?? "",
        restoredFiles: [],
        removedFiles: [],
        summary: "Migration backups directory is a symlink or escapes workspace.",
        error: "unsafe_backup_dir"
      };
    }

    if (!targetBackupId) {
      const latestPath = resolveConfinedPath(backupsRoot, LATEST_BACKUP_FILE);
      if (latestPath && existsSync(latestPath)) {
        try {
          const parsed = JSON.parse(readFileSync(latestPath, "utf8")) as { backupId?: unknown };
          if (typeof parsed.backupId === "string") {
            targetBackupId = parsed.backupId.trim();
          }
        } catch {
          // fall through to newest backup lookup
        }
      }
      if (!targetBackupId) {
        const all = listMigrationBackups(absWs).filter((m) => m.rolledBackAt === undefined);
        targetBackupId = all[0]?.backupId;
      }
    }

    if (!targetBackupId) {
      return {
        ok: false,
        backupId: "",
        restoredFiles: [],
        removedFiles: [],
        summary: "No migration backup found to roll back.",
        error: "no_backup_found"
      };
    }

    if (!isValidBackupId(targetBackupId)) {
      return {
        ok: false,
        backupId: targetBackupId,
        restoredFiles: [],
        removedFiles: [],
        summary: `Invalid backup id "${targetBackupId}": must match ^[A-Za-z0-9._-]+$ without path separators or "..".`,
        error: "invalid_backup_id"
      };
    }

    const backupDir = resolveConfinedPath(backupsRoot, targetBackupId);
    if (!backupDir) {
      return {
        ok: false,
        backupId: targetBackupId,
        restoredFiles: [],
        removedFiles: [],
        summary: `Migration backup "${targetBackupId}" escapes .omega/backups or uses a symlink.`,
        error: "invalid_backup_id"
      };
    }

    const manifestPath = resolveConfinedPath(backupDir, "manifest.json");
    if (!manifestPath || !existsSync(manifestPath)) {
      return {
        ok: false,
        backupId: targetBackupId,
        restoredFiles: [],
        removedFiles: [],
        summary: `Migration backup "${targetBackupId}" not found.`,
        error: "backup_not_found"
      };
    }

    let manifest: MigrationBackupManifest;
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        (parsed as Record<string, unknown>)["version"] !== 1 ||
        !Array.isArray((parsed as Record<string, unknown>)["files"])
      ) {
        throw new Error("Invalid manifest schema");
      }
      manifest = parsed as MigrationBackupManifest;
    } catch (err) {
      const detail = formatErrorMessage(err);
      return {
        ok: false,
        backupId: targetBackupId,
        restoredFiles: [],
        removedFiles: [],
        summary: `Corrupted migration backup manifest for "${targetBackupId}": ${detail}`,
        error: `corrupted_manifest: ${detail}`
      };
    }

    // Pre-flight validation: verify EVERY path stays confined, has no symlinks, and EVERY
    // expected snapshot file exists BEFORE mutating any workspace file or marking rolledBackAt.
    interface PlannedRollbackOp {
      readonly entry: MigrationBackupFileEntry;
      readonly absTarget: string;
      readonly srcBackup?: string;
    }
    const plannedOps: PlannedRollbackOp[] = [];
    const missingBackupFiles: string[] = [];

    for (const entry of manifest.files) {
      if (!entry || typeof entry !== "object" || typeof entry.relativePath !== "string") {
        return {
          ok: false,
          backupId: targetBackupId,
          restoredFiles: [],
          removedFiles: [],
          summary: `Malformed file entry in backup manifest "${targetBackupId}".`,
          error: "corrupted_manifest"
        };
      }
      const absTarget = resolveConfinedPath(absWs, entry.relativePath);
      if (!absTarget) {
        return {
          ok: false,
          backupId: targetBackupId,
          restoredFiles: [],
          removedFiles: [],
          summary: `Refusing rollback: manifest entry "${entry.relativePath}" escapes workspace or is a symlink.`,
          error: "unsafe_manifest_path"
        };
      }
      if (entry.existedBefore) {
        if (typeof entry.backupFile !== "string" || entry.backupFile.length === 0) {
          missingBackupFiles.push(entry.relativePath);
          continue;
        }
        const srcBackup = resolveConfinedPath(backupDir, entry.backupFile);
        if (!srcBackup) {
          return {
            ok: false,
            backupId: targetBackupId,
            restoredFiles: [],
            removedFiles: [],
            summary: `Refusing rollback: backup snapshot path "${entry.backupFile}" escapes backup directory or is a symlink.`,
            error: "unsafe_manifest_path"
          };
        }
        if (!existsSync(srcBackup)) {
          missingBackupFiles.push(entry.relativePath);
          continue;
        }
        const st = lstatSync(srcBackup);
        if (st.isSymbolicLink() || !st.isFile()) {
          return {
            ok: false,
            backupId: targetBackupId,
            restoredFiles: [],
            removedFiles: [],
            summary: `Refusing rollback: backup snapshot "${entry.backupFile}" is not a regular file.`,
            error: "unsafe_manifest_path"
          };
        }
        plannedOps.push({ entry, absTarget, srcBackup });
      } else {
        plannedOps.push({ entry, absTarget });
      }
    }

    if (missingBackupFiles.length > 0) {
      return {
        ok: false,
        backupId: targetBackupId,
        restoredFiles: [],
        removedFiles: [],
        missingBackupFiles,
        summary: `Rollback aborted for "${targetBackupId}": missing backup snapshot file(s) for ${missingBackupFiles.join(", ")}.`,
        error: "missing_backup_files"
      };
    }

    const restoredFiles: string[] = [];
    const removedFiles: string[] = [];

    for (const op of plannedOps) {
      if (op.entry.existedBefore && op.srcBackup) {
        const content = readFileSync(op.srcBackup, "utf8");
        writeAtomic(op.absTarget, content);
        restoredFiles.push(op.entry.relativePath);
      } else if (!op.entry.existedBefore) {
        if (existsSync(op.absTarget)) {
          assertNotSymlinkIfExists(op.absTarget);
          unlinkSync(op.absTarget);
          removedFiles.push(op.entry.relativePath);
        }
      }
    }

    const updatedManifest: MigrationBackupManifest = {
      ...manifest,
      rolledBackAt: new Date().toISOString()
    };
    writeAtomic(manifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`);

    return {
      ok: true,
      backupId: targetBackupId,
      restoredFiles,
      removedFiles,
      summary: `Rolled back ${targetBackupId}: restored ${restoredFiles.length} file(s), removed ${removedFiles.length} created file(s).`
    };
  } catch (err) {
    const detail = formatErrorMessage(err);
    return {
      ok: false,
      backupId: targetBackupId ?? "",
      restoredFiles: [],
      removedFiles: [],
      summary: `Rollback failed: ${detail}`,
      error: detail
    };
  }
}
