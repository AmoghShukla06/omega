// Real loopback HTTP and SQLite; synthetic keys and a controllable retention clock.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient, type StudioReceiptList, withStudioToken } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { w5Project } from "../../e2e/run-protocol-project.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { setupWriteKeySchema } from "./write-keys.js";

const SCOPED = `p.v1.${"a".repeat(64)}.${"b".repeat(64)}`;
const PRIVATE = "\u001f";
const MARKER = { "x-omega-serve-scoped-key": "1" };
const BATCH_MARKER = { ...MARKER, "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }, { id: null, readable: true }]) };
const batchChild = (i: number) => `batch-${createHash("sha256").update(SCOPED).digest("hex")}-${i}`;
const batch = { runs: Array.from({ length: 2 }, () => ({ entry: "nested", input: "fixture", afterSeconds: 60 })) };
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
type Table = "studio_idempotency" | "studio_write_keys";

async function fixture(mode: "dev" | "serve", seed?: { table: Table; key: string }) {
  const scratch = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "reserved-key-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const expires = Date.now() + 1;
  let now = expires - 1;
  let predecessor: Record<string, unknown> | undefined;
  if (seed) {
    const old = await StudioDevStore.open({ location });
    try {
      setupWriteKeySchema(old.sqlite);
      const dates = [new Date(expires - 86_400_000).toISOString(), new Date(expires).toISOString()];
      if (seed.table === "studio_idempotency") {
        old.sqlite.prepare(`INSERT INTO studio_idempotency (key,fingerprint,resource,resource_id,status,created_at,expires_at)
          VALUES (?, 'old-fingerprint', 'run', 'old-resource', 200, ?, ?)`).run(seed.key, ...dates);
      } else {
        old.sqlite.prepare(`INSERT INTO studio_write_keys (key,fingerprint,status,body_json,receipt_id,created_at,expires_at)
          VALUES (?, 'old-fingerprint', 200, '{"synthetic":true}', 'old-receipt', ?, ?)`).run(seed.key, ...dates);
      }
      predecessor = old.sqlite.prepare(`SELECT * FROM ${seed.table} WHERE key = ?`).get(seed.key);
      expect(predecessor).toMatchObject({ key: seed.key, fingerprint: "old-fingerprint" });
    } finally { old.close(); }
  }
  const store = await StudioDevStore.open({ location, clock: () => new Date(now) });
  cleanups.push(() => store.close());
  const { project, gate } = w5Project(dir);
  const server = await startStudioServer({ project, devStore: store, identity: { mode, authHandlers: mode === "serve" } });
  cleanups.push(async () => { gate.open(); await server.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = (method: string, route: string, body: unknown, key: string, headers: Record<string, string> = {}) =>
    fetch(`${server.url}/studio/v1/${route}`, withStudioToken(server.token, { method, body: JSON.stringify(body),
      headers: { "content-type": "application/json", "idempotency-key": key, ...headers } }));
  const rows = (table: Table) => store.sqlite.prepare(`SELECT * FROM ${table} ORDER BY key`).all();
  const receipts = () => api.send<StudioReceiptList>("GET", "/studio/v1/receipts");
  return { api, call, rows, receipts, predecessor, expire: () => { now = expires; } };
}

async function reconcile(response: Response) {
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ error: { code: "idempotency_conflict", message: expect.stringMatching(/reconcile the earlier request/i) } });
}

it.each(["dev", "serve"] as const)("rejects untrusted reserved prefixes in %s mode without reserving or writing", async mode => {
  const f = await fixture(mode);
  // In dev even an authenticated request with the marker is just a caller. In serve mode the marker is required.
  for (const key of [SCOPED, "p.v1.", "p.v1.not-a-digest", batchChild(0)]) {
    for (const headers of mode === "dev" ? [{}, MARKER] : [{}]) {
      const response = await f.call("POST", "threads", {}, key, headers);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    }
  }
  expect(f.rows("studio_idempotency")).toEqual([]);
  expect((await f.api.listThreads()).total).toBe(0);
  expect((await f.receipts()).total).toBe(0);
});

it("retains ordinary key validation and replays a similar but non-reserved caller key", async () => {
  const f = await fixture("dev");
  for (const key of ["bad key", "x".repeat(256)]) {
    const response = await f.call("POST", "threads", {}, key);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
  }
  // A padded index is never generated for a batch item, so it stays an ordinary caller key.
  const padded = `${batchChild(0).slice(0, -1)}00`;
  expect((await f.call("POST", "threads", {}, padded)).status).toBe(201);
  const ordinary = "p.v10.synthetic";
  const create = () => f.call("POST", "threads", {}, ordinary);
  const first = await create(), replay = await create();
  expect(first.status).toBe(201);
  expect(replay.status).toBe(201);
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect(await replay.json()).toEqual(await first.json());
  expect(f.rows("studio_idempotency").map(row => row.key)).toEqual([padded, ordinary]);
  expect((await f.receipts()).total).toBe(2);
});

it("replays a private listener's marked thread creation under a non-caller key", async () => {
  const f = await fixture("serve");
  const create = () => f.call("POST", "threads", {}, SCOPED, MARKER);
  const first = await create(), replay = await create();
  expect(first.status).toBe(201);
  expect(replay.status).toBe(201);
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect(await replay.json()).toEqual(await first.json());
  expect((await f.api.listThreads()).total).toBe(1);
  expect((await f.receipts()).total).toBe(1);
  expect(f.rows("studio_idempotency").map(row => row.key)).toEqual([PRIVATE + SCOPED]);
});

it.each(["studio_idempotency", "studio_write_keys"] as const)("reconciles an unexpired %s predecessor, admits and replays at expiry without modifying it", async table => {
  const f = await fixture("serve", { table, key: SCOPED });
  const existing = table === "studio_write_keys" ? await f.api.createThread({ name: "original" }) : undefined;
  const write = () => existing ? f.call("PATCH", `threads/${existing.id}`, { name: "edited" }, SCOPED, MARKER)
    : f.call("POST", "threads", {}, SCOPED, MARKER);
  const before = await f.api.listThreads(), receipts = await f.receipts();
  expect(f.rows(table)).toEqual([f.predecessor]); // Reopening the predecessor database is expand-only.
  await reconcile(await write());
  expect(f.rows(table)).toEqual([f.predecessor]);
  expect(await f.api.listThreads()).toEqual(before);
  expect(await f.receipts()).toEqual(receipts);

  f.expire();
  const first = await write(), replay = await write();
  expect(first.status).toBe(existing ? 200 : 201);
  expect(replay.status).toBe(first.status);
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect(await replay.json()).toEqual(await first.json());
  expect((await f.receipts()).total).toBe(receipts.total + 1);
  // An expired answer of another key is swept by the keyed write; the run and thread key table keeps its predecessor.
  expect(f.rows(table)).toEqual([expect.objectContaining({ key: PRIVATE + SCOPED }), ...(table === "studio_write_keys" ? [] : [f.predecessor])]);
});

it("refuses a live predecessor of the second batch child before starting the first; after expiry both children replay", async () => {
  const f = await fixture("serve", { table: "studio_idempotency", key: batchChild(1) });
  const submit = () => f.call("POST", "runs/batch", batch, SCOPED, BATCH_MARKER);
  await reconcile(await submit());
  expect(f.rows("studio_idempotency")).toEqual([f.predecessor]);
  expect((await f.api.listRuns()).runs).toEqual([]);
  expect((await f.receipts()).total).toBe(0);

  f.expire();
  const runIds = async () => {
    const response = await submit();
    expect(response.status).toBe(200);
    const body = await response.json() as { runs: { id: string }[] };
    return body.runs.map(run => run.id);
  };
  const first = await runIds();
  expect(first).toHaveLength(2);
  expect(new Set(first).size).toBe(2);
  expect(await runIds()).toEqual(first);
  expect((await f.receipts()).total).toBe(2);
  const keys = f.rows("studio_idempotency");
  expect(keys).toContainEqual(f.predecessor);
  expect(keys.filter(row => typeof row.key === "string" && row.key.startsWith(PRIVATE))).toHaveLength(2);
});
