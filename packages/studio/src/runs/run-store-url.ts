// A run store URL: `omega serve --run-store-url postgres://…` puts the run path on Postgres. One URL opens
// the Studio run store (run index, events, threads, idempotency and write keys, notices: postgres-run-store.ts) and
// core's run records (PostgresWorkflowRunStore) in the same schema, with each run's lineage and recorded graph. HYBRID: datasets,
// experiments and evaluators stay on the local SQLite file and its sidecar folders. Each run's policy is a row of the run store, written
// with the run's start; the file keeps a copy of it for what only this server reads (its own queue). Retention ages runs out in Postgres.
//
// The URL is used to connect only. No error, log line or status names any part of it: a malformed URL, another scheme
// and a failed connection each get a fixed sentence (the database's SQLSTATE at most).

import { PostgresWorkflowRunStore, type WorkflowRunStore } from "@omega/core";
import { barrierPool, openPostgresPool, postgresClientConfig, postgresSchemaName, StudioRunStoreUrlError } from "./postgres-connection.js";
import { postgresRevisionOwnershipGuard } from "./postgres-revision-guard.js";
import { createPostgresStudioRunStore, type PostgresStudioRunStore } from "./postgres-run-store.js";
import type { StudioRunEventsOptions } from "./run-index.js";
import { openPostgresStudioSharedMasks, type StudioSharedMasks } from "./postgres-secret-masks.js";

/** What a run store URL opens: the Studio run store and core's run records, closed together. */
export interface StudioRunStoreUrlStores {
  readonly store: PostgresStudioRunStore;
  readonly runs: WorkflowRunStore;
  /** The deployment's shared mask set (postgres-secret-masks.ts), when the store was opened with its key; every content write waits on it. */
  readonly masks?: StudioSharedMasks;
  close(): Promise<void>;
}

/** The deployment's mask key and name: a server opened with them shares its mask set with every server of that deployment. */
export interface StudioRunStoreUrlMasks {
  readonly key: Buffer;
  readonly deployment: string;
}

export { StudioRunStoreUrlError };

/**
 * Throws a value-free StudioRunStoreUrlError unless `url` is a postgres:// or postgresql:// URL that names host, port,
 * user, database and sslmode (postgresClientConfig), so a bad URL is refused at start, before anything connects.
 */
export function checkStudioRunStoreUrl(url: unknown): string {
  let protocol: string | undefined;
  try { protocol = typeof url === "string" && url !== "" ? new URL(url).protocol : undefined; } catch { protocol = undefined; }
  if (protocol !== "postgres:" && protocol !== "postgresql:") {
    throw new StudioRunStoreUrlError("The run store URL must be a postgres:// or postgresql:// URL.");
  }
  postgresClientConfig(url as string);
  return url as string;
}

/**
 * Opens the run store at `url` (schema `omega_studio` unless given), applying any migration it lacks, and core's run
 * records beside it. With `runEvents` (the server sends run events) the store queues the run-end and wait notices in the
 * transaction that ends an attempt, as the SQLite store does. Every failure is value-free: a StudioRunStoreUrlError, or the store's SQLSTATE-only error.
 */
export async function openStudioRunStoreUrl(url: string, options: { readonly schema?: string; readonly environment?: string; readonly runEvents?: StudioRunEventsOptions; readonly masks?: StudioRunStoreUrlMasks } = {}): Promise<StudioRunStoreUrlStores> {
  checkStudioRunStoreUrl(url);
  const schema = postgresSchemaName(options.schema ?? "omega_studio");
  const store = await createPostgresStudioRunStore(url, { schema, ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.runEvents === undefined ? {} : { runEvents: options.runEvents }) });
  let pool: Awaited<ReturnType<typeof openPostgresPool>> | undefined;
  let masks: StudioSharedMasks | undefined;
  try {
    if (options.masks !== undefined) {
      masks = await openPostgresStudioSharedMasks(url, schema, options.masks.key, options.masks.deployment);
      const shared = masks;
      store.contentBarrier.current = () => shared.barrier();
    }
    // Core's run records are run content too: their writes wait on the same barrier.
    pool = barrierPool(await openPostgresPool(url, schema, 4), store.contentBarrier);
    const opened = pool;
    const runs = new PostgresWorkflowRunStore({
      client: { query: (text, values) => opened.query(text, values) as never },
      connect: async () => {
        const client = await opened.connect();
        return { query: (text: string, values?: unknown[]) => client.query(text, values) as never, release: () => client.release() };
      },
      schema,
      workflowRunOwnershipGuard: postgresRevisionOwnershipGuard(schema)
    });
    // Create core's table now, so a bad database fails at start and not at the first run.
    await runs.get("omega-run-store-url-probe");
    let closed = false;
    return {
      store, runs, ...(masks === undefined ? {} : { masks }),
      async close() {
        if (closed) return;
        closed = true;
        await Promise.allSettled([store.close(), opened.end(), masks?.close()]);
      }
    };
  } catch (error) {
    await Promise.allSettled([store.close(), pool?.end(), masks?.close()]);
    throw error instanceof Error && (error.name === "PostgresWorkflowRunStoreError" || error.name === "PostgresStudioRunStoreError")
      ? error : new StudioRunStoreUrlError("The run store could not be opened.");
  }
}
