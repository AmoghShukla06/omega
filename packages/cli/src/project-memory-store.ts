/**
 * Opens a memory file a command names. A clear-text file of an earlier release that may not be encrypted now (project-data-gate.ts) is read as it is
 * and never written, so a run in a fresh clone or in CI still has its memory and the file that came with the repository stays the same.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import {
  memoryEncryptionHold,
  memoryEncryptionHoldNotice,
  type ProjectDataHold,
} from "./project-data-gate.js";
import { needsPlaintextMemoryMigration } from "./user-data-migration.js";

type FileMemoryStoreOptions = NonNullable<ConstructorParameters<typeof FileMemoryStore>[1]>;

/** A write to a memory file that is only read. */
export class MemoryFileReadOnlyError extends Error {
  constructor() {
    super(
      "This memory file is read-only here: it is not encrypted, and Omega does not change it. Nothing was saved or erased.",
    );
    this.name = "MemoryFileReadOnlyError";
  }
}

/** Every public method of the store that changes its file. */
const WRITES = [
  "put",
  "update",
  "applyTemporalEnvelope",
  "applyConsolidationWrite",
  "delete",
  "redactMemoryOperations",
  "recordErasedIds",
  "forgetErasedIds",
  "createBlock",
  "updateBlock",
  "eraseBlock",
  "attachBlock",
  "detachBlock",
  "createLink",
  "deleteLink",
  "importPortableState",
  "restoreSnapshot",
] as const satisfies readonly (keyof FileMemoryStore)[];

/** A clear-text memory file that is read and never written. */
export class ReadOnlyMemoryFile extends FileMemoryStore {
  constructor(filePath: string, options: FileMemoryStoreOptions = {}) {
    super(filePath, { ...options, encryption: false, readLog: false });
  }

  /** A snapshot, which an export is made from, without the line the store logs about it. */
  override async snapshot(
    options?: Parameters<FileMemoryStore["snapshot"]>[0],
  ): ReturnType<FileMemoryStore["snapshot"]> {
    const unlogged = Object.create(this, { flush: { value: async () => undefined } }) as this;
    return super.snapshot.call(unlogged, options);
  }
}
// `flush` is the store's own single way to its file: a write added later stops there.
for (const name of [...WRITES, "flush"])
  Object.defineProperty(ReadOnlyMemoryFile.prototype, name, {
    configurable: true,
    value: async (): Promise<never> => {
      throw new MemoryFileReadOnlyError();
    },
  });

/** Why the memory file at `filePath` is only read, or undefined when it is opened as any other. */
export function memoryFileHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectDataHold | undefined {
  return needsPlaintextMemoryMigration(filePath, env)
    ? memoryEncryptionHold(path.resolve(filePath), env)
    : undefined;
}

/** The store of a memory file; a file that is only read is opened so without a word (`omega memory` has said it by then). */
export function openMemoryFile(
  filePath: string,
  options?: FileMemoryStoreOptions,
): FileMemoryStore {
  return memoryFileHold(filePath) === undefined
    ? new FileMemoryStore(filePath, options)
    : new ReadOnlyMemoryFile(filePath, options);
}

/** {@link openMemoryFile} for a command that takes `--memory-store`: one line on stderr when the file is only read. */
export function openNamedMemoryFile(
  filePath: string,
  options?: FileMemoryStoreOptions,
): FileMemoryStore {
  const hold = memoryFileHold(filePath);
  if (hold !== undefined)
    process.stderr.write(`${memoryEncryptionHoldNotice(filePath, hold, "read-only")}\n`);
  return openMemoryFile(filePath, options);
}

/** What `omega serve` is started with when its memory file is only read: the open store, and no background dreaming, which rewrites the file. */
export function heldServeMemory(
  projectPath: string,
  memoryStorePath: string | undefined,
): {
  readonly projectMemory?: FileMemoryStore;
  readonly memoryDreaming?: { readonly enabled: false };
} {
  if (memoryStorePath !== undefined)
    return memoryFileHold(memoryStorePath) === undefined
      ? {}
      : {
          projectMemory: openNamedMemoryFile(memoryStorePath, { graph: true }),
          memoryDreaming: { enabled: false },
        };
  // Without `--memory-store` only a saved dream schedule opens the project's own memory file.
  const own = path.join(projectPath, ".omega", "memory.json");
  const hold = existsSync(`${own}.dream-schedule.json`) ? memoryFileHold(own) : undefined;
  if (hold === undefined) return {};
  process.stderr.write(`${memoryEncryptionHoldNotice(own, hold, "not-used")}\n`);
  return { memoryDreaming: { enabled: false } };
}

/** Before work that starts outside the store (a receipt, an image, a whole-file restore): refuses when the file is only read. */
export function requireWritableMemory(store: FileMemoryStore): void {
  if (store instanceof ReadOnlyMemoryFile) throw new MemoryFileReadOnlyError();
}
