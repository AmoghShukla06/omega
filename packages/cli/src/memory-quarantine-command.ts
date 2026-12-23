/**
 * `omega memory quarantine clear --store <path> [--dry-run]`: the deployment operator removes the damaged tombstone files (`<sidecar>.damaged-<16 hex>`)
 * that a store moved aside. The store does not remove them itself, and no tenant view, org admin or model tool reaches this command. It prints counts only:
 * no path, no file name, no text. A dry run counts and changes nothing; a clear publishes one value-free audit entry before it removes anything.
 */
import { readFile } from "node:fs/promises";
import { FileMemoryStore, clearDamagedSidecars, isSealedMemoryFile } from "@omega/core";
import { requestsHelp } from "./cli-command-help.js";
import { MEMORY_QUARANTINE_CLEAR_USAGE } from "./memory-quarantine-usage.js";
import type { MemoryCommandIo } from "./memory-command.js"; import { memoryFileHold, openMemoryFile, requireWritableMemory } from "./project-memory-store.js";

/** Run `omega memory quarantine <subcommand>`; only `clear` exists. */
export async function memoryQuarantineCommand(args: string[], io: MemoryCommandIo): Promise<number> {
  if (requestsHelp(args)) {
    io.stdout.write(`Usage:\n  ${MEMORY_QUARANTINE_CLEAR_USAGE}\n\nRemoves the damaged tombstone files a store moved aside. --dry-run prints the count and removes nothing. Output is counts only.\n`);
    return 0;
  }
  const [subcommand, ...rest] = args;
  if (subcommand !== "clear") throw new Error(`omega memory quarantine takes the subcommand clear. Usage: ${MEMORY_QUARANTINE_CLEAR_USAGE}`);
  let store: string | undefined, dryRun = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--store") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`--store needs a path. Usage: ${MEMORY_QUARANTINE_CLEAR_USAGE}`);
      store = value;
      index += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new Error(`omega memory quarantine clear takes --store and --dry-run, not ${arg}. Usage: ${MEMORY_QUARANTINE_CLEAR_USAGE}`);
    }
  }
  if (store === undefined) throw new Error(`omega memory quarantine clear names its store with --store. Usage: ${MEMORY_QUARANTINE_CLEAR_USAGE}`); // no default store: the operator names the store a clear removes from
  // Damaged entries come from stores that write clear text, so a document that is not a sealed envelope opens with `encryption: false`; a sealed or absent document opens with the default posture.
  const text = await readFile(store, "utf8").catch(() => undefined);
  const clearText = text !== undefined && text.trim().length > 0 && !isSealedMemoryFile(text);
  const file = memoryFileHold(store) !== undefined ? openMemoryFile(store) : clearText ? new FileMemoryStore(store, { encryption: false }) : new FileMemoryStore(store); if (!dryRun) requireWritableMemory(file); // a file Omega leaves as it is keeps its side files too
  const result = await clearDamagedSidecars(file, { actorKind: "operator", dryRun });
  io.stdout.write(dryRun ? `quarantine: ${result.count} damaged entries\n` : `quarantine: cleared ${result.cleared} damaged entries\n`);
  return 0;
}
