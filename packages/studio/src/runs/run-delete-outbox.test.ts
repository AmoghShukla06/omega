// Local HTTP and two real SQLite files. Faults emulate process-loss boundaries, not a live crash or provider run.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { makeEntry } from "@omega/core";
import { StudioClient, STUDIO_RECEIPT_HEADER, withStudioToken, type StudioReceipt } from "@omega/studio-protocol";
import { studioAuditLocation } from "../interrupts/controls.js";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { receiptAuthorization, studioReceiptHash } from "../receipts/receipt-chain.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioSqlite, type SqliteConnection } from "../store/sqlite.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
const projectRoot = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const outbox = "studio_run_delete_outbox";
const input = { question: "Which lane?" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "run-delete-outbox-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "runs.sqlite");
  const { project } = await loadStudioProject(discoverStudioProject(projectRoot));
  const open = async (filename = location) => {
    const store = await StudioDevStore.open({ location: filename });
    cleanups.push(() => store.close());
    const server = await startStudioServer({ project, devStore: store, identity: { mode: "serve" } });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); store.close(); } };
    cleanups.push(close);
    const api = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
    const call = (route: string, method = "GET", key?: string, body?: unknown) => decidedFetch(server.url + route,
      withStudioToken(server.token, { method, headers: { ...(key === undefined ? {} : { "idempotency-key": key }),
        "x-omega-actor": "user:fixture", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    const del = (id: string, key?: string) => call(`/studio/v1/runs/${encodeURIComponent(id)}`, "DELETE", key);
    return { store, db: store.sqlite, api, del, call, close, server };
  };
  const first = await open();
  // The pre-outbox baseline can also run the fault fixtures: a missing enqueue/rollback must fail an
  // assertion about the deletion, not fail to install a trigger because its table doesn't exist.
  first.db.exec(`CREATE TABLE IF NOT EXISTS ${outbox} (run_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL,
    envelope_json TEXT NOT NULL, answer_json TEXT NOT NULL, key TEXT, fingerprint TEXT, created_at TEXT, quarantine TEXT)`);
  const thread = await first.api.createThread({ entryId: "router" });
  const audit = await openStudioSqlite(studioAuditLocation(location));
  cleanups.push(() => audit.close());
  const run = async () => (await first.api.runOnThread(thread.id, { input })).id;
  return { ...first, run, open, audit, threadId: thread.id };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Server = Awaited<ReturnType<Fixture["open"]>>;
function blockAudit(audit: SqliteConnection, id: string) {
  // Exactly one createThread row exists. This run's delete violates the index; head-trigger repair cannot drop it.
  const literal = audit.prepare("SELECT quote(?) AS quoted").get(id)!.quoted;
  audit.exec(`CREATE UNIQUE INDEX fixture_audit_unavailable ON omega_audit_log ((1))
    WHERE json_extract(authorization_json, '$.metadata.studioReceipt.operationId') = 'createThread'
       OR (json_extract(authorization_json, '$.metadata.studioReceipt.operationId') = 'deleteRun'
           AND json_extract(authorization_json, '$.metadata.studioReceipt.runId') = ${literal})`);
}
function auditRows(db: SqliteConnection, id: string) {
  return db.prepare(`SELECT recorded_at, authorization_json FROM omega_audit_log
    WHERE json_extract(authorization_json, '$.metadata.studioReceipt.id') = ? OR json_extract(authorization_json, '$.authorizationId') = ?`).all(id, id);
}
function reservation(db: SqliteConnection, key: string) {
  return db.prepare("SELECT * FROM studio_write_keys WHERE key = ?").get(key);
}
async function pending(f: Fixture, runId: string, key: string) {
  blockAudit(f.audit, runId);
  try { await (await f.del(runId, key)).text(); }
  finally { f.audit.exec("DROP INDEX fixture_audit_unavailable"); }
  expect(await f.store.runs.get(runId)).toBeUndefined(); // run deletion really committed
  const row = f.db.prepare(`SELECT * FROM ${outbox} WHERE run_id = ?`).get(runId)!;
  expect(row).toMatchObject({ key, fingerprint: expect.any(String), created_at: expect.any(String) });
  expect(reservation(f.db, key)).toMatchObject({ key, fingerprint: row.fingerprint, created_at: row.created_at, status: null, body_json: null });
  const sealed = JSON.parse(String(row.envelope_json)) as { entryId: string; recordedAt: string; authorizationJson: string };
  const bytes = sealed.authorizationJson, envelope = JSON.parse(bytes);
  const receipt = envelope.metadata.studioReceipt as StudioReceipt;
  const { hash, ...body } = receipt;
  expect(receipt).toMatchObject({ id: expect.any(String), runId, threadId: f.threadId, operationId: "deleteRun", actor: "user:fixture", detail: { deleted: runId } });
  expect(hash).toBe(studioReceiptHash(body));
  expect(envelope).toEqual(receiptAuthorization(receipt));
  expect(JSON.parse(String(row.answer_json))).toEqual({ deleted: runId });
  expect(auditRows(f.audit, receipt.id)).toEqual([]);
  expect(sealed).toMatchObject({ entryId: expect.any(String), recordedAt: receipt.at });
  return { receipt, bytes, entryId: sealed.entryId, answer: String(row.answer_json) };
}
async function replay(server: Server, id: string, key: string, receiptId: string) {
  const response = await server.del(id, key);
  expect(response.status).toBe(200);
  expect(response.headers.get("idempotent-replayed")).toBe("true");
  expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBe(receiptId);
  expect(await response.json()).toEqual({ deleted: id });
}

it("rolls back the deletion and releases the key if its outbox insert fails", async () => {
  const f = await fixture(), id = await f.run();
  f.db.exec(`CREATE TEMP TRIGGER fixture_rollback BEFORE INSERT ON ${outbox} BEGIN SELECT RAISE(ABORT, 'outbox full'); END`);
  expect((await f.del(id, "atomic")).status).toBe(500);
  expect(await f.store.runs.get(id)).toBeDefined();
  expect(f.store.threads.linkOf(id)?.threadId).toBe(f.threadId);
  expect(reservation(f.db, "atomic")).toBeUndefined();
  f.db.exec("DROP TRIGGER fixture_rollback");
  expect((await f.del(id, "atomic")).status).toBe(200);
});

it("retries a committed deletion after receipt storage recovers, without needing the vanished run", async () => {
  const f = await fixture(), id = await f.run(), key = "crashed-delete";
  blockAudit(f.audit, id);
  await (await f.del(id, key)).text();
  expect(await f.store.runs.get(id)).toBeUndefined();
  await f.close();
  f.audit.exec("DROP INDEX fixture_audit_unavailable");
  const peer = await f.open();
  const response = await peer.del(id, key);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: id });
  const receiptId = response.headers.get(STUDIO_RECEIPT_HEADER);
  expect(receiptId).toBeTruthy();
  expect(auditRows(f.audit, receiptId!)).toHaveLength(1);
});

it("two independent opens deliver the exact sealed bytes once before a keyed HTTP retry", async () => {
  const f = await fixture(), id = await f.run(), key = "replay-on-restart";
  const { bytes, entryId, receipt, answer } = await pending(f, id, key);
  await f.close();
  const [a, b] = await Promise.all([f.open(), f.open()]);
  expect(auditRows(f.audit, receipt.id)).toEqual([{ authorization_json: bytes, recorded_at: receipt.at }]);
  expect(f.audit.prepare("SELECT entry_id FROM omega_audit_log WHERE authorization_json = ?").get(bytes)?.entry_id).toBe(entryId);
  expect(reservation(a.db, key)).toMatchObject({ status: 200, receipt_id: receipt.id, body_json: answer });
  expect(a.db.prepare(`SELECT * FROM ${outbox}`).all()).toEqual([]);
  await Promise.all([replay(a, id, key, receipt.id), replay(b, id, key, receipt.id)]);
  expect(auditRows(f.audit, receipt.id)).toHaveLength(1);
});

it("two processes contending to deliver the same pending row append and acknowledge exactly once", async () => {
  const f = await fixture(), id = await f.run(), key = "contended";
  const { receipt, bytes, entryId, answer } = await pending(f, id, key);
  const moduleUrl = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
  const childProgram = `
    import { openStudioSqlite } from ${moduleUrl("../store/sqlite.ts")};
    import { StudioWriteKeys } from ${moduleUrl("../idempotency/write-keys.ts")};
    import { StudioReceiptLog } from ${moduleUrl("../receipts/receipt-log.ts")};
    const [dev, audit] = process.argv.slice(1), clock = () => new Date();
    const db = await openStudioSqlite(dev, 30000), log = await StudioReceiptLog.open(audit, clock, '.sqlite');
    try {
      let announced = false;
      const keys = new StudioWriteKeys({ prepare: sql => db.prepare(sql), exec(sql) {
        if (!announced && /BEGIN IMMEDIATE/i.test(sql)) { announced = true; process.send('at-writer-lock'); }
        return db.exec(sql);
      } }, clock, log);
      keys.deliverDeletion();
      if (!announced) throw Error('did not attempt pending delivery');
    } finally { log.close(); db.close(); }
  `;
  // Hold a real write transaction until BOTH processes have selected the pending work and reached
  // their own delivery transaction. Neither can finish before the other's attempt has started.
  f.db.exec("BEGIN IMMEDIATE");
  let contenders = 0, locked = true;
  let announceFirst!: () => void;
  const firstAtLock = new Promise<void>(resolve => { announceFirst = resolve; });
  try {
    const contend = () => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childProgram,
        f.store.location, studioAuditLocation(f.store.location)], { cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: ["ignore", "ignore", "pipe", "ipc"] });
      cleanups.push(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
      let stderr = "";
      child.stderr!.on("data", chunk => { stderr += chunk; });
      child.once("message", message => {
        if (message !== "at-writer-lock" || !locked) return;
        if (++contenders === 1) announceFirst();
        else { f.db.exec("COMMIT"); locked = false; }
      });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(`delivery process exited ${code}: ${stderr}`)));
    });
    // Do not race their audit-store/schema initialization; contend only on the delivery under test.
    const first = contend();
    await Promise.race([first, firstAtLock]);
    await Promise.all([first, contend()]);
  } finally { if (locked) { f.db.exec("ROLLBACK"); locked = false; } }
  expect(contenders).toBe(2);
  expect(auditRows(f.audit, receipt.id)).toEqual([{ authorization_json: bytes, recorded_at: receipt.at }]);
  expect(f.audit.prepare("SELECT entry_id FROM omega_audit_log WHERE authorization_json = ?").get(bytes)?.entry_id).toBe(entryId);
  expect(reservation(f.db, key)).toMatchObject({ status: 200, receipt_id: receipt.id, body_json: answer });
  expect(f.db.prepare(`SELECT * FROM ${outbox}`).all()).toEqual([]);
  await replay(f, id, key, receipt.id);
}, 45_000);

it("a restart after audit append but before acknowledgement recognizes the identical bytes", async () => {
  const f = await fixture(), id = await f.run();
  const { bytes, receipt, entryId } = await pending(f, id, "already-written");
  await f.close();
  f.audit.prepare("INSERT INTO omega_audit_log(entry_id, recorded_at, authorization_json) VALUES (?, ?, ?)").run(entryId, receipt.at, bytes);
  const peer = await f.open();
  expect(peer.db.prepare(`SELECT * FROM ${outbox}`).all()).toEqual([]);
  await replay(peer, id, "already-written", receipt.id);
  expect(auditRows(f.audit, receipt.id)).toEqual([{ authorization_json: bytes, recorded_at: receipt.at }]);
});

it.each(["receipt id alone", "authorization id alone", "only whitespace"])("quarantines a byte conflict (%s) without blocking a healthy delivery on the same open", async match => {
  const f = await fixture(), bad = await f.run(), healthy = await f.run();
  // Keep a copy of the production row, simulating a lost acknowledgement of the first successful append.
  f.db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM ${outbox} WHERE 0;
    CREATE TEMP TRIGGER fixture_save BEFORE DELETE ON ${outbox} BEGIN INSERT INTO saved SELECT * FROM ${outbox} WHERE run_id = OLD.run_id; END`);
  const initial = await f.del(bad, "needs-repair");
  expect(initial.status).toBe(200);
  const badReceiptId = initial.headers.get(STUDIO_RECEIPT_HEADER)!;
  f.db.exec("DROP TRIGGER fixture_save");
  const original = String(auditRows(f.audit, badReceiptId)[0]!.authorization_json);
  const good = await pending(f, healthy, "healthy");
  const altered = JSON.parse(original);
  if (match === "receipt id alone") altered.authorizationId = "other-authorization";
  if (match === "authorization id alone") altered.metadata.studioReceipt.id = "other-receipt";
  const conflict = match === "only whitespace" ? " " + original : JSON.stringify(altered);
  // A copied/tampered audit entry need not retain its entry_id. Only the indicated logical identity still matches.
  f.audit.prepare("UPDATE omega_audit_log SET entry_id = ?, authorization_json = ? WHERE authorization_json = ?")
    .run(match === "only whitespace" ? String(f.audit.prepare("SELECT entry_id FROM omega_audit_log WHERE authorization_json = ?").get(original)!.entry_id) : "copied-row", conflict, original);
  f.db.exec(`CREATE TEMP TABLE other AS SELECT * FROM ${outbox}; DELETE FROM ${outbox};
    INSERT INTO ${outbox} SELECT * FROM saved; INSERT INTO ${outbox} SELECT * FROM other;
    UPDATE studio_write_keys SET body_json = NULL, receipt_id = NULL, status = NULL WHERE key = 'needs-repair'`);
  await f.close();
  const peer = await f.open();
  expect(peer.db.prepare(`SELECT run_id, quarantine FROM ${outbox}`).all()).toEqual([{ run_id: bad, quarantine: expect.anything() }]);
  expect(auditRows(f.audit, badReceiptId)).toEqual([{ authorization_json: conflict, recorded_at: altered.metadata.studioReceipt.at }]);
  expect(auditRows(f.audit, good.receipt.id)).toEqual([{ authorization_json: good.bytes, recorded_at: good.receipt.at }]);
  await replay(peer, healthy, "healthy", good.receipt.id);
  const repair = await peer.del(bad, "needs-repair");
  expect([409, 422]).toContain(repair.status);
  expect(await repair.text()).toMatch(/repair/i);
  expect((await peer.del(bad, "unrelated-key")).status).toBe(404);
  const wrongRun = await peer.del(healthy, "needs-repair");
  expect(await wrongRun.text()).not.toMatch(/repair required/i);
});

it.each(["invalid envelope JSON", "invalid authorization JSON", "missing receipt", "missing entry id", "receipt id",
  "receipt id only", "authorization id", "run id", "hash", "previous hash", "invalid answer JSON", "wrong answer run", "extra answer field"])(
  "quarantines a persisted %s without appending bytes or completing the key", async fault => {
    const f = await fixture(), id = await f.run(), key = "private-reservation-key", marker = "synthetic-private-payload";
    const { receipt } = await pending(f, id, key);
    const before = reservation(f.db, key);
    const row = f.db.prepare(`SELECT * FROM ${outbox} WHERE run_id = ?`).get(id)!;
    const sealed = JSON.parse(String(row.envelope_json));
    const auth = JSON.parse(sealed.authorizationJson);
    const count = () => Number(f.audit.prepare("SELECT count(*) AS n FROM omega_audit_log").get()!.n);
    const auditCount = count();
    let answer = String(row.answer_json);
    switch (fault) {
      case "invalid authorization JSON": sealed.authorizationJson = `{${marker}`; break;
      case "missing receipt": auth.metadata = { marker }; sealed.authorizationJson = JSON.stringify(auth); break;
      case "missing entry id": delete sealed.entryId; break;
      case "receipt id only": auth.metadata.studioReceipt.id = marker; sealed.authorizationJson = JSON.stringify(auth); break;
      case "authorization id": auth.authorizationId = marker; sealed.authorizationJson = JSON.stringify(auth); break;
      case "hash": auth.metadata.studioReceipt.hash = marker; sealed.authorizationJson = JSON.stringify(auth); break;
      case "receipt id": case "run id": case "previous hash": {
        // Keep the substituted receipt internally consistent, including its authorization and core entry id.
        // A self-hash check alone cannot detect its disagreement with the index or previous chain position.
        const { hash: _hash, ...body } = receipt;
        const changed = { ...body, ...(fault === "receipt id" ? { id: marker } : fault === "run id"
          ? { runId: marker, detail: { deleted: marker } } : { previousHash: `sha256:${"0".repeat(64)}` }) };
        const substitution = receiptAuthorization({ ...changed, hash: studioReceiptHash(changed) });
        sealed.authorizationJson = JSON.stringify(substitution);
        sealed.entryId = makeEntry(substitution, auditCount, { recordedAt: receipt.at }).entryId;
        break;
      }
      case "invalid answer JSON": answer = `{${marker}`; break;
      case "wrong answer run": answer = JSON.stringify({ deleted: marker }); break;
      case "extra answer field": answer = JSON.stringify({ deleted: id, extra: marker }); break;
    }
    f.db.prepare(`UPDATE ${outbox} SET envelope_json = ?, answer_json = ? WHERE run_id = ?`)
      .run(fault === "invalid envelope JSON" ? `{${marker}` : JSON.stringify(sealed), answer, id);
    await f.close();
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => { warnings.mockRestore(); });
    const peer = await f.open();
    const quarantine = peer.db.prepare(`SELECT quarantine FROM ${outbox} WHERE run_id = ?`).get(id)?.quarantine;
    expect(quarantine).toEqual(expect.any(String));
    expect(String(quarantine)).not.toContain(marker);
    const logged = warnings.mock.calls.flat().join(" ");
    expect(logged).toContain(id);
    for (const privateValue of [marker, key, receipt.id]) expect(logged).not.toContain(privateValue);
    expect(count()).toBe(auditCount);
    expect(reservation(peer.db, key)).toEqual(before);
    const repair = await peer.del(id, key);
    expect([409, 422]).toContain(repair.status);
    expect(await repair.text()).toMatch(/repair/i);
    expect((await peer.del(id, "different")).status).toBe(404);
  });

it.each(["created_at", "fingerprint", "expires_at"])("does not complete a reservation whose %s no longer admits the original write", async column => {
  const f = await fixture(), id = await f.run(), key = "changed-reservation";
  const { receipt, bytes } = await pending(f, id, key);
  // One column at a time: a reused key can even have the identical fingerprint; expiry alone must disqualify it too.
  const changed = column === "fingerprint" ? "replacement" : "2000-01-01T00:00:00.000Z";
  f.db.prepare(`UPDATE studio_write_keys SET ${column} = ? WHERE key = ?`).run(changed, key);
  const before = reservation(f.db, key);
  await f.close();
  const peer = await f.open();
  expect(auditRows(f.audit, receipt.id)).toEqual([{ authorization_json: bytes, recorded_at: receipt.at }]);
  const after = reservation(peer.db, key);
  if (column !== "expires_at" || after !== undefined) expect(after).toEqual(before);
  expect(peer.db.prepare(`SELECT * FROM ${outbox}`).all()).toEqual([]);
});

it.each(["approve", "invalid"])("does not complete or abandon a replacement reservation on the self-receipted interrupt path (%s)", async decision => {
  const f = await fixture(), run = await f.api.run({ entry: "review-gate", input });
  const { interrupts } = await (await f.call(`/studio/v1/interrupts?runId=${run.id}`)).json();
  f.db.exec(`CREATE TEMP TRIGGER fixture_replace AFTER INSERT ON studio_write_keys WHEN NEW.key = 'decision'
    BEGIN UPDATE studio_write_keys SET created_at = '2000-01-01T00:00:00.000Z' WHERE key = NEW.key; END`);
  await (await f.call(`/studio/v1/interrupts/${interrupts[0].id}/resolve`, "POST", "decision", { decision })).text();
  expect(reservation(f.db, "decision")).toMatchObject({ created_at: "2000-01-01T00:00:00.000Z", status: null, body_json: null, receipt_id: null });
});

it("does not repeat a keyed thread write when an earlier sealed deletion is temporarily undeliverable", async () => {
  const f = await fixture(), id = await f.run();
  f.db.exec(`CREATE TEMP TABLE renames(n INTEGER); CREATE TEMP TRIGGER count_names AFTER UPDATE OF name ON studio_threads BEGIN INSERT INTO renames VALUES (1); END`);
  const rename = () => f.call(`/studio/v1/threads/${f.threadId}`, "PATCH", "rename", { name: "next" });
  blockAudit(f.audit, id);
  await (await f.del(id, "blocked")).text();
  const refused = await rename();
  expect(refused.ok).toBe(false);
  await refused.text();
  expect(f.db.prepare("SELECT count(*) AS n FROM renames").get()?.n).toBe(0);
  expect(reservation(f.db, "rename")).toBeUndefined();
  f.audit.exec("DROP INDEX fixture_audit_unavailable");
  expect((await rename()).status).toBe(200);
  expect(f.db.prepare("SELECT count(*) AS n FROM renames").get()?.n).toBe(1);
});

it("finishes and replays an admitted PATCH when an inconsistent deletion commits while the body is incomplete", async () => {
  const f = await fixture(), bad = await f.run(), healthy = await f.run();
  const route = `/studio/v1/threads/${f.threadId}`, name = "after admission", key = "overlapping-rename";
  f.db.exec(`CREATE TEMP TABLE renames(n INTEGER); CREATE TEMP TRIGGER count_names AFTER UPDATE OF name ON studio_threads BEGIN INSERT INTO renames VALUES (1); END`);
  const count = () => f.db.prepare("SELECT count(*) AS n FROM renames").get()?.n;
  // Observe the first body chunk *at the server*, after its request listener entered the route and
  // subscribed to the body. A client-side 'write' callback alone would not prove admission.
  const admitted = new Promise<boolean>(resolve => f.server.server.once("request", incoming => {
    const watch = () => incoming.once("data", () => resolve(incoming.method === "PATCH" && incoming.listenerCount("data") > 0));
    if (incoming.listenerCount("data") > 0) watch();
    else incoming.on("newListener", function onSub(event) {
      if (event !== "data") return;
      incoming.off("newListener", onSub);
      watch();
    });
  }));
  const patch = request(f.server.url + route, { method: "PATCH", headers: {
    ...Object.fromEntries(new Headers(withStudioToken(f.server.token, {}).headers).entries()),
    "idempotency-key": key, "x-omega-actor": "user:fixture", "content-type": "application/json"
  } });
  const response = once(patch, "response");
  try {
    patch.write('{"name":');
    expect(await admitted).toBe(true);
    expect(count()).toBe(0);
    const badSeal = await pending(f, bad, "bad-overlap");
    // Hold the bad row out of discovery just while the next DELETE seals its real bytes. Both
    // deletions committed against the same audit tip; skipping the invalid row admits the good one.
    f.db.prepare(`UPDATE ${outbox} SET quarantine = 'fixture hold' WHERE run_id = ?`).run(bad);
    const good = await pending(f, healthy, "good-overlap");
    f.db.prepare(`UPDATE ${outbox} SET envelope_json = ?, quarantine = NULL WHERE run_id = ?`).run("{bad-fixture", bad);
    expect(f.db.prepare(`SELECT run_id FROM ${outbox} WHERE quarantine IS NULL ORDER BY rowid`).all())
      .toEqual([{ run_id: bad }, { run_id: healthy }]);
    patch.end(`${JSON.stringify(name)}}`);
    const [reply] = await response;
    let body = "";
    for await (const chunk of reply) body += chunk;
    expect(reply.statusCode).toBe(200);
    const receiptId = reply.headers[STUDIO_RECEIPT_HEADER];
    expect(receiptId).toEqual(expect.any(String));
    expect(JSON.parse(body)).toMatchObject({ name });
    expect(count()).toBe(1);
    // Check this drain, before any retry could help it deliver the second row.
    expect(f.db.prepare(`SELECT run_id, quarantine FROM ${outbox}`).all()).toEqual([{ run_id: bad, quarantine: expect.any(String) }]);
    expect(auditRows(f.audit, badSeal.receipt.id)).toEqual([]);
    expect(reservation(f.db, "bad-overlap")).toMatchObject({ status: null, receipt_id: null });
    expect(reservation(f.db, "good-overlap")).toMatchObject({ status: 200, receipt_id: good.receipt.id, body_json: good.answer });
    expect(auditRows(f.audit, good.receipt.id)).toEqual([{ authorization_json: good.bytes, recorded_at: good.receipt.at }]);
    const retry = await f.call(route, "PATCH", key, { name });
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(retry.headers.get(STUDIO_RECEIPT_HEADER)).toBe(receiptId);
    expect(await retry.json()).toEqual(JSON.parse(body));
    expect(count()).toBe(1);
  } finally { patch.destroy(); await response.catch(() => {}); }
});

it("a changed keyed request gets its fingerprint conflict even while deletion delivery is blocked", async () => {
  const f = await fixture(), id = await f.run();
  blockAudit(f.audit, id);
  await (await f.del(id, "same-key")).text();
  expect(await f.store.runs.get(id)).toBeUndefined();
  const changed = await f.call(`/studio/v1/runs/${id}`, "DELETE", "same-key", { different: true });
  expect(changed.status).toBe(422);
  expect(reservation(f.db, "same-key")).toMatchObject({ status: null });
});

it("a pending deletion cannot prevent an emergency stop from taking effect", async () => {
  const f = await fixture(), id = await f.run();
  blockAudit(f.audit, id);
  await (await f.del(id, "blocked-delete")).text();
  // The stop takes effect; its receipt is refused (not written over the deletion's sealed slot) until the outage ends.
  const stop = await f.call("/studio/v1/deployment/stop", "POST", undefined, {});
  expect(stop.status).toBe(500);
  await stop.text();
  const state = await f.call("/studio/v1/deployment/stop");
  expect((await state.json()).stopped).toMatchObject({ at: expect.any(String) });
});

it("does not let different dev databases claim the same audit chain", async () => {
  const f = await fixture();
  await expect(f.open(path.join(path.dirname(f.store.location), "runs.db")).then(() => undefined)).rejects.toThrow(/audit.*store/i);
});

it("loads a broken audit head before sealing the first deletion after restart", async () => {
  const f = await fixture(), id = await f.run();
  await f.close();
  f.audit.prepare("INSERT INTO omega_audit_log VALUES (?, ?, ?)").run("fixture-broken", new Date().toISOString(), "{}");
  const peer = await f.open(), deleted = await peer.del(id, "first-after-open");
  expect(deleted.status).toBe(200);
  const [row] = auditRows(f.audit, deleted.headers.get(STUDIO_RECEIPT_HEADER)!);
  expect(JSON.parse(String(row!.authorization_json)).metadata.studioReceipt.segment).toBeGreaterThan(1);
});

it("preserves duplicate actor detection for a keyed deletion", async () => {
  const f = await fixture(), id = await f.run();
  const receiptId = await new Promise<string>((resolve, reject) => {
    const req = request(f.server.url + `/studio/v1/runs/${id}`, { method: "DELETE", headers: {
      ...Object.fromEntries(new Headers(withStudioToken(f.server.token, {}).headers).entries()),
      "idempotency-key": "actor", "x-omega-actor": ["user:one", "user:two"]
    } }, res => { res.resume(); res.on("end", () => resolve(String(res.headers[STUDIO_RECEIPT_HEADER]))); });
    req.on("error", reject); req.end();
  });
  const [row] = auditRows(f.audit, receiptId);
  expect(JSON.parse(String(row!.authorization_json)).metadata.studioReceipt.actor).not.toContain("user:");
});

/** Makes every sealed-row insert into the audit file fail with SQLITE_BUSY (errcode 5) while `busy.on` is true. */
function busyAuditInserts(server: Server) {
  const file = (server.server.deploymentStop as unknown as { receipts: { file: { insert: (row: unknown) => unknown } } }).receipts.file;
  const insert = file.insert.bind(file), busy = { on: true };
  file.insert = (row) => {
    if (busy.on) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return insert(row);
  };
  return busy;
}

it("never lets an unrelated receipt take the slot of a deletion whose delivery failed transiently", async () => {
  const f = await fixture(), id = await f.run(), key = "transient-delete";
  const busy = busyAuditInserts(f);
  await (await f.del(id, key)).text();
  expect(await f.store.runs.get(id)).toBeUndefined();
  const row = f.db.prepare(`SELECT * FROM ${outbox} WHERE run_id = ?`).get(id)!;
  const sealed = JSON.parse(String(row.envelope_json)) as { authorizationJson: string };
  const receiptId = String(row.receipt_id);
  // The stop is exempt from the preflight, so its own receipt is the unrelated append that meets the pending row.
  await (await f.call("/studio/v1/deployment/stop", "POST", undefined, {})).text();
  expect((await (await f.call("/studio/v1/deployment/stop")).json()).stopped).toMatchObject({ at: expect.any(String) });
  expect(f.db.prepare(`SELECT quarantine FROM ${outbox} WHERE run_id = ?`).get(id)).toEqual({ quarantine: null });
  busy.on = false;
  await replay(f, id, key, receiptId);
  expect(auditRows(f.audit, receiptId)).toEqual([{ authorization_json: sealed.authorizationJson, recorded_at: JSON.parse(sealed.authorizationJson).metadata.studioReceipt.at }]);
  expect(f.db.prepare(`SELECT * FROM ${outbox}`).all()).toEqual([]);
  expect((await (await f.call("/studio/v1/receipts/verify", "POST")).json())).toMatchObject({ ok: true });
});

it("classifies an audit constraint outage the same on the after-effect and strict paths", async () => {
  const f = await fixture(), id = await f.run(), key = "constraint-outage";
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(() => { warnings.mockRestore(); });
  blockAudit(f.audit, id);
  await (await f.del(id, key)).text();
  const receiptId = String(f.db.prepare(`SELECT receipt_id FROM ${outbox} WHERE run_id = ?`).get(id)!.receipt_id);
  const quarantine = () => f.db.prepare(`SELECT quarantine FROM ${outbox} WHERE run_id = ?`).get(id);
  // Strict path: the preflight of an ordinary write.
  const rename = await f.call(`/studio/v1/threads/${f.threadId}`, "PATCH", "rename-during-outage", { name: "outage" });
  expect(rename.ok).toBe(false);
  await rename.text();
  expect(quarantine()).toEqual({ quarantine: null });
  // After-effect path: an exempt write's own receipt append.
  await (await f.call("/studio/v1/deployment/stop", "POST", undefined, {})).text();
  expect(quarantine()).toEqual({ quarantine: null });
  f.audit.exec("DROP INDEX fixture_audit_unavailable");
  await replay(f, id, key, receiptId);
  expect(auditRows(f.audit, receiptId)).toHaveLength(1);
});

/** The main deployment receipts (late-execution cancellations name a run). */
async function receipts(f: Server, query = ""): Promise<StudioReceipt[]> {
  return (await (await f.call(`/studio/v1/receipts${query}`)).json()).receipts;
}
async function deploymentReceipts(f: Server, action: "deployment.stop" | "deployment.resume") {
  return (await receipts(f)).filter((receipt) => receipt.action === action && receipt.runId === null);
}
async function cancelReceipts(f: Server, runId: string) {
  return (await receipts(f, `?runId=${encodeURIComponent(runId)}`)).filter((receipt) => receipt.action === "run.cancel");
}

it("refuses cancel, bulk cancel, rollback and resume before any effect while a sealed deletion is undeliverable", async () => {
  const f = await fixture(), doomed = await f.run();
  const waiting = await f.api.run({ entry: "review-gate", input }), other = await f.api.run({ entry: "review-gate", input });
  await vi.waitFor(async () => expect((await f.api.getRun(waiting.id)).status).toBe("waiting"));
  await vi.waitFor(async () => expect((await f.api.getRun(other.id)).status).toBe("waiting"));
  blockAudit(f.audit, doomed);
  await (await f.del(doomed, "undeliverable")).text();
  expect(f.db.prepare(`SELECT quarantine FROM ${outbox} WHERE run_id = ?`).get(doomed)).toEqual({ quarantine: null });
  const runPath = (id: string) => `/studio/v1/runs/${encodeURIComponent(id)}`;

  // N1/N2: no cancel commits while its receipt cannot be written; a rollback deletes nothing.
  for (const [route, body] of [[`${runPath(waiting.id)}/cancel`, undefined], [`${runPath(waiting.id)}/cancel?action=rollback`, undefined],
    ["/studio/v1/runs/cancel", { runIds: [waiting.id, other.id] }]] as const) {
    const refused = await f.call(route, "POST", undefined, body);
    expect([route, refused.status]).toEqual([route, 500]);
    await refused.text();
  }
  for (const id of [waiting.id, other.id]) {
    expect((await f.api.getRun(id)).status).toBe("waiting");
    expect(await f.store.runs.get(id)).toBeDefined();
  }

  // N3/N4: the emergency stop takes effect (its receipt is owed); resume is refused before it persists anything.
  const stop = await f.call("/studio/v1/deployment/stop", "POST", undefined, { by: "operator" });
  expect(stop.status).toBe(500);
  await stop.text();
  const resume = await f.call("/studio/v1/deployment/resume", "POST", undefined, { by: "operator" });
  expect(resume.status).toBe(500);
  await resume.text();
  expect((await (await f.call("/studio/v1/deployment/stop")).json()).stopped).toMatchObject({ at: expect.any(String) });

  // The outage clears: the deletion's receipt is delivered first, then each control succeeds once with one receipt.
  f.audit.exec("DROP INDEX fixture_audit_unavailable");
  const cancel = await f.call(`${runPath(waiting.id)}/cancel`, "POST");
  expect(cancel.status).toBe(200);
  await cancel.text();
  expect((await f.api.getRun(waiting.id)).status).toBe("cancelled");
  expect(await cancelReceipts(f, waiting.id)).toHaveLength(1);
  const bulk = await f.call("/studio/v1/runs/cancel", "POST", undefined, { runIds: [other.id] });
  expect(bulk.status).toBe(200);
  expect(await bulk.json()).toEqual({ cancelled: [other.id], skipped: [], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
  expect(await cancelReceipts(f, other.id)).toHaveLength(1);
  expect(await deploymentReceipts(f, "deployment.stop")).toEqual([]);
  // A later stop writes the owed deployment.stop receipt, once; a third stop writes nothing.
  for (let i = 0; i < 2; i++) {
    const again = await f.call("/studio/v1/deployment/stop", "POST", undefined, { by: "operator" });
    expect(again.status).toBe(200);
    await again.text();
    expect(await deploymentReceipts(f, "deployment.stop")).toEqual([expect.objectContaining({ operationId: "stopDeployment" })]);
  }
  const resumed = await f.call("/studio/v1/deployment/resume", "POST", undefined, { by: "operator" });
  expect(resumed.status).toBe(200);
  await resumed.text();
  expect((await (await f.call("/studio/v1/deployment/stop")).json()).stopped).toBeNull();
  expect(await deploymentReceipts(f, "deployment.resume")).toHaveLength(1);
  expect(await deploymentReceipts(f, "deployment.stop")).toHaveLength(1);
  expect(f.db.prepare(`SELECT * FROM ${outbox}`).all()).toEqual([]);
  expect((await (await f.call("/studio/v1/receipts/verify", "POST")).json())).toMatchObject({ ok: true });
});

it("resume writes a stop's owed receipt before its own", async () => {
  const f = await fixture(), doomed = await f.run();
  blockAudit(f.audit, doomed);
  await (await f.del(doomed, "owed-before-resume")).text();
  expect((await f.call("/studio/v1/deployment/stop", "POST", undefined, { by: "operator" })).status).toBe(500);
  f.audit.exec("DROP INDEX fixture_audit_unavailable");
  const resumed = await f.call("/studio/v1/deployment/resume", "POST", undefined, { by: "operator" });
  expect(resumed.status).toBe(200);
  await resumed.text();
  const [resume] = await deploymentReceipts(f, "deployment.resume"), [stop] = await deploymentReceipts(f, "deployment.stop");
  expect(stop).toMatchObject({ operationId: "stopDeployment" });
  expect(resume!.seq).toBeGreaterThan(stop!.seq);
});
