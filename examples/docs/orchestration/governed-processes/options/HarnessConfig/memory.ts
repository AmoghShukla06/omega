// HarnessConfig.memory: options for the harness's memory event log. By default the log is a file,
// and a corrupt line is quarantined while the rest loads; strictLoad: true makes the boot fail
// instead. sqliteEventLogPath keeps the log in a SQLite database.
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createMemoryScopeRef, defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

const scope = createMemoryScopeRef({
  id: "workspace:acme",
  scope: "workspace",
  workspaceId: "acme"
});
const note = { kind: "observe", scope, producer: { id: "ops", source: "runtime" } } as const;

export async function main() {
  const root = tempRoot();
  const rootDir = join(root, "state");
  const sandboxOptions = { baseDir: join(root, "sandboxes") };

  const first = await defineHarness({ name: "desk", rootDir, sandboxOptions, sandbox: "local" }).start();
  first.os.memory.append({ ...note, content: { text: "Backups run at 02:00." } });
  await first.stop();
  appendFileSync(join(rootDir, "memory", "events.jsonl"), "{not json\n"); // a corrupt line

  const tolerant = await defineHarness({ name: "desk", rootDir, sandboxOptions, sandbox: "local" }).start(); // (1)
  const loaded = tolerant.os.memory.list().length;
  const quarantined = tolerant.os.memory.loadReport()?.quarantined.length;
  await tolerant.stop();

  let strictError = "";
  try {
    const memory = { strictLoad: true }; // (2)
    await defineHarness({ name: "desk", rootDir, sandboxOptions, memory, sandbox: "local" }).start();
  } catch (error) {
    strictError = (error as { code?: string }).code ?? String(error);
  }

  const sqliteDir = join(root, "sqlite-state");
  const sqlite = await defineHarness({
    name: "desk",
    rootDir: sqliteDir,
    sandboxOptions,
    memory: { sqliteEventLogPath: join(sqliteDir, "memory.db"), sqliteTimeoutMs: 500 },
    sandbox: "local" // (3)
  }).start();
  sqlite.os.memory.append({ ...note, content: { text: "Stored in SQLite." } });
  await sqlite.stop();
  const inSqlite = {
    database: existsSync(join(sqliteDir, "memory.db")),
    jsonl: existsSync(join(sqliteDir, "memory"))
  };
  return { root, loaded, quarantined, strictError, inSqlite };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
