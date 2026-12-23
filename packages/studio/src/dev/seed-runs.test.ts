import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseStudioRunAnalytics } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import { StudioDevStore } from "../store/dev-store.js";

// Loaded at run time so a missing module fails by assertion, not at import.
async function seeder(): Promise<Partial<typeof import("./seed-runs.js")>> {
  return import("./seed-runs.js").catch(() => ({}));
}

const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function tempStore(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-seed-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

const UNTIL = new Date("2026-11-20T12:00:00.000Z");
const ON = { OMEGA_STUDIO_DEV_SEED: "1" };

describe("studio dev seed", { timeout: 40_000 }, () => {
  it("refuses without OMEGA_STUDIO_DEV_SEED=1, names it, and writes nothing", async () => {
    const { seedStudioDevRuns } = await seeder();
    expect(seedStudioDevRuns).toBeInstanceOf(Function);
    const store = await tempStore();
    for (const env of [{}, { OMEGA_STUDIO_DEV_SEED: "true" }]) {
      await expect(seedStudioDevRuns!({ store, env })).rejects.toThrow("OMEGA_STUDIO_DEV_SEED=1");
    }
    // The script's entry refuses first, with exit 1 and the switch named, whatever else its arguments say.
    const { studioDevSeedMain } = await seeder();
    const errors: string[] = [];
    expect(await studioDevSeedMain!(["--store", store, "--bogus"], process.cwd(), {}, () => undefined, (line) => errors.push(line))).toBe(1);
    expect(errors.join("\n")).toContain("OMEGA_STUDIO_DEV_SEED=1");
    expect(existsSync(store)).toBe(false);
  });

  it("refuses a store that is not a local SQLite dev store", async () => {
    const { seedStudioDevRuns } = await seeder();
    expect(seedStudioDevRuns).toBeInstanceOf(Function);
    await expect(seedStudioDevRuns!({ store: "postgres://seed@127.0.0.1:5432/studio?sslmode=disable", env: ON })).rejects.toThrow("run store URL");
    await expect(seedStudioDevRuns!({ store: ":memory:", env: ON })).rejects.toThrow("SQLite file");
    const store = await tempStore();
    await expect(seedStudioDevRuns!({ store, env: { ...ON, OMEGA_STUDIO_RUN_STORE_URL: "postgres://x@h:5432/d" } })).rejects.toThrow("OMEGA_STUDIO_RUN_STORE_URL");
    expect(existsSync(store)).toBe(false);
    const { parseStudioDevSeedArgs, studioDevSeedMain } = await seeder();
    expect(parseStudioDevSeedArgs!(["--store", "s.sqlite", "--runs=7"], "/p", ON)).toMatchObject({ store: path.resolve("/p", "s.sqlite"), runs: 7 });
    const errors: string[] = [];
    expect(await studioDevSeedMain!(["--store", "postgresql://u@h:5432/d"], "/p", ON, () => undefined, (line) => errors.push(line))).toBe(1);
    expect(errors).toEqual([expect.stringContaining("run store URL")]);
  });

  it("seeds runs over several days that the analytics route reads back: failed, unpriced, models, entries, feedback", async () => {
    const { seedStudioDevRuns } = await seeder();
    expect(seedStudioDevRuns).toBeInstanceOf(Function);
    const store = await tempStore();
    const seeded = await seedStudioDevRuns!({ store, env: ON, days: 5, runs: 50, until: UNTIL });
    expect(seeded).toMatchObject({ runs: 50, since: "2026-11-15T12:00:00.000Z", until: UNTIL.toISOString() });

    const devStore = await StudioDevStore.open({ location: store, clock: () => UNTIL });
    let w5: W5Server | undefined;
    closers.push(async () => { await w5?.close(); devStore.close(); });
    w5 = await startW5({ devStore });
    const read = async (by: string) => {
      const query = new URLSearchParams({ since: seeded.since, until: seeded.until, bucket: "day", by });
      const response = await fetch(`${w5!.server.url}/studio/v1/runs/analytics?${query}`, { headers: { authorization: `Bearer ${w5!.server.token}` } });
      expect(response.status).toBe(200);
      return parseStudioRunAnalytics(await response.json());
    };
    const byModel = await read("model");
    expect(byModel).toMatchObject({ read: 50, truncated: false, unreadable: 0, total: { runs: 50 } });
    expect(byModel.total.statuses.failed).toBeGreaterThanOrEqual(5);
    expect(byModel.total.statuses.succeeded).toBeGreaterThanOrEqual(30);
    expect(byModel.total.cost.usd).toBeGreaterThan(0);
    expect(byModel.total.cost.unpriced).toEqual([expect.objectContaining({ model: "seed:unpriced-local", reason: "no-price" })]);
    expect(byModel.total.feedback.map(({ key }) => key).sort()).toEqual(["accuracy", "helpful", "quality"]);
    // Every day of the window has runs, and each model has its own group.
    expect(byModel.buckets.filter(({ total }) => total.runs > 0).length).toBeGreaterThanOrEqual(5);
    const models = new Set(byModel.buckets.flatMap(({ groups }) => groups.map(({ key }) => key)));
    expect([...models].sort()).toEqual(["seed:unpriced-local", "vertex-maas:zai-org/glm-5-maas", "vertex:gemini-3.5-flash"]);

    const byEntry = await read("entry");
    const entries = new Set(byEntry.buckets.flatMap(({ groups }) => groups.map(({ key }) => key)));
    expect([...entries].sort()).toEqual(["refunds", "summarize", "triage"]);

    // The runs list carries the chosen start times, not the time of the seed.
    const listed = (await w5.client.listRuns()).runs;
    expect(listed).toHaveLength(50);
    for (const run of listed) {
      expect(Date.parse(run.createdAt)).toBeGreaterThanOrEqual(Date.parse(seeded.since));
      expect(Date.parse(run.updatedAt)).toBeLessThan(Date.parse(seeded.until));
    }
  });

  it("is a package script, not an omega command, so omega help does not list it", async () => {
    const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts["dev:seed"]).toBe("node scripts/dev-seed-runs.mjs");
    const cliMain = await readFile(new URL("../../../cli/src/cli-main.ts", import.meta.url), "utf8");
    expect(cliMain).not.toMatch(/seed-runs|OMEGA_STUDIO_DEV_SEED/);
  });
});
