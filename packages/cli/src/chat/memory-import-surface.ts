/** Local import of Claude Code and Codex auto-memory into governed Omega memory. */

import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, MemoryRecord, MemoryStore } from "@omega/core";
import { createMemoryWriteGate, screenMemoryRecordFactWrite } from "@omega/memory";
import { ownField } from "../own-fields.js";

export type AutoMemoryPlatform = "claude" | "codex";
type AutoMemorySourceStatus = "present" | "missing" | "unreadable";

export interface AutoMemoryFileStatus {
  readonly path: string;
  readonly bytes?: number;
  readonly modifiedAt?: string;
}

export interface AutoMemorySourceStatusRow {
  readonly platform: AutoMemoryPlatform;
  readonly directory: string;
  readonly status: AutoMemorySourceStatus;
  readonly files: readonly AutoMemoryFileStatus[];
  readonly fileCount: number;
  readonly error?: string;
}

export interface AutoMemoryStatus {
  readonly protocol: "omega-chat-auto-memory-status/v0";
  readonly claude: AutoMemorySourceStatusRow;
  readonly codex: AutoMemorySourceStatusRow;
  readonly files: number;
  readonly next: readonly string[];
}

export interface AutoMemoryImportSkip {
  readonly sourceFile: string;
  readonly entry: number;
  readonly reason:
    | "duplicate"
    | "empty"
    | "too_large"
    | "unreadable"
    | "write_blocked"
    | "write_failed";
}

export interface AutoMemoryImportResult {
  readonly protocol: "omega-chat-auto-memory-import/v0";
  readonly platform: AutoMemoryPlatform;
  readonly batchId: string;
  readonly scannedFiles: number;
  readonly scannedEntries: number;
  readonly imported: number;
  readonly readBack: number;
  readonly skipped: readonly AutoMemoryImportSkip[];
  readonly source: AutoMemorySourceStatusRow;
  readonly safety: {
    readonly localOnly: true;
    readonly modelTurn: false;
    readonly liveNetwork: false;
    readonly writesMemory: true;
    readonly writeGate: true;
  };
}

interface ScannedSource extends AutoMemorySourceStatusRow {
  readonly root: string;
  readonly filesOnDisk: readonly {
    readonly absolutePath: string;
    readonly displayPath: string;
    readonly modifiedAt: string;
  }[];
}

const MAX_ENTRY_CHARS = 16_000;
const MAX_FILE_BYTES = 1_000_000;

export async function inspectAutoMemorySources(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AutoMemoryStatus> {
  const sources = await scanSources(workspaceRoot, env);
  return {
    protocol: "omega-chat-auto-memory-status/v0",
    claude: publicSource(sources.claude),
    codex: publicSource(sources.codex),
    files: sources.claude.fileCount + sources.codex.fileCount,
    next: ["/import claude memory", "/import codex memory"],
  };
}

export async function importAutoMemory(
  platform: AutoMemoryPlatform,
  workspaceRoot: string,
  workspaceId: string,
  memory: MemoryStore,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AutoMemoryImportResult> {
  const sources = await scanSources(workspaceRoot, env);
  const source = sources[platform];
  const batchId = randomUUID();
  // The runtime's own write gate (memoryWriteGate: true in the chat runtime): a detected secret refuses the entry,
  // personal data is masked. The target store's gate may be off, so the import screens every entry itself.
  const gate = createMemoryWriteGate();
  const skipped: AutoMemoryImportSkip[] = [];
  let scannedEntries = 0;
  let imported = 0;
  const existing = await memory.list().catch(() => [] as MemoryRecord[]);
  const seen = new Set(
    existing
      .filter((record) => ownField(record, "workspaceId") === workspaceId)
      .map((record) => normalizeEntry(record.content)),
  );

  for (const file of source.filesOnDisk) {
    let text: string;
    try {
      const fileStat = await stat(file.absolutePath);
      if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES) {
        skipped.push({ sourceFile: file.displayPath, entry: 0, reason: "too_large" });
        continue;
      }
      text = await readFile(file.absolutePath, "utf8");
    } catch {
      skipped.push({ sourceFile: file.displayPath, entry: 0, reason: "unreadable" });
      continue;
    }
    const entries = extractEntries(text);
    scannedEntries += entries.length;
    const sourceDate = dateForMemory(text, file.modifiedAt);
    for (const [index, content] of entries.entries()) {
      if (content.length === 0) {
        skipped.push({ sourceFile: file.displayPath, entry: index + 1, reason: "empty" });
        continue;
      }
      if (content.length > MAX_ENTRY_CHARS) {
        skipped.push({ sourceFile: file.displayPath, entry: index + 1, reason: "too_large" });
        continue;
      }
      const normalized = normalizeEntry(content);
      if (seen.has(normalized)) {
        skipped.push({ sourceFile: file.displayPath, entry: index + 1, reason: "duplicate" });
        continue;
      }
      // Active at once, as a learned convention: /learned lists it and /rollback <id> removes it.
      const metadata: JsonObject = {
        origin: "omega-auto-memory-import",
        learned: true,
        import: {
          batchId,
          platform,
          sourceFile: file.displayPath,
          sourceDate,
          status: "active",
        },
        provenance: {
          protocol: "omega-memory-provenance/v0",
          source: "import",
          writtenAt: new Date().toISOString(),
          note: `${file.displayPath} (${sourceDate})`,
        },
      };
      let screened: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
      try {
        screened = screenMemoryRecordFactWrite(gate, {
          scope: "workspace",
          workspaceId,
          agentId: "omega-chat",
          content,
          tags: ["import", "convention", platform],
          kind: "procedural",
          importance: 0.6,
          metadata,
        });
      } catch (error) {
        skipped.push({
          sourceFile: file.displayPath,
          entry: index + 1,
          reason: isWriteBlocked(error) ? "write_blocked" : "write_failed",
        });
        continue;
      }
      try {
        await memory.put(screened, { deduplicate: true });
        seen.add(normalized);
        imported += 1;
      } catch (error) {
        skipped.push({
          sourceFile: file.displayPath,
          entry: index + 1,
          reason: isWriteBlocked(error) ? "write_blocked" : "write_failed",
        });
      }
    }
  }

  const after = await memory.list().catch(() => [] as MemoryRecord[]);
  const readBack = after.filter((record) => {
    const importedMetadata = record.metadata?.import;
    return (
      typeof importedMetadata === "object" &&
      importedMetadata !== null &&
      (importedMetadata as { readonly batchId?: unknown }).batchId === batchId
    );
  }).length;
  return {
    protocol: "omega-chat-auto-memory-import/v0",
    platform,
    batchId,
    scannedFiles: source.fileCount,
    scannedEntries,
    imported,
    readBack,
    skipped,
    source: publicSource(source),
    safety: {
      localOnly: true,
      modelTurn: false,
      liveNetwork: false,
      writesMemory: true,
      writeGate: true,
    },
  };
}

/** Where Claude Code keeps per-project auto-memory, as shown to the user. */
const CLAUDE_PROJECTS_DISPLAY = path.posix.join("~", ".claude", "projects");

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function scanSources(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly claude: ScannedSource; readonly codex: ScannedSource }> {
  const home = env.HOME ?? env.USERPROFILE;
  if (home === undefined || home.length === 0) {
    return {
      claude: missingSource("claude", `${CLAUDE_PROJECTS_DISPLAY}/<repo>/memory`),
      codex: missingSource("codex", "~/.codex/memories"),
    };
  }
  const absoluteWorkspace = path.resolve(workspaceRoot);
  const encoded = absoluteWorkspace.replaceAll(path.sep, "-");
  const claudeRoot = path.join(home, ".claude", "projects", encoded, "memory");
  const codexBase = path.join(home, ".codex", "memories");
  const codexProject = path.join(codexBase, encoded);
  const codexRoot = (await isDirectory(codexProject)) ? codexProject : codexBase;
  return {
    claude: await scanSource("claude", claudeRoot, `${CLAUDE_PROJECTS_DISPLAY}/${encoded}/memory`),
    codex: await scanSource(
      "codex",
      codexRoot,
      codexRoot === codexBase ? "~/.codex/memories" : `~/.codex/memories/${encoded}`,
    ),
  };
}

async function scanSource(
  platform: AutoMemoryPlatform,
  root: string,
  displayRoot: string,
): Promise<ScannedSource> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const status = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
    return {
      platform,
      directory: displayRoot,
      status,
      files: [],
      fileCount: 0,
      root,
      filesOnDisk: [],
      ...(status === "unreadable" ? { error: "directory could not be read" } : {}),
    };
  }
  const filesOnDisk = (
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".md")
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(async (entry) => {
          const absolutePath = path.join(root, entry.name);
          try {
            const fileStat = await stat(absolutePath);
            return {
              absolutePath,
              displayPath: `${displayRoot}/${entry.name}`,
              modifiedAt: fileStat.mtime.toISOString(),
            };
          } catch {
            return undefined;
          }
        }),
    )
  ).filter(
    (
      file,
    ): file is {
      readonly absolutePath: string;
      readonly displayPath: string;
      readonly modifiedAt: string;
    } => file !== undefined,
  );
  return {
    platform,
    directory: displayRoot,
    status: "present",
    files: filesOnDisk.map((file) => ({ path: file.displayPath, modifiedAt: file.modifiedAt })),
    fileCount: filesOnDisk.length,
    root,
    filesOnDisk,
  };
}

function missingSource(platform: AutoMemoryPlatform, directory: string): ScannedSource {
  return {
    platform,
    directory,
    status: "missing",
    files: [],
    fileCount: 0,
    root: "",
    filesOnDisk: [],
  };
}

function publicSource(source: ScannedSource): AutoMemorySourceStatusRow {
  return {
    platform: source.platform,
    directory: source.directory,
    status: source.status,
    files: source.files,
    fileCount: source.fileCount,
    ...(source.error !== undefined ? { error: source.error } : {}),
  };
}

function extractEntries(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const bullets = lines
    .map((line) => /^\s*[-*+]\s+(.+?)\s*$/.exec(line)?.[1])
    .filter((line): line is string => line !== undefined)
    .map(cleanEntry)
    .filter(Boolean);
  if (bullets.length > 0) return bullets;
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((block) => cleanEntry(block))
    .filter(Boolean);
}

function cleanEntry(value: string): string {
  return value
    .replace(/^#+\s*/, "")
    .replace(/\s+\[[^\]]+\]\([^)]*\)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeEntry(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function dateForMemory(text: string, modifiedAt: string): string {
  const match =
    /(?:^|\n)\s*(?:date|created|updated)\s*:\s*(\d{4}-\d{2}-\d{2})\b/i.exec(text) ??
    /^\s*[-*+]\s*\[?(\d{4}-\d{2}-\d{2})\b/.exec(text);
  return match?.[1] ?? modifiedAt.slice(0, 10);
}

function isWriteBlocked(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === "MEMORY_WRITE_BLOCKED"
  );
}
