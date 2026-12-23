/**
 * The directory of a memory file that no record store registers as its root: consolidation receipts and rollback results, temporal decisions, a FAISS
 * sidecar, a media vault, an embedded graph database. Each object that keeps such a file holds one of these from its construction on. The directory is
 * resolved once and its identity is pinned (`StoreDirectoryPin`), so every later read, write and removal reaches that directory or is refused
 * (`StoreFileRefusedError`): a directory that another one replaced is not read as this object's own, and nothing is written into it.
 *
 * Each object has its own pin, so one opened after a replacement uses the directory that is there then. The pins hold at most `HELD_PIN_DESCRIPTORS`
 * directories open together; a pin past that is told apart as `StoreDirectoryPin.release` says.
 */
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { realDirectorySync } from "./memory-file-durability.js";
import {
  HeldStoreDirectory,
  pinnedWriteOptions,
  StoreDirectoryPin,
  StoreFileRefusedError,
} from "./store-file-write.js";

/** The pins that may hold a directory descriptor, least recently used first. */
const HELD_PINS = new Set<StoreDirectoryPin>();
const HELD_PIN_DESCRIPTORS = 64;

/** Mark `pin` as the most recently used one and release the descriptor of the oldest past the bound. Returns `pin`. */
function usePin(pin: StoreDirectoryPin): StoreDirectoryPin {
  HELD_PINS.delete(pin);
  HELD_PINS.add(pin);
  if (HELD_PINS.size > HELD_PIN_DESCRIPTORS) {
    const oldest = HELD_PINS.values().next().value as StoreDirectoryPin;
    HELD_PINS.delete(oldest);
    oldest.release();
  }
  return pin;
}

/** A directory resolved and pinned at construction. A directory that does not exist yet is pinned at its first use. Construction never throws for a file system reason. */
export class PinnedStoreDirectory {
  /** The real path of the directory: the one place where a link to it is followed. */
  readonly directory: string;
  private readonly pin: StoreDirectoryPin | undefined;

  constructor(directory: string) {
    let real = path.resolve(directory);
    let pin: StoreDirectoryPin | undefined;
    try {
      real = realDirectorySync(real);
      pin = new StoreDirectoryPin(real);
    } catch {
      /* a directory that cannot be read here fails at the first use */
    }
    this.directory = real;
    this.pin = pin;
    if (pin !== undefined) usePin(pin).holdSync();
  }

  /** Hold the directory for one operation; throws `StoreFileRefusedError` when the path names another one now. The caller closes it. */
  hold(operation: "read" | "write"): HeldStoreDirectory {
    try {
      return HeldStoreDirectory.openSync(
        this.directory,
        this.pin === undefined ? null : usePin(this.pin),
      );
    } catch (error) {
      if (operation === "read" && error instanceof StoreFileRefusedError)
        throw new StoreFileRefusedError(error.reason, "read");
      throw error;
    }
  }

  /** Throw `StoreFileRefusedError` when the path names another directory now, or none: for a library that opens its files by path. */
  refuseMovedSync(): void {
    if (this.pin !== undefined && !usePin(this.pin).isCurrentSync())
      throw new StoreFileRefusedError("outside_store_root");
  }

  /** The options with which `writeFileExclusively` keeps to this directory. */
  writeOptions(): { readonly pinnedRoot?: boolean } {
    const pin = this.pin;
    return pin === undefined ? {} : pinnedWriteOptions(() => usePin(pin));
  }
}

/** One file in a {@link PinnedStoreDirectory}. */
export class PinnedStoreFile {
  /** The file's path in the resolved directory. A link at the name itself is not resolved. */
  readonly path: string;
  readonly name: string;
  readonly directory: PinnedStoreDirectory;

  constructor(filePath: string) {
    const absolute = path.resolve(filePath);
    this.name = path.basename(absolute);
    this.directory = new PinnedStoreDirectory(path.dirname(absolute));
    this.path = path.join(this.directory.directory, this.name);
  }

  /** The file's text. A missing file, or a missing directory, keeps its `ENOENT` error. */
  async readText(): Promise<string> {
    const held = this.directory.hold("read");
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(held.entry(this.name), "r");
    } catch (error) {
      held.closeSync();
      throw held.namedByPath(error);
    }
    try {
      try {
        held.refuseMovedReadSync();
      } finally {
        held.closeSync();
      }
      // A null-prototype options object: Node reads `signal` from it, and an inherited one must not abort the read.
      const options = Object.assign(Object.create(null) as { encoding: "utf8" }, {
        encoding: "utf8" as const,
      });
      return await readFile(handle, Object.freeze(options));
    } finally {
      await handle.close();
    }
  }
}
