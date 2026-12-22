/**
 * Opens a memory file a command names. A clear-text file of an earlier release that may not be encrypted now (project-data-gate.ts) is read as it is
 * and never written, so a run in a fresh clone or in CI still has its memory and the file that came with the repository stays the same.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import {
  MemoryFileHeldError,
  MemoryFileReadOnlyError,
  memoryFileRefusal,
  type MemoryFileHeldUntil,
} from "./memory-file-problem.js";
import {
  memoryEncryptionHold,
  memoryEncryptionHoldNotice,
  type ProjectDataHold,
} from "./project-data-gate.js";
import { needsPlaintextMemoryMigration } from "./user-data-migration.js";

type FileMemoryStoreOptions = NonNullable<ConstructorParameters<typeof FileMemoryStore>[1]>;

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

  /** Why this file is not written (memory-file-problem.ts). */
  fileRefusal(use: "read" | "write"): Error | undefined {
    return use === "write" ? new MemoryFileReadOnlyError() : undefined;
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

/**
 * The memory file of a chat that started in a folder that was not trusted. While the file is still in clear text no read or write reaches it, and each
 * fails with the reason. Once the folder is trusted and the file is encrypted, this is the store of that file.
 */
export class HeldMemoryFile extends FileMemoryStore {
  private readonly held: {
    readonly filePath: string;
    readonly env: NodeJS.ProcessEnv;
    until?: MemoryFileHeldUntil | "open";
  };
  constructor(filePath: string, env: NodeJS.ProcessEnv, options: FileMemoryStoreOptions = {}) {
    super(filePath, options);
    this.held = { filePath, env };
  }
  /** Why this file is not used now, or undefined once it is open. */
  fileRefusal(): Error | undefined {
    const { held } = this;
    if (held.until === undefined || held.until === "trusted" || held.until === "chat-restart")
      held.until = heldUntil(held.filePath, held.env);
    return held.until === "open" ? undefined : new MemoryFileHeldError(held.until);
  }
}
/** A tracked file keeps its answer for the rest of the chat, so git is asked once. */
function heldUntil(filePath: string, env: NodeJS.ProcessEnv): MemoryFileHeldUntil | "open" {
  if (!needsPlaintextMemoryMigration(filePath, env)) return "open";
  const hold = memoryEncryptionHold(path.resolve(filePath), env);
  if (hold === "folder-not-trusted") return "trusted";
  if (hold === undefined) return "chat-restart"; // trusted elsewhere, and nothing has encrypted the file yet
  return hold === "tracked-by-git" ? "next-start-tracked" : "next-start-git-cannot-tell";
}
// The store reads its file in `load` and writes it in `flush`, both private to it. A dream rollback writes past them: `/dream` asks `fileRefusal` first.
for (const name of ["load", "flush"]) {
  const { value } = Object.getOwnPropertyDescriptor(FileMemoryStore.prototype, name)!;
  Object.defineProperty(HeldMemoryFile.prototype, name, {
    configurable: true,
    value: async function (this: HeldMemoryFile, ...args: unknown[]): Promise<unknown> {
      const refusal = this.fileRefusal();
      if (refusal !== undefined) throw refusal;
      return (value as (...args: unknown[]) => Promise<unknown>).apply(this, args);
    },
  });
}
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
export function requireWritableMemory(store: object): void {
  const refusal = memoryFileRefusal(store, "write");
  if (refusal !== undefined) throw refusal;
}
