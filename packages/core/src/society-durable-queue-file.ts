/**
 * The default queue file of a society run's durable dispatch, used when `durableDispatch.queueFilePath` is not set.
 *
 * Each run gets its own file, `<cwd>/.omega/societies/<societyId>/run-<ms>-<id>.jsonl`, so two runs of one
 * `societyId` never share items: a re-run without `resume` runs every subtask again, as it does with no queue. The
 * `<id>` is the next number (8 hex digits) after the highest one of that millisecond in the directory, and the file is
 * created exclusively, so the newest run has the last name and the same inputs on the same files give the same path
 * (a run's result carries it). A run with `resume: true` reopens the newest file of its `societyId` instead. The
 * society id is one path segment (`encodeURIComponent`, or a SHA-256 name for `.`, `..` and long ids), so no id
 * reaches outside `.omega/societies`.
 *
 * Cleanup: `runSociety` removes its file when the run is `completed` or its id was not declared (nothing can resume
 * it). Run files under `.omega/societies` not written for `SOCIETY_DURABLE_QUEUE_MAX_AGE_MS` are removed in the
 * background, after a run opened its file, never on the way to opening it. Only names this module writes are removed,
 * never a file a run in this process holds. A file that cannot be made is not an error for the run: the caller uses an in-memory queue and says why.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, type Dirent, lstatSync, mkdirSync, openSync, promises as fsPromises, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/** How long a default queue file may go unwritten before a later run removes it: seven days. */
export const SOCIETY_DURABLE_QUEUE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const RUN_FILE = /^run-\d{15}-[0-9a-f]{8}\.jsonl(?:\.lock)?$/;
const MAX_SEGMENT_LENGTH = 120;

/** The directory under `.omega/societies` that holds the default queue files of one society id. */
export function societyDurableQueueDirectory(root: string, societyId: string): string {
  const encoded = encodeURIComponent(societyId).replace(/\*/g, "%2A");
  const segment = encoded === "." || encoded === ".." || encoded.length > MAX_SEGMENT_LENGTH
    ? `sha256-${createHash("sha256").update(societyId).digest("hex").slice(0, 32)}`
    : encoded;
  return path.join(root, ".omega", "societies", segment);
}

/**
 * Open the default queue file of a run: the newest file of the society with `resume`, else a new one. The file is
 * created (empty) here, so a directory that cannot be written is found before any subtask is submitted. Opening reads
 * only this society's own directory: the removal of old run files is scheduled to run in the background afterwards.
 * The file stays held (the background removal never touches it) until `releaseSocietyDurableQueueFile` or
 * `removeSocietyDurableQueueFile`.
 */
export function openSocietyDurableQueueFile(input: {
  readonly societyId: string;
  readonly resume: boolean;
  readonly root?: string;
}): { readonly queueFilePath: string } | { readonly error: string } {
  let directory: string | undefined;
  try {
    const root = input.root ?? process.cwd();
    directory = societyDurableQueueDirectory(root, input.societyId);
    // Held before it is made, so this process's background removal never removes the directory under the new file.
    holdDirectory(directory);
    const queueFilePath = openRunFileIn(directory, input.resume);
    const held = path.resolve(queueFilePath);
    heldRunFiles.set(held, (heldRunFiles.get(held) ?? 0) + 1);
    scheduleSocietyDurableQueuePrune(root);
    return { queueFilePath };
  } catch (error) {
    if (directory !== undefined) releaseDirectory(directory);
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The newest run file of `directory` with `resume`, else a new one; made again when a removal races the open. */
function openRunFileIn(directory: string, resume: boolean): string {
  for (let attempt = 1; ; attempt += 1) {
    try {
      mkdirSync(directory, { recursive: true });
      const latest = resume
        ? readdirSync(directory).filter((name) => RUN_FILE.test(name) && name.endsWith(".jsonl")).sort().pop()
        : undefined;
      if (latest === undefined) return createRunFile(directory);
      const queueFilePath = path.join(directory, latest);
      const info = lstatSync(queueFilePath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`refusing to open non-regular or symlinked society queue file: ${queueFilePath}`);
      }
      // Resume reopens the file as it is: opened for writing, never created or truncated here, refusing symlinks.
      const openFlags = fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0);
      const fd = openSync(queueFilePath, openFlags);
      closeSync(fd);
      return queueFilePath;
    } catch (error) {
      // Another process's removal (or one that started before this directory was held) can remove the empty directory
      // between its mkdir and the file's create: make it again.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 3) throw error;
    }
  }
}

/**
 * Create a new, empty run file: `run-<ms>-<n>.jsonl`, where `<n>` follows the highest number of that millisecond in
 * the directory (a lock left by a removed file counts too). The exclusive create (`wx`) makes a name taken by another
 * run at the same moment move on to the next number instead of sharing its file.
 */
function createRunFile(directory: string): string {
  const prefix = `run-${String(Date.now()).padStart(15, "0")}-`;
  let next = 0;
  for (const name of readdirSync(directory)) {
    if (RUN_FILE.test(name) && name.startsWith(prefix)) {
      next = Math.max(next, Number.parseInt(name.slice(prefix.length, prefix.length + 8), 16) + 1);
    }
  }
  for (; next <= 0xffffffff; next += 1) {
    const file = path.join(directory, `${prefix}${next.toString(16).padStart(8, "0")}.jsonl`);
    try {
      writeFileSync(file, "", { flag: "wx" });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`no free run file name left for this millisecond in ${directory}`);
}

/** Remove a run's default queue file, its lock, and its society directory when that is left empty. */
export function removeSocietyDurableQueueFile(queueFilePath: string): void {
  for (const file of [queueFilePath, `${queueFilePath}.lock`]) {
    try { unlinkSync(file); } catch { /* already gone */ }
  }
  releaseSocietyDurableQueueFile(queueFilePath);
  try { rmdirSync(path.dirname(queueFilePath)); } catch { /* not empty, or already gone */ }
}

/** Stop holding a run's default queue file that stays on disk: the background removal may remove it once it is old. */
export function releaseSocietyDurableQueueFile(queueFilePath: string): void {
  const held = path.resolve(queueFilePath);
  const count = heldRunFiles.get(held);
  if (count === undefined) return;
  if (count <= 1) heldRunFiles.delete(held);
  else heldRunFiles.set(held, count - 1);
  releaseDirectory(path.dirname(queueFilePath));
}

/**
 * Remove the run files under `<root>/.omega/societies` not written for `SOCIETY_DURABLE_QUEUE_MAX_AGE_MS`, now, on the
 * calling thread. Run starts do not call this: they schedule the background removal.
 */
export function pruneSocietyDurableQueueFiles(root: string, now: number = Date.now()): void {
  const societies = path.join(root, ".omega", "societies");
  let directories: string[];
  try {
    directories = readdirSync(societies, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return;
  }
  for (const directory of directories) {
    const full = path.join(societies, directory);
    try {
      for (const name of readdirSync(full)) {
        if (!RUN_FILE.test(name)) continue;
        const file = path.join(full, name);
        if (isHeldRunFileName(file)) continue;
        const info = lstatSync(file);
        if (info.isSymbolicLink()) continue;
        if (now - info.mtimeMs > SOCIETY_DURABLE_QUEUE_MAX_AGE_MS) unlinkSync(file);
      }
      if (readdirSync(full).length === 0 && !heldDirectories.has(path.resolve(full))) rmdirSync(full);
    } catch {
      // Another run may be writing or removing the same directory; the next run tries again.
    }
  }
}

/** Default run files (resolved paths) runs in this process hold, with how many runs hold each: never removed by age. */
const heldRunFiles = new Map<string, number>();
/** Society directories (resolved paths) that hold a run file of this process, or are being opened: never removed. */
const heldDirectories = new Map<string, number>();

function holdDirectory(directory: string): void {
  const key = path.resolve(directory);
  heldDirectories.set(key, (heldDirectories.get(key) ?? 0) + 1);
}

function releaseDirectory(directory: string): void {
  const key = path.resolve(directory);
  const count = heldDirectories.get(key) ?? 0;
  if (count <= 1) heldDirectories.delete(key);
  else heldDirectories.set(key, count - 1);
}

/** Whether `file` (a run file or its `.lock`) belongs to a run file this process holds. */
function isHeldRunFileName(file: string): boolean {
  const resolved = path.resolve(file);
  return heldRunFiles.has(resolved.replace(/\.lock$/, ""));
}

const SOCIETY_PRUNE_MIN_INTERVAL_MS = 10 * 60 * 1000;

interface SocietyPruneState {
  /** When the last removal pass for the root was scheduled. */
  scheduledAt: number;
  /** Before this instant no run file seen by the last pass can be old enough, so a pass would remove nothing. */
  quietUntil: number;
  /** The pass in flight, if one is. */
  running: Promise<void> | undefined;
}

const societyPruneStates = new Map<string, SocietyPruneState>();

/**
 * Schedule the background removal of `<root>/.omega/societies` run files not written for
 * `SOCIETY_DURABLE_QUEUE_MAX_AGE_MS`: at the first run start of a root in this process, then at most once every ten
 * minutes, and not at all while no file the last pass saw can be old enough. The pass runs after the caller returns,
 * with asynchronous file calls, so a run start never lists or reads another society's directory. Files created after
 * a pass are newer than it, so skipping until the oldest file it kept turns seven days old misses nothing it wrote.
 */
function scheduleSocietyDurableQueuePrune(root: string): void {
  const key = path.resolve(root);
  const now = Date.now();
  const state = societyPruneStates.get(key);
  if (state !== undefined && (state.running !== undefined || now - state.scheduledAt < SOCIETY_PRUNE_MIN_INTERVAL_MS || now < state.quietUntil)) return;
  const next: SocietyPruneState = state ?? { scheduledAt: now, quietUntil: 0, running: undefined };
  next.scheduledAt = now;
  societyPruneStates.set(key, next);
  next.running = new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      pruneSocietyDurableQueueFilesInBackground(key, Date.now())
        .then((quietUntil) => { next.quietUntil = quietUntil; }, () => { next.quietUntil = 0; })
        .finally(() => { next.running = undefined; resolve(); });
    }, 0);
    // A process that is otherwise done does not wait for the removal: the next process does it.
    timer.unref?.();
  });
}

/**
 * The background pass: removes the run files not written for `SOCIETY_DURABLE_QUEUE_MAX_AGE_MS` and the society
 * directories left empty, skipping what this process holds. Returns the instant before which a pass would remove
 * nothing it saw (the oldest kept run file's seven-day mark), or `now` when a directory could not be read.
 */
async function pruneSocietyDurableQueueFilesInBackground(root: string, now: number): Promise<number> {
  const societies = path.join(root, ".omega", "societies");
  let entries: Dirent[];
  try {
    entries = await fsPromises.readdir(societies, { withFileTypes: true });
  } catch {
    // No societies directory yet: every run file made from now on is new.
    return now + SOCIETY_DURABLE_QUEUE_MAX_AGE_MS;
  }
  let quietUntil = now + SOCIETY_DURABLE_QUEUE_MAX_AGE_MS;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(societies, entry.name);
    let kept = 0;
    try {
      for (const name of await fsPromises.readdir(full)) {
        if (!RUN_FILE.test(name)) { kept += 1; continue; }
        const file = path.join(full, name);
        const info = await fsPromises.lstat(file);
        if (!info.isSymbolicLink() && !isHeldRunFileName(file) && now - info.mtimeMs > SOCIETY_DURABLE_QUEUE_MAX_AGE_MS) {
          await fsPromises.unlink(file);
          continue;
        }
        kept += 1;
        if (!info.isSymbolicLink()) quietUntil = Math.min(quietUntil, info.mtimeMs + SOCIETY_DURABLE_QUEUE_MAX_AGE_MS);
      }
    } catch {
      // Another run may be writing or removing the same directory: look again at the next pass.
      quietUntil = now;
      continue;
    }
    if (kept === 0 && !heldDirectories.has(path.resolve(full))) {
      // A run that makes its file here in the meantime makes the directory again (openRunFileIn).
      await fsPromises.rmdir(full).catch(() => undefined);
    }
  }
  return quietUntil;
}

/** Wait for the background removal pass of `root` scheduled by a run start, if one is in flight (for tests). @internal */
export async function waitForSocietyDurableQueuePruneForTests(root: string): Promise<void> {
  await societyPruneStates.get(path.resolve(root))?.running;
}

/** Forget every root's removal schedule, so the next run start schedules a pass (for tests). @internal */
export function resetSocietyDurableQueuePruneForTests(): void {
  societyPruneStates.clear();
}
