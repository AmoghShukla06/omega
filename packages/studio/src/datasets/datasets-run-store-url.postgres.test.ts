// A Postgres run-store URL shares datasets as well as runs: two Studio servers with separate local files see one catalog.
// The test runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { studioDatasetStore } from "./store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_datasets_url_servers";
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-studio-datasets-url-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function boot(name: string) {
  const external = await openStudioRunStoreUrl(url!, { schema: SCHEMA });
  const devStore = await StudioDevStore.open({
    location: path.join(dir, `${name}.sqlite`),
    runs: external.runs,
    runStore: external.store,
  });
  cleanups.push(() => {
    devStore.close();
    return external.close();
  });
  return studioDatasetStore(devStore);
}

describe.skipIf(url === undefined || url === "")(
  "datasets on a Postgres run store (OMEGA_TEST_POSTGRES_URL)",
  () => {
    beforeEach(async () => {
      await dropPostgresStudioRunStoreSchema(url!, SCHEMA);
    });

    it("makes a dataset added by one replica visible to another and preserves versions", async () => {
      const first = await boot("first"),
        second = await boot("second");
      const input = {
        input: { question: "hello" },
        output: { answer: "world" },
        source: null,
      } as const;
      const added = await first.add("cases", input, "2026-01-01T00:00:00.000Z");
      expect(added.rows).toBe(1);
      expect((await second.list()).datasets).toMatchObject([{ name: "cases", rows: 1 }]);
      expect((await second.get("cases")).rows).toEqual([added.row]);

      const version = await second.getWithVersion("cases");
      expect(version.version).toBe(1);
      await second.update("cases", added.row.id, { output: { answer: "updated" } });
      expect((await first.get("cases")).rows[0]?.output).toEqual({ answer: "updated" });
      expect((await first.listVersions("cases")).currentVersion).toBe(2);
      expect((await first.getVersion("cases", 1)).rows).toEqual([added.row]);
    });
  },
);
