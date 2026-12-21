import { hostname } from "node:os";
import { ownField } from "./own-fields.js";
import type { JsonObject } from "./types.js";

const ACTIVE_RUNTIME_JOURNAL_RUNS = new WeakMap<object, Map<string, Set<symbol>>>();
export const RUNTIME_OWNER_HOST = hostname();

export function registerActiveJournalRun(store: object, key: string, token: symbol): () => void {
  let byKey = ACTIVE_RUNTIME_JOURNAL_RUNS.get(store);
  if (byKey === undefined) {
    byKey = new Map<string, Set<symbol>>();
    ACTIVE_RUNTIME_JOURNAL_RUNS.set(store, byKey);
  }
  let tokens = byKey.get(key);
  if (tokens === undefined) {
    tokens = new Set<symbol>();
    byKey.set(key, tokens);
  }
  tokens.add(token);
  return () => {
    tokens?.delete(token);
    if (tokens !== undefined && tokens.size === 0) {
      byKey?.delete(key);
    }
  };
}

export function isJournalStepOwnedByOtherActiveRun(
  store: object,
  runKey: string,
  selfToken: symbol,
  metadata: JsonObject | undefined,
): boolean {
  const activeTokens = ACTIVE_RUNTIME_JOURNAL_RUNS.get(store)?.get(runKey);
  if (activeTokens !== undefined) {
    for (const token of activeTokens) {
      if (token !== selfToken) return true;
    }
  }
  if (metadata === undefined) return false;
  const ownerPid = ownField(metadata, "ownerPid");
  const ownerHost = ownField(metadata, "ownerHost");
  if (typeof ownerPid !== "number" || !Number.isInteger(ownerPid) || ownerPid <= 0) return false;
  if (typeof ownerHost === "string" && ownerHost !== RUNTIME_OWNER_HOST) return false;
  if (ownerPid === process.pid) return false;
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (err) {
    const code =
      err !== null && typeof err === "object"
        ? ownField(err as { readonly code?: unknown }, "code")
        : undefined;
    return code === "EPERM";
  }
}
