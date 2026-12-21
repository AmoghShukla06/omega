// The shared mask set without a database: values are sealed (never in clear), a mask write that fails holds every later content
// write (the barrier throws, value-free, and retries), and the barrier pool lets only non-content statements through then.
import { describe, expect, it } from "vitest";
import { barrierPool, isPostgresContentWrite, type PostgresContentBarrier, type PostgresPool } from "./postgres-connection.js";
import { PostgresStudioSharedMasks, parseStudioMaskKey, StudioMaskKeyError } from "./postgres-secret-masks.js";

const KEY = Buffer.from("7".repeat(64), "hex");
const VALUE = "synthetic-mask-value-31d6a0";

/** A pool double: `fail` makes the mask INSERT reject; every statement is recorded. */
function pool(fail: { insert: boolean }) {
  const statements: { text: string; values: readonly unknown[] }[] = [];
  const rows: Record<string, unknown>[] = [];
  const fake = {
    query: async (text: string, values: readonly unknown[] = []) => {
      statements.push({ text, values });
      if (/INSERT INTO studio_secret_masks/.test(text)) {
        if (fail.insert) throw new Error("synthetic insert failure");
        for (let i = 0; i < values.length; i += 5) rows.push({ deployment: values[i], value_id: values[i + 1], exact: values[i + 2], nonce: values[i + 3], ciphertext: values[i + 4] });
        return { rows: [], rowCount: values.length / 5 };
      }
      if (/^SELECT/.test(text)) return { rows: rows.filter((row) => row.deployment === values[0]), rowCount: rows.length };
      return { rows: [], rowCount: 0 };
    },
    connect: async () => { throw new Error("not used"); },
    end: async () => undefined,
    on: () => undefined
  } as unknown as PostgresPool;
  return { fake, statements, rows };
}

describe("the shared mask set", () => {
  it("stores a value sealed: no row field holds the value, and the same key and deployment open it again", async () => {
    const { fake, rows } = pool({ insert: false });
    const masks = new PostgresStudioSharedMasks(fake, KEY, "deploy-a");
    masks.persist([VALUE]);
    await masks.barrier();
    expect(rows).toHaveLength(1);
    for (const field of Object.values(rows[0]!)) {
      const text = Buffer.isBuffer(field) ? field.toString("latin1") + field.toString("hex") + field.toString("base64") : String(field);
      expect(text).not.toContain(VALUE);
    }
    expect((await new PostgresStudioSharedMasks(fake, KEY, "deploy-a").load()).values).toEqual([VALUE]);
  });

  it("a row moved to another deployment, or read with another key, does not open and is only counted", async () => {
    const { fake, rows } = pool({ insert: false });
    const masks = new PostgresStudioSharedMasks(fake, KEY, "deploy-a");
    masks.persist([VALUE]);
    await masks.barrier();
    rows.push({ ...rows[0]!, deployment: "deploy-b" });
    const moved = await new PostgresStudioSharedMasks(fake, KEY, "deploy-b").load();
    expect(moved).toEqual({ values: [], exactValues: [], undecryptable: 1 });
    const other = await new PostgresStudioSharedMasks(fake, Buffer.from("8".repeat(64), "hex"), "deploy-a").load();
    expect(other.values).toEqual([]);
    expect(other.undecryptable).toBe(1);
  });

  it("a mask write that fails makes the barrier throw, value-free, until a retry stores it", async () => {
    const fail = { insert: true };
    const { fake, rows } = pool(fail);
    const masks = new PostgresStudioSharedMasks(fake, KEY, "deploy-a");
    masks.persist([VALUE]);
    const refused = await masks.barrier().then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(String((refused as Error).message)).not.toContain(VALUE);
    fail.insert = false;
    await masks.barrier();
    expect(rows).toHaveLength(1);
  });

  it("the barrier pool fails a content write while the barrier throws, never sending it, and lets other statements through", async () => {
    const { fake, statements } = pool({ insert: false });
    const barrier: PostgresContentBarrier = { current: async () => { throw new Error("synthetic barrier failure"); } };
    const gated = barrierPool(fake, barrier);
    await expect(gated.query("INSERT INTO studio_run_events (run_id, seq, kind, event_json) VALUES ($1, $2, $3, $4)", ["r", 1, "k", "{}"])).rejects.toThrow();
    await expect(gated.query("UPDATE studio_runs SET checkpoints_json = $1 WHERE id = $2", ["[]", "r"])).rejects.toThrow();
    await gated.query("SELECT * FROM studio_runs WHERE id = $1", ["r"]);
    expect(statements.map((item) => item.text)).toEqual(["SELECT * FROM studio_runs WHERE id = $1"]);
    for (const write of ["INSERT INTO omega_workflow_runs (id) VALUES ($1)", 'INSERT INTO "public"."omega_workflow_runs_checkpoints" (run_id, seq, checkpoint_id, payload) VALUES ($1, $2, $3, $4::jsonb)', "UPDATE studio_run_events SET event_json = $1", "INSERT INTO studio_interrupts (id) VALUES ($1)", "INSERT INTO studio_run_notices (x) VALUES ($1)"]) {
      expect(isPostgresContentWrite(write), write).toBe(true);
    }
    expect(isPostgresContentWrite("INSERT INTO studio_secret_masks (deployment) VALUES ($1)")).toBe(false);
  });

  it("every revision of one deployment holding its key has one mask scope; another deployment or key has another", () => {
    const { fake } = pool({ insert: false });
    const revision1 = new PostgresStudioSharedMasks(fake, KEY, "deploy-a"), revision2 = new PostgresStudioSharedMasks(fake, KEY, "deploy-a");
    expect(revision2.maskScope()).toBe(revision1.maskScope());
    expect(new PostgresStudioSharedMasks(fake, KEY, "deploy-b").maskScope()).not.toBe(revision1.maskScope());
    expect(new PostgresStudioSharedMasks(fake, Buffer.from("8".repeat(64), "hex"), "deploy-a").maskScope()).not.toBe(revision1.maskScope());
  });

  it("a mask key is 32 bytes as hex or base64; anything else is refused without echoing it", () => {
    expect(parseStudioMaskKey("7".repeat(64))).toHaveLength(32);
    expect(parseStudioMaskKey(Buffer.alloc(32, 9).toString("base64"))).toHaveLength(32);
    const bad = "not-a-key-synthetic";
    expect(() => parseStudioMaskKey(bad)).toThrow(StudioMaskKeyError);
    try { parseStudioMaskKey(bad); } catch (error) { expect((error as Error).message).not.toContain(bad); }
  });
});
