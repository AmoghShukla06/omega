/**
 * Promoted context repair policies, and context records, on `omega run`, `omega chat` and `omega worker`.
 *
 * `omega context repair-policy-promote` records policies in `.omega/context-repair-policy-records.json`
 * (or the file `--policy-store` names). These commands hand that file to the runtime as its
 * `contextRepairPolicies` when it exists as the command starts, or the file `--context-repair-policy-record-store
 * <file>` names (a JSON file, or SQLite for a path ending in .sqlite, .sqlite3 or .db), and read the context
 * records the policies prefer from `--context-store` (default `.omega/contexts.json`), where each run then also
 * records its own context; `--context-store` alone records each run's context there. `--no-context-repair-policy`
 * consults none. A policy shapes only runs of its org and user (`omega run` and `omega chat` run with neither; a
 * worker's run keeps the org and user it was queued with); a quarantined one shapes nothing, and `omega run` prints its notice when the context record it prefers has no org, as `omega run` has none.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  FileContextRepairPolicyStore,
  FileContextVersionRegistry,
  InMemoryMemoryStore,
  SqliteContextRepairPolicyStore,
  type ContextRepairPolicyStore,
  type MemoryStore,
  type TraceEvent
} from "@omega/core";
import { openNamedMemoryFile } from "./project-memory-store.js";

/** Where `omega context repair-policy-*` commands keep policy records unless given `--policy-store`. */
export const DEFAULT_CONTEXT_REPAIR_POLICY_RECORD_STORE = ".omega/context-repair-policy-records.json";
/** Where `omega context capture` keeps context records unless given `--store`. */
export const DEFAULT_CONTEXT_STORE = ".omega/contexts.json";

/** The policy store a run consults, the context records it reads, and the paths its notices name. */
export interface RunContextRepairPolicySelection {
  readonly store: ContextRepairPolicyStore;
  readonly contextVersions: FileContextVersionRegistry;
  /** The policy store path as given (or the default). */
  readonly path: string;
  /** The context store path as given (or the default). */
  readonly contextStorePath: string;
}

/** Thrown when `--context-repair-policy-record-store` names a file that does not exist. */
export class RunContextRepairPolicyStoreMissingError extends Error {
  constructor(readonly storePath: string) {
    super(`Context repair policy record store not found: ${storePath}`);
    this.name = "RunContextRepairPolicyStoreMissingError";
  }
}

/**
 * The policy store for one run: none with `--no-context-repair-policy`; the explicit
 * `--context-repair-policy-record-store` path when given (it must exist); otherwise the default
 * store under `cwd`, only when that file exists. The context records come from `--context-store`, or
 * the default context store.
 */
export function resolveRunContextRepairPolicies(args: readonly string[], cwd: string = process.cwd()): RunContextRepairPolicySelection | undefined {
  if (args.includes("--no-context-repair-policy")) return undefined;
  const explicit = valueAfter(args, "--context-repair-policy-record-store");
  if (explicit !== undefined && !existsSync(path.resolve(cwd, explicit))) {
    throw new RunContextRepairPolicyStoreMissingError(explicit);
  }
  const storePath = explicit ?? DEFAULT_CONTEXT_REPAIR_POLICY_RECORD_STORE;
  if (explicit === undefined && !existsSync(path.resolve(cwd, storePath))) return undefined;
  const contextStorePath = valueAfter(args, "--context-store") ?? DEFAULT_CONTEXT_STORE;
  return {
    store: contextRepairPolicyStoreAt(path.resolve(cwd, storePath)),
    contextVersions: new FileContextVersionRegistry(path.resolve(cwd, contextStorePath)),
    path: storePath,
    contextStorePath
  };
}

/** A policy store at `storePath`: SQLite for .sqlite, .sqlite3 and .db paths (opened on first use), JSON otherwise. */
export function contextRepairPolicyStoreAt(storePath: string): ContextRepairPolicyStore {
  if (!/\.(?:sqlite|sqlite3|db)$/iu.test(storePath)) return new FileContextRepairPolicyStore(storePath);
  let opened: Promise<SqliteContextRepairPolicyStore> | undefined;
  let identity: SqliteContextRepairPolicyStore | undefined;
  const store = (): Promise<SqliteContextRepairPolicyStore> => (opened ??= SqliteContextRepairPolicyStore.open(storePath).then((value) => (identity = value)));
  return {
    // Internal cross-package protocol: keep the lazy facade's retention identity visible.
    get [Symbol.for("omega.contextRepairPolicyStoreIdentity")]() { return identity; },
    save: async (input) => (await store()).save(input),
    get: async (id) => (await store()).get(id),
    latest: async (filter) => (await store()).latest(filter),
    list: async (filter) => (await store()).list(filter),
    review: async (id, input) => (await store()).review(id, input),
    promote: async (id, input) => (await store()).promote(id, input),
    retire: async (id, input) => (await store()).retire(id, input)
  };
}

/**
 * One stderr line per quarantined policy the run's `memory.recalled` events name, with the command
 * that re-promotes it (the stores named when they are not the defaults).
 */
export function contextRepairPolicyNoticeLines(events: readonly TraceEvent[], selection: RunContextRepairPolicySelection): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const event of events) {
    if (event.kind !== "memory.recalled") continue;
    const notices = event.data["repairPolicyNotices"];
    if (!Array.isArray(notices)) continue;
    for (const notice of notices) {
      if (typeof notice !== "object" || notice === null || Array.isArray(notice)) continue;
      const id = String(notice["policyRecordId"]);
      if (seen.has(id)) continue;
      seen.add(id);
      const command = withStoreFlags(String(notice["repromoteCommand"]), selection);
      lines.push(`${String(notice["message"]).replace(String(notice["repromoteCommand"]), command)} (${selection.path})`);
    }
  }
  return lines;
}

function withStoreFlags(command: string, selection: RunContextRepairPolicySelection): string {
  return [
    command,
    ...(selection.contextStorePath !== DEFAULT_CONTEXT_STORE ? [`--store ${selection.contextStorePath}`] : []),
    ...(selection.path !== DEFAULT_CONTEXT_REPAIR_POLICY_RECORD_STORE ? [`--policy-store ${selection.path}`] : [])
  ].join(" ");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * `resolveRunContextRepairPolicies` for a command: the selection, `undefined` for none, or `null`
 * after writing why to stderr and setting exit code 1 (an explicit store that does not exist).
 */
export function selectRunContextRepairPolicies(args: readonly string[], cwd: string = process.cwd()): RunContextRepairPolicySelection | undefined | null {
  try {
    return resolveRunContextRepairPolicies(args, cwd);
  } catch (error) {
    if (!(error instanceof RunContextRepairPolicyStoreMissingError)) throw error;
    process.stderr.write(`${maskCaughtErrorText(error, error.message)}\n`);
    process.exitCode = 1;
    return null;
  }
}

/**
 * The runtime options a selection adds: the policy store and the context records it reads (and the run writes).
 * With `args` and no selection, `--context-store` alone still records each run's context in that file, as
 * `omega run --context-store` does; without the flag the runtime keeps its own in-memory registry.
 */
export function runContextRepairPolicyOptions(
  selection: RunContextRepairPolicySelection | undefined | null,
  args: readonly string[] = [],
  cwd: string = process.cwd()
): { readonly contextRepairPolicies?: ContextRepairPolicyStore; readonly contextVersions?: FileContextVersionRegistry } {
  if (selection !== undefined && selection !== null) return { contextRepairPolicies: selection.store, contextVersions: selection.contextVersions };
  const contextStore = valueAfter(args, "--context-store");
  return contextStore === undefined ? {} : { contextVersions: new FileContextVersionRegistry(path.resolve(cwd, contextStore)) };
}

/** Writes `contextRepairPolicyNoticeLines` to stderr. */
export function discloseContextRepairPolicyNotices(events: readonly TraceEvent[], selection: RunContextRepairPolicySelection | undefined | null): void {
  if (selection === undefined || selection === null) return;
  for (const line of contextRepairPolicyNoticeLines(events, selection)) process.stderr.write(`${line}\n`);
}

/** The flags of a worker that drains a local run store (`--run-store`); `omega worker --server` reads none of them. */
const LOCAL_WORKER_RUN_FLAGS: readonly string[] = ["--memory-store", "--context-store", "--context-repair-policy-record-store"];

/**
 * `omega worker --server <url>` runs a server's runs with in-memory memory and context records and no context
 * repair policy, so a flag of a local worker is refused there, not ignored: `undefined` when none is given,
 * else 1 after writing which one to stderr.
 */
export function refuseLocalWorkerRunFlags(args: readonly string[]): number | undefined {
  const flag = LOCAL_WORKER_RUN_FLAGS.find((name) => args.includes(name) || args.some((arg) => arg.startsWith(`${name}=`)));
  if (flag === undefined) return undefined;
  process.stderr.write(`${maskEchoedSpan(flag)} applies to a worker that drains a local run store (--run-store), not to omega worker --server\n`);
  return 1;
}

/** The run's memory: the file `--memory-store` names, or a fresh in-memory store. */
export function runMemoryStoreFromArgs(args: readonly string[], cwd: string = process.cwd()): MemoryStore {
  const memoryStore = valueAfter(args, "--memory-store");
  return memoryStore === undefined ? new InMemoryMemoryStore() : openNamedMemoryFile(path.resolve(cwd, memoryStore));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";
