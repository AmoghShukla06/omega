// Public run share links (studio-run-share/1) over a real Studio server: create, status, list, revoke, the one
// unauthenticated read, the single 404, and the guards. Deterministic fixture runs; no model is involved.
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER as R } from "@omega/core";
import { parseStudioRunShareCreated, parseStudioRunShareList, parseStudioRunShareRevoked, parseStudioRunShareStatus, STUDIO_RECEIPT_HEADER, StudioClient, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import { withStudioWriteReceipts } from "../receipts/write-receipts.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(mode?: "serve") {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-run-share-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, ...(mode === undefined ? {} : { identity: { mode } }) });
  cleanups.push(async () => { await server.close(); store.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = (method: string, route: string, body?: unknown, actor?: string, extra: Record<string, string> = {}) => fetch(server.url + route, withStudioToken(server.token, {
    method, headers: { ...extra, ...(actor === undefined ? {} : { "x-omega-actor": actor }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  // The public read carries no Studio token and no actor: a bare request.
  const pub = (token: string) => fetch(`${server.url}/studio/v1/shared/${token}`);
  const run = mode === "serve"
    ? await (await call("POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" } }, undefined,
      { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) })).json() as { id: string }
    : await api.run({ entry: "router", input: { question: "Which lane?" } });
  return { store, server, api, call, pub, run, root: `/studio/v1/runs/${encodeURIComponent(run.id)}/share` };
}
type F = Awaited<ReturnType<typeof start>>;
async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } });
}
async function share(f: F, body: unknown = {}, query = "", actor?: string, extra: Record<string, string> = {}) {
  const response = await f.call("POST", `${f.root}${query}`, body, actor, extra);
  expect(response.status).toBe(201);
  return parseStudioRunShareCreated(await response.json()).share;
}

describe("run share: create", () => {
  it("answers 201 {protocol, share} with a 256-bit token, a url that is the API path, a 30 day expiry and a receipt that never holds the token", async () => {
    const f = await start();
    const response = await f.call("POST", f.root, {});
    expect(response.status).toBe(201);
    const body = await response.json() as { protocol: string; share: Record<string, unknown> };
    expect(Object.keys(body).sort()).toEqual(["protocol", "share"]);
    expect(body.protocol).toBe("studio-run-share/1");
    const issued = parseStudioRunShareCreated(body).share;
    expect(Object.keys(issued).sort()).toEqual(["actor", "createdAt", "expiresAt", "id", "runId", "token", "url"]);
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(issued.url).toBe(`/studio/v1/shared/${issued.token}`);
    expect(issued).toMatchObject({ runId: f.run.id, actor: "local" });
    const days = (Date.parse(issued.expiresAt) - Date.parse(issued.createdAt)) / 86_400_000;
    expect(days).toBeCloseTo(30, 3);
    const receipt = response.headers.get(STUDIO_RECEIPT_HEADER);
    expect(receipt).toBeTruthy();
    const receipts = await (await f.call("GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain(receipt!);
    expect(receipts).toContain('"operationId":"shareRun"');
    expect(receipts).toContain(f.run.id);
    expect(receipts).not.toContain(issued.token);
  }, 30_000);

  it("honours expiresInDays 1 to 90 and refuses anything else", async () => {
    const f = await start();
    const one = await share(f, { expiresInDays: 1 });
    expect((Date.parse(one.expiresAt) - Date.parse(one.createdAt)) / 86_400_000).toBeCloseTo(1, 3);
    const ninety = await share(f, { expiresInDays: 90 }, "?rotate=true");
    expect((Date.parse(ninety.expiresAt) - Date.parse(ninety.createdAt)) / 86_400_000).toBeCloseTo(90, 3);
    for (const body of [{ expiresInDays: 0 }, { expiresInDays: 91 }, { expiresInDays: 1.5 }, { expiresInDays: "7" }, { other: 1 }]) {
      await refusal(await f.call("POST", `${f.root}?rotate=true`, body), 400, "invalid_request");
    }
  }, 30_000);

  it("registers the writes with the receipt wrapper", () => {
    const routes = STUDIO_ROUTES.filter((route) => route.operationId === "shareRun" || route.operationId === "unshareRun");
    expect(routes).toHaveLength(2);
    for (const route of routes) expect(withStudioWriteReceipts([route])[0]!.handle).not.toBe(route.handle);
  });

  it("gives a second share of a run with a live share 409 share_exists, and rotate=true replaces it", async () => {
    const f = await start();
    const first = await share(f);
    await refusal(await f.call("POST", f.root, {}), 409, "share_exists");
    expect((await f.pub(first.token)).status).toBe(200);
    const second = await share(f, {}, "?rotate=true");
    expect(second.token).not.toBe(first.token);
    expect(second.id).not.toBe(first.id);
    expect((await f.pub(first.token)).status).toBe(404);
    expect((await f.pub(second.token)).status).toBe(200);
    const listed = parseStudioRunShareList(await (await f.call("GET", `/studio/v1/runs/${encodeURIComponent(f.run.id)}/shares`)).json());
    expect(listed.items.map((item) => item.id)).toEqual([second.id]);
  }, 30_000);

  it("refuses a run that has not finished with 409 run_not_terminal and stores nothing", async () => {
    const f = await start();
    const waiting = await f.api.run({ entry: "review-gate", input: { question: "wait" } });
    expect(["waiting", "paused", "running", "queued", "interrupted"]).toContain(waiting.status);
    const route = `/studio/v1/runs/${encodeURIComponent(waiting.id)}/share`;
    await refusal(await f.call("POST", route, {}), 409, "run_not_terminal");
    expect(parseStudioRunShareStatus(await (await f.call("GET", route)).json()).share).toBeNull();
  }, 30_000);

  it("returns not_found for an unknown run on every run operation", async () => {
    const f = await start();
    await refusal(await f.call("POST", "/studio/v1/runs/absent/share", {}), 404, "not_found");
    await refusal(await f.call("GET", "/studio/v1/runs/absent/share"), 404, "not_found");
    await refusal(await f.call("GET", "/studio/v1/runs/absent/shares"), 404, "not_found");
    await refusal(await f.call("DELETE", "/studio/v1/runs/absent/share"), 404, "not_found");
  }, 30_000);

  it("replays the same Idempotency-Key, refuses another body with 422 and creates one share", async () => {
    const f = await start();
    const key = { "idempotency-key": "share-key-1" };
    const first = await f.call("POST", f.root, { expiresInDays: 7 }, undefined, key);
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { protocol: string; share: Record<string, unknown> };
    const replay = await f.call("POST", f.root, { expiresInDays: 7 }, undefined, key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const replayed = await replay.json() as { protocol: string; share: Record<string, unknown> };
    expect(replayed).toEqual({ ...firstBody, share: { ...firstBody.share, token: null, url: null } });
    await refusal(await f.call("POST", f.root, { expiresInDays: 8 }, undefined, key), 422, "idempotency_conflict");
    expect(parseStudioRunShareList(await (await f.call("GET", `/studio/v1/runs/${encodeURIComponent(f.run.id)}/shares`)).json()).items).toHaveLength(1);
  }, 30_000);
});

describe("run share: the token is never kept for an idempotent replay", () => {
  const key = { "idempotency-key": "share-key-token" };
  async function keyed() {
    const f = await start();
    const logs: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => {
      const original = console[name];
      console[name] = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
      return () => { console[name] = original; };
    });
    cleanups.push(() => { for (const restore of spies) restore(); });
    const first = await f.call("POST", f.root, { expiresInDays: 7 }, undefined, key);
    expect(first.status).toBe(201);
    const issued = parseStudioRunShareCreated(await first.json()).share;
    return { f, logs, issued };
  }

  it("keeps no idempotency row, receipt or log line that holds the token or its /studio/v1/shared path", async () => {
    const { f, logs, issued } = await keyed();
    const tables = (f.store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const table of tables) {
      const rows = JSON.stringify(f.store.sqlite.prepare(`SELECT * FROM "${table}"`).all(), (_k, v) => (typeof v === "bigint" ? String(v) : v));
      expect(rows, table).not.toContain(issued.token);
      expect(rows, table).not.toContain(`/studio/v1/shared/${issued.token}`);
    }
    const stored = f.store.sqlite.prepare("SELECT status, body_json FROM studio_write_keys WHERE key = ?").get("share-key-token") as { status: number; body_json: string };
    expect(stored.status).toBe(201);
    const receipts = await (await f.call("GET", "/studio/v1/receipts")).text();
    expect(receipts).not.toContain(issued.token);
    expect(receipts).not.toContain(`/studio/v1/shared/${issued.token}`);
    expect(logs.join("\n")).not.toContain(issued.token);
  }, 30_000);

  it("answers a replay with the same status and a null token and url", async () => {
    const { f, issued } = await keyed();
    const replay = await f.call("POST", f.root, { expiresInDays: 7 }, undefined, key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const text = await replay.text();
    expect(text).not.toContain(issued.token);
    const body = JSON.parse(text) as { protocol: string; share: Record<string, unknown> };
    expect(body.share.token).toBeNull();
    expect(body.share.url).toBeNull();
    expect(body.share).toMatchObject({ id: issued.id, runId: f.run.id, expiresAt: issued.expiresAt, createdAt: issued.createdAt, actor: issued.actor });
  }, 30_000);

  it("still gives the first answer its token and url, once", async () => {
    const { f, issued } = await keyed();
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(issued.url).toBe(`/studio/v1/shared/${issued.token}`);
    expect((await f.pub(issued.token)).status).toBe(200);
  }, 30_000);
});

describe("run share: status, list and revoke never show the token", () => {
  it("reads share null before a share, then the share without token and with url null", async () => {
    const f = await start();
    expect(await (await f.call("GET", f.root)).json()).toEqual({ protocol: "studio-run-share/1", share: null });
    const issued = await share(f);
    const text = await (await f.call("GET", f.root)).text();
    expect(text).not.toContain(issued.token);
    const status = parseStudioRunShareStatus(JSON.parse(text));
    expect(status.share).toEqual({ id: issued.id, runId: f.run.id, url: null, expiresAt: issued.expiresAt, createdAt: issued.createdAt, actor: issued.actor });
    expect(Object.hasOwn(JSON.parse(text).share, "token")).toBe(false);
  }, 30_000);

  it("lists active shares newest first, pages with an opaque cursor and omits tokens", async () => {
    const f = await start();
    const ids: string[] = [];
    const tokens: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const issued = await share(f, {}, "?rotate=true");
      ids.push(issued.id); tokens.push(issued.token);
    }
    // Rotation revokes the earlier ones: only the newest is active.
    const list = `/studio/v1/runs/${encodeURIComponent(f.run.id)}/shares`;
    const body = await (await f.call("GET", list)).text();
    for (const token of tokens) expect(body).not.toContain(token);
    expect(parseStudioRunShareList(JSON.parse(body))).toEqual({ protocol: "studio-run-share/1", items: [expect.objectContaining({ id: ids[2], url: null })], nextCursor: null });
    for (const query of ["?limit=0", "?limit=201", "?limit=x", "?cursor="]) await refusal(await f.call("GET", `${list}${query}`), 400, "invalid_request");
    expect((await f.call("GET", `${list}?limit=200`)).status).toBe(200);
  }, 30_000);

  it("unshare answers {protocol, runId, revoked: true} with a receipt and the link stops at once", async () => {
    const f = await start();
    const issued = await share(f);
    expect((await f.pub(issued.token)).status).toBe(200);
    const response = await f.call("DELETE", f.root);
    expect(response.status).toBe(200);
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeTruthy();
    expect(parseStudioRunShareRevoked(await response.json())).toEqual({ protocol: "studio-run-share/1", runId: f.run.id, revoked: true });
    expect((await f.pub(issued.token)).status).toBe(404);
    const receipts = await (await f.call("GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain('"operationId":"unshareRun"');
    expect(receipts).not.toContain(issued.token);
    expect(parseStudioRunShareStatus(await (await f.call("GET", f.root)).json()).share).toBeNull();
    await refusal(await f.call("DELETE", f.root), 404, "not_found");
    // A revoked run can be shared again without rotate.
    expect((await f.call("POST", f.root, {})).status).toBe(201);
  }, 30_000);
});

describe("run share: the public read", () => {
  it("serves {protocol, run, sharedAt, expiresAt} with no token and no actor, with the privacy headers", async () => {
    const f = await start();
    const issued = await share(f);
    const response = await f.pub(issued.token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await response.json() as { protocol: string; run: unknown; sharedAt: string; expiresAt: string };
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "protocol", "run", "sharedAt"]);
    expect(body).toMatchObject({ protocol: "studio-run-share/1", sharedAt: issued.createdAt, expiresAt: issued.expiresAt });
    // The run is the trace-tree answer, not a hand-built shape.
    const tree = await (await f.call("GET", `/studio/v1/runs/${encodeURIComponent(f.run.id)}/trace-tree`)).json() as { run?: { id?: string } };
    // The public tree is the trace tree without the run's id.
    expect(Object.hasOwn(body.run as object, "runId")).toBe(false);
    expect(Object.keys(body.run as object).sort()).toEqual(Object.keys(tree).filter((key) => key !== "runId").sort());
  }, 30_000);

  it("is the only route that answers without the Studio token", async () => {
    const f = await start();
    const issued = await share(f);
    for (const route of [f.root, `${f.root}s`, `/studio/v1/runs/${encodeURIComponent(f.run.id)}/trace-tree`, "/studio/v1/info"]) {
      expect((await fetch(f.server.url + route)).status).toBe(401);
    }
    expect((await fetch(`${f.server.url}/studio/v1/shared/${issued.token}`)).status).toBe(200);
  }, 30_000);

  it("answers one byte-identical 404 for unknown, malformed, revoked and expired tokens", async () => {
    const f = await start();
    const revoked = await share(f);
    await f.call("DELETE", f.root);
    const live = await share(f);
    f.store.sqlite.prepare("UPDATE studio_run_shares SET expires_at = ? WHERE token_sha256 = ?")
      .run("2000-01-01T00:00:00.000Z", createHash("sha256").update(live.token).digest("hex"));
    const unknown = "Z".repeat(43);
    const answers = await Promise.all([unknown, "short", revoked.token, live.token, "%00"].map(async (token) => {
      const response = await f.pub(token);
      return { status: response.status, headers: Object.fromEntries(["cache-control", "content-type", "referrer-policy", "x-robots-tag", "x-content-type-options"].map((name) => [name, response.headers.get(name)])), body: await response.text() };
    }));
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]!.status).toBe(404);
    expect(answers[0]!.headers["cache-control"]).toBe("no-store");
    expect(answers[0]!.body).not.toContain(unknown);
  }, 30_000);

  it("serves a snapshot frozen at creation and counts each read", async () => {
    const f = await start();
    const issued = await share(f);
    const first = await (await f.pub(issued.token)).text();
    await f.api.addRunFeedback(f.run.id, { key: "thumbs", value: true });
    expect(await (await f.pub(issued.token)).text()).toBe(first);
    const row = f.store.sqlite.prepare("SELECT access_count FROM studio_run_shares WHERE id = ?").get(issued.id) as { access_count: number };
    expect(row.access_count).toBe(2);
    await f.pub("Z".repeat(43));
    expect((f.store.sqlite.prepare("SELECT SUM(access_count) AS n FROM studio_run_shares").get() as { n: number }).n).toBe(2);
  }, 30_000);

  it("fails closed with the same 404 when the redactor throws", async () => {
    const f = await start();
    const issued = await share(f);
    f.store.sqlite.prepare("UPDATE studio_run_shares SET snapshot = ? WHERE id = ?").run("{not json", issued.id);
    const bad = await f.pub(issued.token);
    const unknown = await f.pub("Z".repeat(43));
    expect(bad.status).toBe(404);
    expect(await bad.text()).toBe(await unknown.text());
  }, 30_000);
});

describe("run share: a secret name masks every string below it on the public read", () => {
  it("serves a stored snapshot with nested secrets masked and its shape kept", async () => {
    const f = await start();
    const issued = await share(f);
    const key = "fake-unprefixed-value";
    f.store.sqlite.prepare("UPDATE studio_run_shares SET snapshot = ? WHERE id = ?")
      .run(JSON.stringify({ apiKeys: [key], token: { value: key, inner: [{ deep: key }] }, privateKey: key, note: "kept" }), issued.id);
    const response = await f.pub(issued.token);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(key);
    expect((JSON.parse(text) as { run: unknown }).run)
      .toEqual({ apiKeys: [R], token: { value: R, inner: [{ deep: R }] }, privateKey: R, note: "kept" });
  }, 30_000);
});

describe("run share: storage", () => {
  it("creates studio_run_shares in the schema setup and keeps only the SHA-256 of the token", async () => {
    const f = await start();
    const columns = (f.store.sqlite.prepare("PRAGMA table_info(studio_run_shares)").all() as Array<{ name: string }>).map((column) => column.name).sort();
    expect(columns).toEqual(["access_count", "actor", "created_at", "expires_at", "id", "revoked_at", "run_id", "snapshot", "thread_id", "token_sha256"]);
    const issued = await share(f);
    const rows = f.store.sqlite.prepare("SELECT * FROM studio_run_shares").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: issued.id, run_id: f.run.id, token_sha256: createHash("sha256").update(issued.token).digest("hex"), access_count: 0, revoked_at: null });
    expect(JSON.stringify(rows)).not.toContain(issued.token);
    expect(f.store.sqlite.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()).toMatchObject({ value: "1" });
  }, 30_000);

  it("revokes the shares at once when the run is deleted", async () => {
    const f = await start();
    const issued = await share(f);
    expect((await f.call("DELETE", `/studio/v1/runs/${encodeURIComponent(f.run.id)}`)).status).toBe(200);
    expect((await f.pub(issued.token)).status).toBe(404);
    expect(f.store.sqlite.prepare("SELECT id FROM studio_run_shares WHERE revoked_at IS NULL").all()).toEqual([]);
  }, 30_000);
});

describe("run share: omega serve identity", () => {
  it("refuses a write that names no identified caller with 403 actor_required and stores nothing", async () => {
    const f = await start("serve");
    for (const actor of [undefined, "user", "local", "dispatch.v1.not-base64-json", ""]) await refusal(await f.call("POST", f.root, {}, actor), 403, "actor_required");
    expect(parseStudioRunShareStatus(await (await f.call("GET", f.root, undefined, "user:alice")).json()).share).toBeNull();
    const issued = await share(f, {}, "", "user:alice");
    expect(issued.actor).toBe("user:alice");
    for (const actor of [undefined, "user", "local", ""]) await refusal(await f.call("DELETE", f.root, undefined, actor), 403, "actor_required");
    expect((await f.pub(issued.token)).status).toBe(200);
  }, 30_000);

  it("lets only the run's actor (or an owner or admin) share and revoke when no auth handlers are set", async () => {
    const f = await start("serve");
    const issued = await share(f, {}, "", "user:alice");
    await refusal(await f.call("DELETE", f.root, undefined, "user:bob"), 403, "share_not_permitted");
    await refusal(await f.call("POST", `${f.root}?rotate=true`, {}, "user:bob"), 403, "share_not_permitted");
    expect((await f.pub(issued.token)).status).toBe(200);
  }, 30_000);
});

describe("run share: the feature switch", () => {
  it("answers 404 on every share route and on the public read when OMEGA_SERVE_RUN_SHARE=off", async () => {
    const f = await start();
    const issued = await share(f);
    const before = process.env.OMEGA_SERVE_RUN_SHARE;
    process.env.OMEGA_SERVE_RUN_SHARE = "off";
    try {
      const unknownRoute = await f.call("GET", "/studio/v1/runs/absent/nothing-here");
      for (const [method, route] of [["POST", f.root], ["GET", f.root], ["GET", `${f.root}s`], ["DELETE", f.root]] as const) {
        const response = await f.call(method, route, method === "POST" ? {} : undefined);
        expect(response.status).toBe(404);
      }
      const off = await f.pub(issued.token);
      expect(off.status).toBe(404);
      expect(await off.text()).toBe(await (await f.pub("Z".repeat(43))).text());
      expect(unknownRoute.status).toBe(404);
    } finally {
      if (before === undefined) delete process.env.OMEGA_SERVE_RUN_SHARE; else process.env.OMEGA_SERVE_RUN_SHARE = before;
    }
  }, 30_000);
});

describe("run share: the url is the API path, never built from a request header", () => {
  const key = { "idempotency-key": "share-key-path" };
  const forged = { "x-omega-public-origin": "https://evil.example" };
  // fetch will not set Host, so a raw request names a Host the server did not bind.
  async function postWithHost(f: F, host: string, extra: Record<string, string> = {}, actor?: string) {
    const url = new URL(f.server.url);
    const body = JSON.stringify({});
    return await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({
        hostname: url.hostname, port: url.port, path: f.root, method: "POST",
        headers: { host, ...extra, ...(actor === undefined ? {} : { "x-omega-actor": actor }), authorization: `Bearer ${f.server.token}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }
      }, (res) => { const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") })); });
      req.on("error", reject); req.end(body);
    });
  }
  for (const mode of [undefined, "serve"] as const) {
    const label = mode ?? "dev";
    const actor = mode === undefined ? undefined : "user:alice";
    it(`${label}: the 201 url is exactly /studio/v1/shared/<token>: no scheme, no host`, async () => {
      const f = await start(mode);
      const issued = await share(f, {}, "", actor);
      expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      expect(issued.url).toBe(`/studio/v1/shared/${issued.token}`);
      expect(issued.url?.startsWith("/studio/v1/shared/")).toBe(true);
      expect(issued.url).not.toMatch(/^[a-z][a-z0-9+.-]*:|^\/\//i);
    }, 30_000);

    it(`${label}: a forged Host or x-omega-public-origin header does not change the url`, async () => {
      const f = await start(mode);
      // A Host the server does not know is refused; an alias of its own address is served, and must not be echoed.
      expect((await postWithHost(f, "evil.example:9", {}, actor)).status).toBe(403);
      const alias = `localhost:${new URL(f.server.url).port}`;
      const viaHost = await postWithHost(f, alias, {}, actor);
      expect(viaHost.status).toBe(201);
      const first = parseStudioRunShareCreated(JSON.parse(viaHost.body)).share;
      expect(first.url).toBe(`/studio/v1/shared/${first.token}`);
      expect(viaHost.body).not.toContain("localhost");
      const rotated = await f.call("POST", `${f.root}?rotate=true`, {}, actor, forged);
      expect(rotated.status).toBe(201);
      const text = await rotated.text();
      const second = parseStudioRunShareCreated(JSON.parse(text)).share;
      expect(second.url).toBe(`/studio/v1/shared/${second.token}`);
      expect(text).not.toContain("evil.example");
    }, 30_000);

    it(`${label}: GET on the url path serves the shared run`, async () => {
      const f = await start(mode);
      const issued = await share(f, {}, "", actor);
      const read = await fetch(f.server.url + (issued.url as string));
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ protocol: "studio-run-share/1", run: expect.anything() });
    }, 30_000);
  }

  it("an idempotent replay still answers with url null", async () => {
    const f = await start();
    expect((await f.call("POST", f.root, { expiresInDays: 7 }, undefined, key)).status).toBe(201);
    const replay = await f.call("POST", f.root, { expiresInDays: 7 }, undefined, key);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(parseStudioRunShareCreated(await replay.json()).share).toMatchObject({ url: null, token: null });
  }, 30_000);
});
