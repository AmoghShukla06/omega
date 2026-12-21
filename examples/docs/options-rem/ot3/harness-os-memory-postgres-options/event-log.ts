// HarnessOsMemoryPostgresOptions: `memory.postgresEventLog` keeps a harness's memory event log in a
// Postgres table instead of `memory/events.jsonl` under `rootDir`. `client` is your own driver;
// without one, `connectionString` and `psqlCommand` drive `psql`.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createMemoryScopeRef, defineHarness } from "@omega/core";
import type { MemoryPostgresQueryClient } from "@omega/core/harness-os-memory-event-log";

const scope = createMemoryScopeRef({
  id: "workspace:acme",
  scope: "workspace",
  workspaceId: "acme"
});

export async function main(root: string, client: MemoryPostgresQueryClient, psqlCommand: string) {
  const sandboxOptions = { baseDir: join(root, "sandboxes") };
  const rootDir = join(root, "state"); // (1)
  const postgresEventLog = { client, schema: "desk", table: "memory_events" }; // (2)

  const config = { name: "desk", rootDir, sandbox: "local" as const, sandboxOptions, memory: { postgresEventLog } };
  const first = await defineHarness(config).start();
  first.os.memory.append({
    kind: "observe",
    scope,
    producer: { id: "ops", source: "runtime" },
    content: { text: "Backups run at 02:00." }
  });
  await first.stop();
  const second = await defineHarness(config).start();
  const replayed = second.os.memory.list().map((event) => event.content?.text); // (3)
  await second.stop();

  const viaPsql = await defineHarness({
    name: "desk",
    rootDir: join(root, "psql-state"),
    sandboxOptions,
    memory: {
      postgresEventLog: {
        connectionString: "postgres://omega:s3cret@db.internal:5432/omega", // (4)
        psqlCommand // (5)
      }
    },
    sandbox: "local"
  }).start();
  await viaPsql.stop();

  const refusal = (memory: object, withRoot: boolean) =>
    defineHarness({ name: "desk", sandboxOptions, ...(withRoot ? { rootDir } : {}), memory, sandbox: "local" })
      .start()
      .then(() => "started", (error: Error) => error.message);
  return {
    replayed,
    jsonlWritten: existsSync(join(rootDir, "memory", "events.jsonl")),
    noRootDir: await refusal({ postgresEventLog }, false), // (6)
    alsoSqlite: await refusal({ postgresEventLog, sqliteEventLogPath: join(root, "m.db") }, true)
  };
}
