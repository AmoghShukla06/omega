import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import type { TraceEvent } from "./types.js";
import type { TraceStore } from "./tracing.js";

/** The bytes that close the array: the last line break, `]`, and the trailing line break. */
const ARRAY_CLOSE = "\n]\n";

/**
 * One queue per file (by resolved path) for every `FileTraceSink` in this process, so two sinks on one
 * path never write it, or its temporary file, at the same moment. (`resolveDefaultTraceSink` shares one
 * sink per file; a caller may still build several.)
 */
const fileQueues = new Map<string, Promise<void>>();

function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const result = (fileQueues.get(key) ?? Promise.resolve()).then(task);
  // Keep the chain alive after a failed task; the caller of that task still sees its error.
  const settled = result.then(() => undefined, () => undefined);
  fileQueues.set(key, settled);
  void settled.then(() => {
    if (fileQueues.get(key) === settled) fileQueues.delete(key);
  });
  return result;
}

/**
 * A trace store backed by one JSON file that holds an array of events.
 *
 * The file stays a plain JSON array, one event per line. Every `record` holds the file's lock, the `<file>.lock`
 * directory that every `FileTraceSink` in any process takes (a lock whose process is gone, or that is 30 seconds
 * old, is removed; a `record` that waits 5 seconds for it rejects). A sink's first `record` reads the file, even
 * when a `list` already has, and rewrites it in that layout (through a temporary file and a rename); every later
 * `record` writes only the new event over the closing `]` and closes the array again, so the cost of a write
 * does not grow with the trace. Records are written in the order they were called, one at a time, and so are the
 * records of every other `FileTraceSink` in this process on the same path; `list` waits for the writes before it
 * and takes no lock. On load, array entries that are not trace events are skipped, and they are gone after the
 * first write. An append is written in place, not atomically: when a crash cut the last one short, the load
 * keeps every complete event line and drops the cut one, and the next `record` rewrites the file whole. Any
 * other file that is not valid JSON makes `record` and `list` reject. When the file's size is not what this sink
 * last wrote (another writer, a log rotation that truncated it), the sink re-reads the file and rewrites it
 * whole instead of appending; `list` re-reads it then, and on every call before this sink has written.
 */
export class FileTraceSink implements TraceStore {
  private loaded = false;
  private events: TraceEvent[] = [];
  /** The file's size in bytes after this sink's last write; undefined until this process has written. */
  private writtenBytes: number | undefined;
  private readonly queueKey: string;

  /**
   * @param filePath - The JSON file. It and its parent directories are created on the first write.
   */
  constructor(private readonly filePath: string) {
    this.queueKey = path.resolve(filePath);
  }

  /**
   * Takes the file's lock, loads the file if needed and appends the event. Concurrent calls are written
   * one after another, in call order.
   */
  record(event: TraceEvent): Promise<void> {
    return enqueue(this.queueKey, () => withFileStoreLock(this.filePath, "trace sink", () => this.write(event)));
  }

  /**
   * Waits for this process's pending writes to the file, loads it if needed, and returns the events
   * of one trace, or every event when `traceId` is omitted or empty.
   */
  list(traceId?: string): Promise<TraceEvent[]> {
    return enqueue(this.queueKey, async () => {
      // This sink has not written the file, or it changed since (another writer, a rotation): read what is there now.
      if (this.loaded && (this.writtenBytes === undefined || (await this.sizeOnDisk()) !== this.writtenBytes)) {
        this.loaded = false;
      }
      await this.load();
      return this.events.filter((event) => !traceId || event.traceId === traceId);
    });
  }

  private async write(event: TraceEvent): Promise<void> {
    // Append only over what this sink wrote: under the lock no other sink is writing, and a write by any
    // other sink since then changed the file's size (an append grows it; a rewrite adds to a fresh read).
    if (this.writtenBytes !== undefined && this.events.length > 0 && (await this.sizeOnDisk()) === this.writtenBytes) {
      this.events.push(event);
      await this.append(event);
      return;
    }
    // First write of this sink, or the file changed under it (another sink or process on the same path, a
    // truncation by log rotation, a deleted file): read what is there now, even when a `list` loaded it
    // already, and rewrite it whole, so an append never lands at a stale offset and no event another
    // writer added is dropped.
    this.loaded = false;
    await this.load();
    this.events.push(event);
    await this.rewrite();
  }

  private async sizeOnDisk(): Promise<number | undefined> {
    try {
      return (await stat(this.filePath)).size;
    } catch (error) {
      if (isMissingFileError(error)) return undefined;
      throw error;
    }
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }

    this.events = [];
    let text: string;
    try {
      text = await withTraceFile(this.filePath, false, (handle) => handle.readFile("utf8"));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      text = "";
    }
    // An empty file (truncated by log rotation, or missing) holds no events.
    const raw = text.trim() === "" ? [] : parseTraceFile(text);
    if (Array.isArray(raw)) {
      this.events = raw.filter(isTraceEvent);
    }

    this.loaded = true;
  }

  /**
   * Writes the whole array in the one-event-per-line layout, atomically: through a new private file with
   * an unguessable name (created exclusively, so nothing planted at that name is followed) and a rename.
   */
  private async rewrite(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${randomBytes(8).toString("hex")}.tmp`;
    const content = `[\n${this.events.map((item) => JSON.stringify(item)).join(",\n")}${ARRAY_CLOSE}`;
    try {
      await writeFile(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(tmpPath, this.filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
    this.writtenBytes = Buffer.byteLength(content, "utf8");
  }

  /** Overwrites the closing bytes with `,<event>` and closes the array again, in one positional write. */
  private async append(event: TraceEvent): Promise<void> {
    const chunk = Buffer.from(`,\n${JSON.stringify(event)}${ARRAY_CLOSE}`, "utf8");
    const position = this.writtenBytes! - Buffer.byteLength(ARRAY_CLOSE, "utf8");
    await withTraceFile(this.filePath, true, (handle) => handle.write(chunk, 0, chunk.length, position));
    this.writtenBytes = position + chunk.length;
  }

  // Declared last so the lines above keep their numbers (docs cite them).

  /**
   * Writes several events under one hold of the file's lock: the same lock, queue and layout as `record`, so the
   * events land in array order after every earlier `record` or `recordBatch` of any `FileTraceSink` in this process
   * on the same path. The batch is one positional append over the closing `]` (or, when `record` would rewrite the
   * file, one whole rewrite that includes it); a crash that cuts the append short is recovered on load like a cut
   * `record`. When the write fails, this sink forgets what it last wrote, so its next write or `list` re-reads the
   * file instead of trusting events that may not have landed. An empty batch resolves without touching the file.
   * `DeferredTraceSink` calls it once per drained backlog.
   */
  recordBatch(events: readonly TraceEvent[]): Promise<void> {
    if (events.length === 0) return Promise.resolve();
    const batch = [...events];
    return enqueue(this.queueKey, () => withFileStoreLock(this.filePath, "trace sink", () => this.writeBatch(batch)));
  }

  private async writeBatch(events: readonly TraceEvent[]): Promise<void> {
    try {
      // The same rule as `write`: append only over what this sink wrote, else re-read and rewrite whole.
      if (this.writtenBytes !== undefined && this.events.length > 0 && (await this.sizeOnDisk()) === this.writtenBytes) {
        await this.appendMany(events);
        for (const event of events) this.events.push(event);
        return;
      }
      this.loaded = false;
      await this.load();
      for (const event of events) this.events.push(event);
      await this.rewrite();
    } catch (error) {
      this.loaded = false;
      this.writtenBytes = undefined;
      throw error;
    }
  }

  /** Overwrites the closing bytes with `,<event>` for each event and closes the array again, in one positional write. */
  private async appendMany(events: readonly TraceEvent[]): Promise<void> {
    const chunk = Buffer.from(`${events.map((event) => `,\n${JSON.stringify(event)}`).join("")}${ARRAY_CLOSE}`, "utf8");
    const position = this.writtenBytes! - Buffer.byteLength(ARRAY_CLOSE, "utf8");
    await withTraceFile(this.filePath, true, async (handle) => {
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, position + offset);
        if (bytesWritten <= 0) throw Object.assign(new Error(`Trace file write made no progress: ${this.filePath}`), { code: "EIO" });
        offset += bytesWritten;
      }
    });
    this.writtenBytes = position + chunk.length;
  }
}

/** Opens the trace file itself, never a symlink planted in its place, and only when it is a regular file. */
async function withTraceFile<T>(filePath: string, writable: boolean, use: (handle: Awaited<ReturnType<typeof open>>) => Promise<T>): Promise<T> {
  const handle = await open(filePath, (writable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw Object.assign(new Error(`Trace file is not a regular file: ${filePath}`), { code: "EINVAL" });
    return await use(handle);
  } finally {
    await handle.close();
  }
}

/**
 * Parses the file. When it is not valid JSON but is this sink's layout (`[` alone on the first line,
 * then one event per line) cut short by a crash during an append, returns the events of every complete
 * line before the cut. Anything else rethrows the parse error.
 */
function parseTraceFile(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    const recovered = recoverCutShortAppend(text);
    if (recovered === undefined) throw error;
    return recovered;
  }
}

function recoverCutShortAppend(text: string): unknown[] | undefined {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "[") return undefined;
  const body = lines.slice(1).map((line) => line.trim()).filter((line) => line !== "" && line !== "]");
  const events: unknown[] = [];
  for (const [index, line] of body.entries()) {
    // A complete line is one event; the separator or the closing bracket may trail it.
    try {
      events.push(JSON.parse(line.replace(/[\s,\]]+$/u, "")) as unknown);
    } catch {
      // Only the last line can be the one a crash cut short.
      if (index !== body.length - 1) return undefined;
    }
  }
  return events;
}

function isTraceEvent(value: unknown): value is TraceEvent {
  if (!value || typeof value !== "object") {
    return false;
  }
  const event = value as Partial<TraceEvent>;
  return (
    typeof event.id === "string" &&
    typeof event.traceId === "string" &&
    typeof event.runId === "string" &&
    typeof event.kind === "string" &&
    typeof event.timestamp === "string" &&
    Boolean(event.data) &&
    typeof event.data === "object" &&
    !Array.isArray(event.data)
  );
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
