import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DurableRunStore, JsonValue } from "@omega/core";
import type { TuiMessage, TuiToolCard, TuiToolState } from "./types.js";

/** The directory below the session store root that holds every session's long tool outputs. */
export const TOOL_OUTPUT_DIRECTORY = "tool-output";

/** Keep the in-memory settled card bounded; the complete body lives in the sibling artifact file. */
const MAX_CARD_TEXT_CHARS = 16_384;
const CHAT_TOOL_OUTPUTS_METADATA_KEY = "chatToolOutputArtifacts";

export interface WrittenToolOutput {
  readonly artifactId: string;
  readonly outputPath: string;
}

export interface StoredToolOutputArtifact {
  readonly artifactId: string;
  readonly name: string;
  readonly state: TuiToolState;
  readonly outputPath: string;
  readonly detail?: string;
  readonly output?: string;
  readonly raw?: string;
  readonly summary?: string;
  readonly elapsedMs?: number;
  readonly turn?: number;
}

function safeSegment(value: string): string {
  const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const readable = normalized.length > 0 ? normalized.slice(0, 64) : "item";
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return `${readable}-${digest}`;
}

function capCardText(value: string | undefined): string | undefined {
  if (value === undefined || value.length <= MAX_CARD_TEXT_CHARS) return value;
  return `${value.slice(0, MAX_CARD_TEXT_CHARS)}\n…(${value.length - MAX_CARD_TEXT_CHARS} chars truncated)`;
}

/** The directory one chat session's long tool outputs are written to, below `outputRoot`. */
export function toolOutputSessionDirectory(outputRoot: string, sessionId: string): string {
  return path.join(outputRoot, safeSegment(sessionId));
}

/**
 * Whether `outputPath` has the shape {@link writeToolOutputFile} writes: a `.txt` file in a session
 * directory directly below a `tool-output` directory. A record's metadata names the path, so this keeps
 * a crafted record from pointing the pager or `/copy` at any other file.
 */
export function isToolOutputFilePath(outputPath: string): boolean {
  const resolved = path.resolve(outputPath);
  return (
    path.extname(resolved) === ".txt" &&
    path.basename(path.dirname(path.dirname(resolved))) === TOOL_OUTPUT_DIRECTORY
  );
}

/** Whether one of `folders` is a symbolic link; a folder that does not exist is not. */
function anyLinked(...folders: readonly string[]): boolean {
  return folders.some((folder) => lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink());
}

/**
 * The saved output files that go with a session: those of its folder, then those its record lists that are files in
 * another session folder of this store. Nothing is reached through a linked folder.
 */
export function savedToolOutputFiles(
  outputRoot: string,
  sessionId: string,
  record: { readonly metadata?: Record<string, unknown> },
): string[] {
  const own = toolOutputSessionDirectory(outputRoot, sessionId);
  const listed = restoreToolOutputArtifacts(record).map((artifact) =>
    path.resolve(artifact.outputPath),
  );
  const files = [
    ...(anyLinked(outputRoot, own) || !existsSync(own)
      ? []
      : readdirSync(own, { withFileTypes: true })
          .filter((entry) => !entry.isDirectory())
          .map((entry) => path.join(own, entry.name))),
    ...listed.filter(
      (file) =>
        path.dirname(path.dirname(file)) === path.resolve(outputRoot) &&
        path.extname(file) === ".txt" &&
        !anyLinked(outputRoot, path.dirname(file)) &&
        lstatSync(file, { throwIfNoEntry: false })?.isFile() === true,
    ),
  ];
  return [...new Set(files)].sort();
}

/** Write a complete sanitized tool body below the local session store, atomically and owner-only. */
export function writeToolOutputFile(
  outputRoot: string,
  sessionId: string,
  toolId: string,
  output: string,
): WrittenToolOutput | undefined {
  try {
    const directory = toolOutputSessionDirectory(outputRoot, sessionId);
    // A checked-in `.omega` can carry a linked folder, which would put the output (and a chmod) somewhere else.
    if (anyLinked(path.dirname(outputRoot), outputRoot, directory)) return undefined;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const artifactId = `${safeSegment(toolId)}-${randomUUID()}`;
    const filename = `${artifactId}.txt`;
    const target = path.join(directory, filename);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, output, { encoding: "utf8", mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, target);
    return { artifactId, outputPath: target };
  } catch {
    return undefined;
  }
}

/** Read an artifact referenced by a TUI card; a missing/removed artifact falls back to its preview. */
export function readToolOutputFile(outputPath: string): string | undefined {
  try {
    if (!isToolOutputFilePath(outputPath) || !lstatSync(outputPath).isFile()) return undefined;
    const directory = path.dirname(path.resolve(outputPath));
    if (anyLinked(path.dirname(directory), directory)) return undefined;
    return readFileSync(outputPath, "utf8");
  } catch {
    return undefined;
  }
}

function artifactFromJson(value: unknown): StoredToolOutputArtifact | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (
    typeof row.artifactId !== "string" ||
    typeof row.name !== "string" ||
    (row.state !== "ok" &&
      row.state !== "failed" &&
      row.state !== "queued" &&
      row.state !== "running") ||
    typeof row.outputPath !== "string"
  )
    return undefined;
  const output = typeof row.output === "string" ? capCardText(row.output) : undefined;
  const raw = typeof row.raw === "string" ? capCardText(row.raw) : undefined;
  return {
    artifactId: row.artifactId,
    name: row.name,
    state: row.state,
    outputPath: row.outputPath,
    ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(raw !== undefined ? { raw } : {}),
    ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
    ...(typeof row.elapsedMs === "number" ? { elapsedMs: row.elapsedMs } : {}),
    ...(typeof row.turn === "number" ? { turn: row.turn } : {}),
  };
}

export function restoreToolOutputArtifacts(record: {
  readonly metadata?: Record<string, unknown>;
}): StoredToolOutputArtifact[] {
  const raw = record.metadata?.[CHAT_TOOL_OUTPUTS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw
    .map(artifactFromJson)
    .filter((artifact): artifact is StoredToolOutputArtifact => artifact !== undefined);
}

/** Whether `file` resolves to a path inside `root` (not `root` itself). */
export function isInsideDirectory(root: string, file: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Repaint saved long-output cards after a session resume; the pager lazily reads their full files. A
 * saved path outside `outputRoot` (the store's own tool-output directory) is dropped, so a record's
 * metadata cannot point the pager or `/copy` at another file; that card shows its preview only.
 */
export function restoredToolOutputMessages(
  record: {
    readonly metadata?: Record<string, unknown>;
  },
  outputRoot: string,
): TuiMessage[] {
  return restoreToolOutputArtifacts(record).map((artifact): TuiMessage => {
    const tool: TuiToolCard = {
      name: artifact.name,
      state: artifact.state,
      ...(isInsideDirectory(outputRoot, artifact.outputPath)
        ? { outputPath: artifact.outputPath }
        : {}),
      ...(artifact.detail !== undefined ? { detail: artifact.detail } : {}),
      ...(artifact.output !== undefined ? { output: artifact.output } : {}),
      ...(artifact.raw !== undefined ? { raw: artifact.raw } : {}),
      ...(artifact.summary !== undefined ? { summary: artifact.summary } : {}),
      ...(artifact.elapsedMs !== undefined ? { elapsedMs: artifact.elapsedMs } : {}),
    };
    return {
      id: `tool-output-${artifact.artifactId}`,
      role: "tool",
      text: artifact.detail ?? "",
      tool,
    };
  });
}

const persistenceQueues = new WeakMap<object, Map<string, Promise<void>>>();

/** Append only the small card index to the durable record; the large body remains a file. */
export function persistToolOutputArtifact(
  store: DurableRunStore,
  recordId: string,
  artifact: StoredToolOutputArtifact,
): Promise<void> {
  let byRecord = persistenceQueues.get(store);
  if (byRecord === undefined) {
    byRecord = new Map();
    persistenceQueues.set(store, byRecord);
  }
  const previous = byRecord.get(recordId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const record = await store.get(recordId);
      if (record === undefined) return;
      const existing = restoreToolOutputArtifacts(record);
      if (existing.some((row) => row.artifactId === artifact.artifactId)) return;
      await store.update(recordId, {
        metadata: {
          [CHAT_TOOL_OUTPUTS_METADATA_KEY]: [...existing, artifact] as unknown as JsonValue,
        },
      });
    })
    .catch(() => undefined);
  byRecord.set(recordId, next);
  void next.finally(() => {
    if (byRecord?.get(recordId) === next) byRecord.delete(recordId);
  });
  return next;
}
