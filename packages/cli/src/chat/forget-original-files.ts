/**
 * The original files of the memories a chat forgets, for `/forget` and the model's `forget` tool.
 *
 * Both follow the rules and give the receipt of `omega memory delete <id> --erase` (memory-erase-command.ts): the file goes with
 * the last memory that uses it, and while one is kept its memories read `verified: false`. Only the wiring is here, so a chat
 * loads the erase code when something is forgotten and not before.
 */
import type { JsonObject, MemoryRecord, MemoryStore } from "@omega/core";

/** Where the chat runs: the memory stores and the folder of original files are found from it. */
export interface ChatFilesPlace {
  readonly workspaceRoot: string;
  /** The chat's arguments, for `--memory-store`. */
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface ForgottenFiles {
  /** Per memory with an original file, the `mediaFiles` of its receipt: folders, counts and reasons, no file name. */
  readonly receipts: ReadonlyMap<string, JsonObject[]>;
  /** The memories whose file is kept: their receipts must not read verified. */
  readonly kept: ReadonlySet<string>;
  /** For the screen; a kept file is named with its path. Empty when no original file belongs to the memories. */
  readonly lines: readonly string[];
}

/** What a memory made from a saved file holds: `mmv1:<tenant hash>:<sha256>`. */
const FILE_REFERENCE = /mmv1:[a-f0-9]+:[a-f0-9]{64}/u;

/**
 * Erases the original files of `forgotten`, memories already deleted from `memory`; with `dryRun`, says what a forget would do.
 * It never throws: the memories are gone by then, so a failure is reported as a kept file.
 */
export async function eraseForgottenFiles(
  forgotten: readonly MemoryRecord[],
  memory: MemoryStore,
  place: ChatFilesPlace | undefined,
  dryRun = false,
): Promise<ForgottenFiles> {
  if (forgotten.length === 0) return { receipts: new Map(), kept: new Set(), lines: [] };
  if (place === undefined) return keptUnread(forgotten, "this chat does not erase original files");
  try {
    const { eraseOriginalFilesOfForgotten } = await import("../memory-erase-command.js");
    return await eraseOriginalFilesOfForgotten(forgotten, memory, place, dryRun);
  } catch {
    return keptUnread(forgotten, "it could not be checked");
  }
}

/** The answer when the folder was not read: every memory that names an original file has one that is kept. */
function keptUnread(forgotten: readonly MemoryRecord[], reason: string): ForgottenFiles {
  const ids = forgotten
    .filter((record) => FILE_REFERENCE.test(JSON.stringify(record)))
    .map(({ id }) => id);
  return {
    receipts: new Map(ids.map((id) => [id, [{ recordIds: [id], erased: false, reason }]])),
    kept: new Set(ids),
    lines: ids.map((id) => `  the original file of memory ${id} NOT erased: ${reason}`),
  };
}
