/**
 * D3 — SERIALIZED, ATOMIC document replacement for the JSON-backed memory store.
 *
 * WHAT WENT WRONG WITHOUT THIS. {@link FileMemoryStore} mutated its whole document with a
 * read-modify-write against an in-memory snapshot taken at `load()` time and never refreshed:
 *
 *  - two store instances (or two OS processes) each flushed their own stale snapshot, so the second
 *    write ERASED the first writer's taught fact while BOTH `put()` calls resolved and both tool cards
 *    rendered "done";
 *  - every concurrent writer inside one process raced the SAME temp path — `${file}.${pid}.tmp` — so
 *    seven of eight `put()` calls threw `ENOENT` from `rename` while the record that actually landed came
 *    from a call that reported failure. Reporting was inverted in both directions.
 *
 * WHAT WENT WRONG WITH THE FIRST REPAIR (found by attack, closed here). The repair made the lock file AND
 * the publication temp file THE SAME FILE: a writer created `<file>.lock`, wrote the new document into it,
 * and renamed it over the target. That is one syscall cheaper and catastrophically wrong, because the lock
 * is also breakable by age. Measured, with two real `FileMemoryStore.put()` calls and `SIGSTOP` as the only
 * intervention: a suspended writer's lock aged past {@link MEMORY_FILE_LOCK_STALE_MS}, a second writer
 * `rm`-ed it and created its own, and when the first writer resumed its `rename(lockPath, target)` moved
 * the SECOND writer's still-empty lock file over the memory document. Result: a 0-byte, unparseable store,
 * 800 taught facts unreachable, and the writer that destroyed them reported `RESOLVED`.
 *
 * THE DESIGN NOW. Three separations, each closing one leg of that failure:
 *
 *  1. THE LOCK IS A PURE MUTEX. It never carries document bytes and is never renamed. Publication goes
 *     through a temp path unique to THIS call (pid + counter + random), so no two writers can ever name
 *     the same publication file and a `rename` can only ever move bytes this call wrote.
 *  2. THE LOCK IS OWNED. Acquiring writes a unique token into it. Immediately before publishing, the
 *     holder re-reads the lock and checks the token is still its own. A holder whose lock was broken
 *     REFUSES TO PUBLISH and throws {@link MemoryFileLockError} — it reports failure, and the document
 *     another writer published in the meantime survives untouched. Reporting is no longer inverted.
 *  3. THE LOCK IS HEARTBEATED. A live holder refreshes its lock's mtime on a timer, so age only accuses a
 *     holder that has genuinely stopped (crashed, `SIGSTOP`, throttled container, laptop sleep). Breaking
 *     such a lock stays safe because of (2): the stopped holder can never publish over the breaker.
 *
 * `build` still runs while the lock is held, so it may read the current on-disk document and merge another
 * writer's records into what it is about to write — that read-inside-the-lock is what turns
 * last-writer-wins into a merge.
 *
 * In-process callers are additionally chained onto one tail promise per path, so concurrent writers in a
 * single process queue instead of spinning on the filesystem.
 *
 * A lock is a liveness risk, so: every wait is bounded ({@link MEMORY_FILE_LOCK_TIMEOUT_MS}), a lock whose
 * holder demonstrably stopped is broken by age ({@link MEMORY_FILE_LOCK_STALE_MS}), and a failed write
 * removes its own lock in a `finally` rather than leaving the path wedged.
 */
import { registerInProcessFileTurn } from "./stores/memory-erasure-sync.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { open, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { notifyDocumentPublished, refuseLinkedTarget, resolveStorePath, resolveStoreTarget, sweepOrphanedTempFiles, syncDirectory } from "./memory-file-durability.js";
/** Age past which a lock file is assumed to belong to a stopped holder and is broken. */
export const MEMORY_FILE_LOCK_STALE_MS = 10_000;
/** Ceiling on waiting for a lock, so a wedged path fails loudly instead of hanging a caller forever. */
export const MEMORY_FILE_LOCK_TIMEOUT_MS = 30_000;
/**
 * How often a live holder refreshes its lock's mtime. A quarter of the stale window leaves three missed
 * beats before another writer is entitled to break the lock, so ordinary scheduling jitter never does.
 */
export const MEMORY_FILE_LOCK_HEARTBEAT_MS = Math.floor(MEMORY_FILE_LOCK_STALE_MS / 4);

const IN_PROCESS_TAILS = new Map<string, Promise<unknown>>();
let tempCounter = 0;

/**
 * Why a {@link writeFileExclusively} call refused. Whatever the code, THIS CALL PUBLISHED NOTHING:
 *
 * - `MEMORY_LOCK_TIMEOUT`: the lock stayed held past the wait (`timeoutMs`);
 * - `MEMORY_LOCK_WAIT_ABORTED`: the caller's signal stopped the wait, before the lock was taken;
 * - `MEMORY_LOCK_LOST`: another writer broke this call's lock while it was writing, so it refused to publish;
 * - `MEMORY_WRITE_ABORTED`: the signal fired after the lock was taken, and the check made immediately
 *   before the publishing `rename` refused it;
 * - `MEMORY_LOCK_UNAVAILABLE`: an error constructed without a code (no more specific reason is known).
 */
export type MemoryFileLockErrorCode =
  | "MEMORY_LOCK_TIMEOUT"
  | "MEMORY_LOCK_WAIT_ABORTED"
  | "MEMORY_LOCK_LOST"
  | "MEMORY_WRITE_ABORTED"
  | "MEMORY_LOCK_UNAVAILABLE";

/** A typed failure a caller can surface instead of silently losing a write. The write did NOT land. */
export class MemoryFileLockError extends Error {
  constructor(
    message: string,
    readonly filePath: string,
    readonly code: MemoryFileLockErrorCode = "MEMORY_LOCK_UNAVAILABLE",
    options?: { readonly cause?: unknown }
  ) {
    super(message, options);
    this.name = "MemoryFileLockError";
  }
}

function lockPathFor(filePath: string): string {
  return `${filePath}.lock`;
}

/** A token no other holder can produce, so ownership of a lock file is decidable by reading it. */
function newLockToken(): string {
  return `omega-memory-lock/v1 pid=${process.pid} at=${Date.now()} nonce=${randomBytes(12).toString("hex")}`;
}

function uniqueTempPath(filePath: string): string {
  tempCounter += 1;
  return heldTemp(`${filePath}.${process.pid}.${tempCounter}.${randomBytes(4).toString("hex")}.tmp`);
}

/** The refusal a wait gets when its signal fires: nothing was taken and nothing will be written. */
function waitAborted(filePath: string, signal: AbortSignal): MemoryFileLockError {
  return new MemoryFileLockError(
    "The wait for the memory file lock was stopped (its signal was aborted); nothing was written.",
    filePath,
    "MEMORY_LOCK_WAIT_ABORTED",
    { cause: signal.reason }
  );
}

/** Sleep between polls; an abort rejects at once and clears the timer. */
async function sleep(ms: number, signal: AbortSignal | undefined, filePath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(waitAborted(filePath, signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(waitAborted(filePath, signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolve when `previous` settles; reject at once if the signal fires first. */
async function settledOrAborted(previous: Promise<unknown>, signal: AbortSignal | undefined, filePath: string): Promise<void> {
  if (signal === undefined) {
    await previous.catch(() => undefined);
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      previous.then(() => undefined, () => undefined),
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(waitAborted(filePath, signal));
          return;
        }
        onAbort = () => reject(waitAborted(filePath, signal));
        signal.addEventListener("abort", onAbort, { once: true });
      })
    ]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

async function lockAgeMs(lockPath: string): Promise<number | undefined> {
  try {
    const stats = await stat(lockPath);
    return Date.now() - stats.mtimeMs;
  } catch {
    return undefined; // Vanished between EEXIST and stat: the holder released it, so retry immediately.
  }
}

/** Whether the lock file still carries OUR token. `false` covers "broken", "stolen" and "vanished". */
async function stillOwnsLock(lockPath: string, token: string): Promise<boolean> {
  try {
    // String encoding options can inherit `signal` in Node; an unrelated abort must not look like lost ownership.
    const options = Object.freeze(Object.assign(Object.create(null) as { encoding: "utf8" }, { encoding: "utf8" as const }));
    return (await readFile(lockPath, options)) === token;
  } catch {
    return false;
  }
}

/**
 * Keep a held lock visibly alive. Returns a stop function. The timer is `unref`-ed so holding a lock can
 * never keep a process alive, and every failure is swallowed: a heartbeat that cannot write is exactly the
 * stopped-holder case the age check exists to handle.
 */
function startHeartbeat(lockPath: string): () => Promise<void> {
  let beat = Promise.resolve(); const timer = setInterval(() => {
    const now = new Date();
    beat = utimes(lockPath, now, now).catch(() => undefined);
  }, MEMORY_FILE_LOCK_HEARTBEAT_MS);
  timer.unref?.();
  return () => { clearInterval(timer); return beat; }; // settled before the held directory is closed
}

/**
 * Serialize `fn` against every other in-process caller for the same path. Returned separately from the
 * file lock because chaining promises is free while contending on the filesystem is not.
 *
 * A caller whose signal fires while it queues leaves at once without running `fn`. The next caller still
 * queues behind BOTH that caller and the one it was waiting for, so leaving early never lets a later
 * writer overtake one that is still running.
 */
async function withInProcessTurn<T>(key: string, fn: () => Promise<T>, signal: AbortSignal | undefined, filePath: string): Promise<T> {
  const previous = IN_PROCESS_TAILS.get(key);
  const run = (async (): Promise<T> => {
    if (previous !== undefined) {
      await settledOrAborted(previous, signal, filePath);
    }
    return await fn();
  })();
  const settled = (promise: Promise<unknown>) => promise.then(() => undefined, () => undefined);
  const tail: Promise<unknown> = previous === undefined ? run : Promise.all([settled(previous), settled(run)]);
  IN_PROCESS_TAILS.set(key, tail);
  try {
    return await run;
  } finally {
    if (IN_PROCESS_TAILS.get(key) === tail) {
      IN_PROCESS_TAILS.delete(key);
    }
  }
}

/**
 * Become the sole writer of `filePath`, compute its new contents, and publish them atomically.
 *
 * Throws {@link MemoryFileLockError} rather than publishing when this call's lock was broken while the
 * write was in flight. A caller that sees that error MUST report failure: the write did not land, and the
 * document on disk belongs to whoever broke the lock.
 *
 * `signal` bounds the call to its caller's life: aborting it stops the wait (in-process queue and file
 * lock) at once, and an abort that lands after the lock was taken is honoured by a check made immediately
 * before the publishing `rename`, in the same tick. Either way it throws {@link MemoryFileLockError} and
 * nothing is published. Once the `rename` has been issued the write is no longer cancellable.
 */
export async function writeFileExclusively(
  filePath: string,
  build: () => Promise<string>,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly pinnedRoot?: boolean } = {}
): Promise<void> {
  const signal = options.signal;
  if (signal?.aborted) {
    throw waitAborted(filePath, signal);
  }
  const key = await resolveStoreTarget(filePath, options.pinnedRoot === true); // a link at the document name is refused, and a pinned path must still lie in its root
  const timeoutMs = options.timeoutMs ?? MEMORY_FILE_LOCK_TIMEOUT_MS;
  await withInProcessTurn(key, () => inHeldDirectory(key, options.pinnedRoot === true ? writePinOf(options) ?? storeRootPin(path.dirname(key)) : undefined, async (held) => { // the lock, the temp, the publish and the cleanup stay in one directory
    const name = path.basename(key), target = held.entry(name), lockPath = lockPathFor(target);
    const deadline = Date.now() + timeoutMs;
    let delayMs = 1;
    for (;;) {
      const token = newLockToken();
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      if (signal?.aborted) {
        throw waitAborted(filePath, signal);
      }
      try {
        handle = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        refuseLinkedTarget(lockPath); const age = await lockAgeMs(lockPath); // a link at the lock name (dangling or not) is refused at once, not waited out
        if (age !== undefined && age > MEMORY_FILE_LOCK_STALE_MS) {
          // Safe to break ONLY because a stopped holder re-checks ownership before publishing and will
          // refuse. Without that check this line is what destroyed the document.
          await rm(lockPath, { force: true });
          continue;
        }
        if (Date.now() >= deadline) {
          throw new MemoryFileLockError(
            `Timed out after ${timeoutMs} ms waiting for the memory file lock; refusing to write without it.`,
            filePath,
            "MEMORY_LOCK_TIMEOUT"
          );
        }
        await sleep(delayMs, signal, filePath);
        delayMs = Math.min(delayMs * 2, 25);
        continue;
      }

      let stopHeartbeat: (() => Promise<void>) | undefined;
      let tmpPath: string | undefined;
      let createdTemp: string | undefined;
      try {
        // A null-prototype options object: Node reads `signal` from it, and an inherited one must not abort the lock write.
        await handle.writeFile(token, Object.freeze(Object.assign(Object.create(null) as { encoding?: "utf8" }, { encoding: "utf8" as const })));
        await handle.close();
        handle = undefined;
        stopHeartbeat = startHeartbeat(lockPath);
        await sweepOrphanedTempFiles(target, MEMORY_FILE_LOCK_STALE_MS);

        const contents = await heldLockKey.run(key, build);
        createdTemp = tmpPath = uniqueTempPath(target);
        const written = await writeSyncedInHeldDirectory(held, tmpPath, contents); // the temp descriptor is verified to lie in the held directory before a byte is written (r6 D1R-1)

        // THE OWNERSHIP CHECK. Everything above may have taken arbitrarily long — a stopped process
        // resumes here having been suspended for minutes. If the lock is no longer ours, another writer
        // owns the document and publishing would overwrite work we never saw.
        if (!(await stillOwnsLock(lockPath, token))) {
          throw new MemoryFileLockError(
            "The memory file lock was broken by another writer while this write was in flight; " +
              "refusing to publish over the document that writer produced. The write did NOT land.",
            filePath,
            "MEMORY_LOCK_LOST"
          );
        }
        // The last chance to stop: checked in the same tick as the rename is issued, so an abort either
        // lands here (nothing is published) or after the rename (the write landed).
        if (signal?.aborted) {
          throw new MemoryFileLockError(
            "The memory write was stopped (its signal was aborted) before it was published; the write did NOT land.",
            filePath,
            "MEMORY_WRITE_ABORTED",
            { cause: signal.reason }
          );
        }
        refuseLinkedTarget(target); held.refuseMovedSync(); const before = held.identityOfSync(name); // the held directory is still the one its path names, immediately before the publish
        await rename(tmpPath, target); // both names are looked up in the held directory (by path where the platform has no such lookup, see `HeldStoreDirectory`)
        tmpPath = undefined; confirmPublished(held, name, before, options.pinnedRoot === true ? written : undefined); // and the published name in a pinned root is the temp written above
        notifyDocumentPublished(key);
        await syncDirectory(held.entry("."));
      } finally {
        if (createdTemp !== undefined) releaseStoreTemp(createdTemp);
        await stopHeartbeat?.();
        if (handle !== undefined) {
          await handle.close().catch(() => undefined);
        }
        if (tmpPath !== undefined) {
          await rm(tmpPath, { force: true });
        }
        // Only release a lock that is still ours: a broken lock now belongs to another writer, and
        // removing it would hand a third writer a document nobody is guarding.
        if (await stillOwnsLock(lockPath, token)) {
          await rm(lockPath, { force: true });
        }
      }
      return;
    }
  }), signal, filePath);
}

/**
 * Write `contents` through a temp path unique to THIS call, then `rename`. Kept for callers that replace a
 * file wholesale without needing to read it first; the unique suffix is what the old
 * `${filePath}.${process.pid}.tmp` lacked, and its absence is what produced the `ENOENT` storm.
 */
export async function writeFileAtomically(filePath: string, contents: string): Promise<void> {
  const target = await resolveStoreTarget(filePath);
  await inHeldDirectory(target, undefined, async (held) => {
    const name = path.basename(target), tmpPath = uniqueTempPath(held.entry(name));
    try {
      await writeSyncedInHeldDirectory(held, tmpPath, contents);
      refuseLinkedTarget(held.entry(name)); const before = held.identityOfSync(name);
      await rename(tmpPath, held.entry(name)); confirmPublished(held, name, before, undefined);
      notifyDocumentPublished(target);
    } catch (error) {
      await rm(tmpPath, { force: true }); throw error;
    } finally { releaseStoreTemp(tmpPath); }
    await syncDirectory(held.entry("."));
  });
}

/** The lock key (the document's real path) of the lock the running async context holds, while `build` runs. */
const heldLockKey = new AsyncLocalStorage<string>();

/**
 * @internal The real path the lock held by the calling context was taken on, or `undefined` outside a locked `build`. A locked step
 * that names a file beside the document compares its own resolution of the path with this key and writes nothing on a mismatch.
 */
export function currentMemoryFileLockKey(): string | undefined {
  return heldLockKey.getStore();
}

// ---- R6-F-D: a document temp is held while its writer lives ----
import { holdStoreTemp, releaseStoreTemp } from "./store-file-write.js";

/** Mark a document temp name as held by this process's writer (see `holdStoreTemp`): a sweep under the lock leaves it while the writer runs. */
function heldTemp(temp: string): string {
  holdStoreTemp(temp);
  return temp;
}

// ---- r6 D1R-1: a publish runs inside one held directory, and a pinned root must be the directory pinned at construction ----
import { HeldStoreDirectory, StoreFileRefusedError, storeRootPin, writePinOf, type StoreDirectoryPin, type StoreEntryIdentity } from "./store-file-write.js";

/** Run `write` with the directory of `key` held (`HeldStoreDirectory`). With a `pin`, taken when the store was constructed, the directory must be the one it names, else it is refused. */
async function inHeldDirectory(key: string, pin: StoreDirectoryPin | undefined, write: (held: HeldStoreDirectory) => Promise<void>): Promise<void> {
  const directory = path.dirname(key);
  const held = HeldStoreDirectory.openSync(directory, pin ?? null);
  try { await write(held); } catch (error) { throw held.namedByPath(error); } finally { held.closeSync(); }
}

/**
 * Create the temp in the held directory, exclusive and no-follow, and verify its descriptor lies there before any byte is written; then write and flush it.
 * Returns the temp's identity for the check after the rename. By path (see `HeldStoreDirectory`) a swap between the open and the verification can leave
 * an empty temp in the other directory; no byte of the document reaches it.
 */
async function writeSyncedInHeldDirectory(held: HeldStoreDirectory, tmpPath: string, contents: string): Promise<StoreEntryIdentity> {
  const handle = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const identity = held.verifyOpenedSync(handle.fd, path.basename(tmpPath));
    // A null-prototype options object: Node reads `signal` from it, and an inherited one must not abort the write.
    await handle.writeFile(contents, Object.freeze(Object.assign(Object.create(null) as { encoding?: "utf8" }, { encoding: "utf8" as const })));
    await handle.sync();
    return identity;
  } finally {
    await handle.close();
  }
}

/**
 * After the rename: throw `StoreFileRefusedError` unless the file landed in the held directory (`before`: what the name held). With `written` (a pinned
 * root) the name must also hold exactly that file, and the root's path must still name the directory, so a success is a document a reader finds.
 */
function confirmPublished(held: HeldStoreDirectory, name: string, before: StoreEntryIdentity | undefined, written: StoreEntryIdentity | undefined): void {
  held.refuseUnlandedSync(name, before);
  if (written === undefined) return;
  held.refuseMovedSync("confirm");
  if (!held.holdsSync(name, written)) throw new StoreFileRefusedError("outside_store_root", "replace");
}

registerInProcessFileTurn(async (filePath, fn) => {
  const key = await resolveStorePath(filePath);
  return withInProcessTurn(key, fn, undefined, filePath);
});
