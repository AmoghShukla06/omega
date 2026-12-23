/**
 * Memory admission policy for chat-controlled writes.
 *
 * Chat memory is recalled into later model turns, so instruction-shaped tool output must be refused
 * instead of merely annotated for review. The generic memory store keeps its less restrictive default;
 * this policy is specific to the chat admission boundary.
 */
import { FileMemoryStore, type MemoryStore } from "@omega/core";
import { createMemoryWriteGate, screenMemoryRecordFactWrite } from "@omega/memory";
import { HeldMemoryFile, memoryFileHold, ReadOnlyMemoryFile } from "../project-memory-store.js";
import { noteChatMemoryOpened } from "../user-data-migration.js";

export const CHAT_MEMORY_STORE_OPTIONS = {
  graph: true,
  // The turns and task episodes a chat writes by itself, about 200 turns: the file is sealed and rewritten as a whole on every
  // write. Facts, standing directives and everything else someone asked to keep do not count and are never removed.
  automaticRecordLimit: 600,
  writeGate: { blockOn: { poison: true } },
} as const;

/** Default durable store used by both line-mode chat and the TUI. `readBeforeTrust`: a clear-text file is read in a folder that is not trusted too. */
export function createChatMemoryStore(filePath: string, env: NodeJS.ProcessEnv = process.env, readBeforeTrust = false): FileMemoryStore {
  // A clear-text file git tracks is read, not written, in a trusted folder; before that a chat reads nothing from it.
  const hold = memoryFileHold(filePath, env);
  noteChatMemoryOpened(filePath, hold);
  if (hold === undefined) return new FileMemoryStore(filePath, CHAT_MEMORY_STORE_OPTIONS);
  return hold === "folder-not-trusted" && !readBeforeTrust
    ? new HeldMemoryFile(filePath, env, CHAT_MEMORY_STORE_OPTIONS)
    : new ReadOnlyMemoryFile(filePath, CHAT_MEMORY_STORE_OPTIONS);
}

/**
 * Apply chat's stricter poison policy even to an injected store. Hosts commonly inject an
 * InMemoryMemoryStore in tests or embedding applications; configuring only the default FileMemoryStore
 * would leave those chat-controlled writes admitted. This gate is poison-only: the wrapped store still
 * owns secret and PII handling, including an explicit `writeGate: false` opt-out.
 */
export function withChatMemoryWritePolicy<S extends MemoryStore>(inner: S): S {
  const gate = createMemoryWriteGate({
    blockOn: { secrets: false, poison: true, contradictions: false, detectorErrors: true },
    redactSecrets: false,
    redactPii: false,
  });
  return new Proxy(inner, {
    get(target, property, receiver) {
      // Chat currently writes durable records through `put`; putExact/update/restore are not
      // exposed by chat. If a future chat path adds one of those mutations, screen it here too.
      if (property === "put") {
        return async (
          record: Parameters<MemoryStore["put"]>[0],
          opts?: Parameters<MemoryStore["put"]>[1],
        ): Promise<Awaited<ReturnType<MemoryStore["put"]>>> =>
          target.put(screenMemoryRecordFactWrite(gate, record), opts);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as S;
}
