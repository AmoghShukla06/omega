// Real front, persisted thread metadata and Studio's run share routes: runs:share plus runs:read decide for a
// filter-scoped caller; the public read needs no token and no auth header, answers one 404 for every refusal, is
// rate limited, and never leaves the token anywhere. Deterministic seeded runs; no model is involved.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "e".repeat(43), at = new Date().toISOString();
// Seeded as just now: a terminal run older than the 30-day retention window is deleted when the store opens.
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

const RAW = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { runs: request => {
      const context = request.resourceContext;
      return context && context.kind === 'run' && context.state === 'linked' && context.metadata.owner === request.principal.id
        ? { allow: true } : { allow: false, status: 404, reason: 'Not found' };
    }, '*': () => ({ allow: true }) }
  };
`;
const FILTER = `
  import { applyLangGraphFilter } from ${JSON.stringify(new URL("./auth/langgraph-auth.js", import.meta.url).href)};
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { '*': request => applyLangGraphFilter(request, { allow: true, filter: { owner: request.principal.id } }) }
  };
`;
// A caller that may read runs but holds no runs:share: both decisions are needed.
const NO_SHARE = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { '*': request => request.resource === 'runs' && request.action === 'share' ? { allow: false, status: 403, reason: 'no' } : { allow: true } }
  };
`;

async function fixture(source: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-share-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), source);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  const workflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
  const progress = { steps: [], checkpoints: [], at };
  const runs: Array<[string, string, string, boolean]> = [
    ["thread-a", "alice", "run-a", true], ["thread-b", "bob", "run-b", true], ["thread-a", "alice", "run-a-live", false], ["thread-c", "alice", "run-c", true]
  ];
  const created = new Set<string>();
  for (const [thread, owner, run, finished] of runs) {
    // As the front stamps a thread it creates under serve: scoped lists (receipts, threads) admit only stamped owner keys.
    if (!created.has(thread)) seed.threads.create({ id: thread, entryId: "greet", name: thread, metadata: { owner, "omega:stamped": ["owner"] }, createdAt: at, updatedAt: at });
    created.add(thread);
    seed.threads.link({ runId: run, threadId: thread, entryId: "greet", createdAt: at });
    const attempt = { pid: process.pid, server: "seed", attempt: `${run}-1` };
    seed.index.start({
      id: run, workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: run, createdAt: at, startedAt: at,
      workflow, input: { input: "hi" }, steps: [], checkpoints: []
    }, attempt);
    if (finished) seed.index.settle(run, attempt, "succeeded", progress);
  }
  seed.close();
  const logs: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => { logs.push(String(chunk)); return original(chunk, ...rest); }) as never);
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (user: string | undefined, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${server.url}${route}`, {
    method, headers: { "content-type": "application/json", ...(user === undefined ? {} : { "x-fixture-user": user }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const shareRoute = (run: string, suffix = "") => `/studio/v1/runs/${run}/share${suffix}`;
  const create = async (user: string, run: string, query = "") => {
    const response = await call(user, "POST", shareRoute(run, query), {});
    expect(response.status).toBe(201);
    return ((await response.json()) as { share: { id: string; token: string; url: string; expiresAt: string } }).share;
  };
  // The public read: no Authorization, no user header, nothing.
  const pub = (token: string) => fetch(`${server.url}/studio/v1/shared/${token}`);
  const raw = async (response: Response) => ({ status: response.status, body: await response.text(), headers: Object.fromEntries(response.headers) });
  return { call, create, pub, raw, shareRoute, server, dir, storePath, logs };
}

describe.each([["a raw handler reading resourceContext", RAW], ["a LangGraph filter applied by applyLangGraphFilter", FILTER]])("%s", (_name, source) => {
  it("a user scoped to thread A gets 404 sharing, showing, listing and unsharing a run on thread B, and nothing is stored", async () => {
    const f = await fixture(source);
    const mine = await f.create("bob", "run-b");
    for (const [method, suffix] of [["POST", ""], ["GET", ""], ["GET", "s"], ["DELETE", ""]] as const) {
      const route = suffix === "s" ? "/studio/v1/runs/run-b/shares" : f.shareRoute("run-b");
      const denied = await f.call("alice", method, route, method === "POST" ? {} : undefined);
      expect(denied.status).toBe(404);
      expect(await denied.text()).not.toContain(mine.id);
    }
    // bob's link still stands: the denied DELETE and POST changed nothing.
    const status = await (await f.call("bob", "GET", f.shareRoute("run-b"))).json() as { share: { id: string } };
    expect(status.share.id).toBe(mine.id);
    expect((await f.pub(mine.token)).status).toBe(200);
  }, 60_000);

  it("a user shares, shows, lists and unshares a run of their own thread, and the url is the API path", async () => {
    const f = await fixture(source);
    const created = await f.create("alice", "run-a");
    expect(created.url).toBe(`/studio/v1/shared/${created.token}`);
    const status = await (await f.call("alice", "GET", f.shareRoute("run-a"))).json() as { protocol: string; share: Record<string, unknown> };
    expect(status.protocol).toBe("studio-run-share/1");
    expect(status.share).toMatchObject({ id: created.id, runId: "run-a", url: null });
    expect(status.share).not.toHaveProperty("token");
    const list = await (await f.call("alice", "GET", "/studio/v1/runs/run-a/shares")).json() as { items: Array<Record<string, unknown>>; nextCursor: null };
    expect(list.items.map((item) => item.id)).toEqual([created.id]);
    expect(JSON.stringify(list)).not.toContain(created.token);
    const revoked = await f.call("alice", "DELETE", f.shareRoute("run-a"));
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ protocol: "studio-run-share/1", runId: "run-a", revoked: true });
    expect((await f.pub(created.token)).status).toBe(404);
  }, 60_000);
});

describe("run share under omega serve", () => {
  it("a caller who may read a run but holds no runs:share gets 403 and nothing is stored", async () => {
    const f = await fixture(NO_SHARE);
    const denied = await f.call("alice", "POST", f.shareRoute("run-a"), {});
    expect(denied.status).toBe(403);
    await denied.text();
    const store = await StudioDevStore.open({ location: f.storePath });
    try { expect(store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_run_shares").get()).toEqual({ n: 0 }); } finally { store.close(); }
  }, 60_000);

  it("a run that has not finished answers 409 run_not_terminal", async () => {
    const f = await fixture(FILTER);
    const response = await f.call("alice", "POST", f.shareRoute("run-a-live"), {});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "run_not_terminal" } });
  }, 60_000);

  it("an unidentified caller gets 403 actor_required on every write and nothing is stored", async () => {
    const f = await fixture(FILTER);
    // Admitted by the serve token alone: it names no user, so the front's handlers refuse it first or Studio does.
    const post = await f.call(undefined, "POST", f.shareRoute("run-a"), {}, { authorization: `Bearer ${TOKEN}` });
    expect([401, 403]).toContain(post.status);
    await post.text();
    const del = await f.call(undefined, "DELETE", f.shareRoute("run-a"), undefined, { authorization: `Bearer ${TOKEN}` });
    expect([401, 403]).toContain(del.status);
    await del.text();
    const list = await (await f.call("alice", "GET", "/studio/v1/runs/run-a/shares")).json() as { items: unknown[] };
    expect(list.items).toEqual([]);
  }, 60_000);

  it("a second share is 409 share_exists, rotate=true replaces it and the old token stops", async () => {
    const f = await fixture(FILTER);
    const first = await f.create("alice", "run-a");
    const again = await f.call("alice", "POST", f.shareRoute("run-a"), {});
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "share_exists" } });
    const next = await f.create("alice", "run-a", "?rotate=true");
    expect(next.token).not.toBe(first.token);
    expect((await f.pub(first.token)).status).toBe(404);
    expect((await f.pub(next.token)).status).toBe(200);
  }, 60_000);
});

describe("the public read", () => {
  it("serves a frozen snapshot with no token and no auth header, with the security headers", async () => {
    const f = await fixture(FILTER);
    const created = await f.create("alice", "run-a", "");
    const response = await f.pub(created.token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await response.json() as { protocol: string; run: unknown; sharedAt: string; expiresAt: string };
    expect(body).toMatchObject({ protocol: "studio-run-share/1", expiresAt: created.expiresAt });
    expect(body.run).toBeTruthy();
    expect(typeof body.sharedAt).toBe("string");
    // The exemption is exact: the run's own read still needs a caller, and a share path with extra segments is not public.
    expect((await f.call(undefined, "GET", "/studio/v1/runs/run-a")).status).toBeGreaterThanOrEqual(401);
    expect((await f.call(undefined, "GET", `/studio/v1/shared/${created.token}/extra`)).status).toBeGreaterThanOrEqual(401);
    expect((await f.call(undefined, "POST", `/studio/v1/shared/${created.token}`, {})).status).not.toBe(200);
  }, 60_000);

  it("answers one byte-identical 404 for unknown, malformed, expired, revoked and refused tokens", async () => {
    const f = await fixture(FILTER);
    const revoked = await f.create("alice", "run-a");
    await f.call("alice", "DELETE", f.shareRoute("run-a"));
    const expired = await f.create("alice", "run-c");
    const store = await StudioDevStore.open({ location: f.storePath });
    store.sqlite.prepare("UPDATE studio_run_shares SET expires_at = ? WHERE id = ?").run("2026-01-02T00:00:00.000Z", expired.id);
    store.close();
    const live = await f.create("alice", "run-a");
    expect((await f.pub(live.token)).status).toBe(200);
    const unknown = await f.raw(await f.pub("A".repeat(43)));
    expect(unknown.status).toBe(404);
    const refusals = [revoked.token, expired.token, "short", "A".repeat(500), "%00%ff"];
    for (const token of refusals) {
      const got = await f.raw(await f.pub(token));
      expect(got.status).toBe(404);
      expect(got.body).toBe(unknown.body);
      for (const name of ["cache-control", "referrer-policy", "x-robots-tag", "x-content-type-options", "content-type", "content-length"]) expect(got.headers[name]).toBe(unknown.headers[name]);
    }
  }, 60_000);

  it("a refused token is also the same 404: a run the sharer could not read is never reachable through a token", async () => {
    const f = await fixture(FILTER);
    const denied = await f.call("alice", "POST", f.shareRoute("run-b"), {});
    expect(denied.status).toBe(404);
    const unknown = await f.raw(await f.pub("B".repeat(43)));
    expect(unknown.status).toBe(404);
  }, 60_000);

  it("gives a browser a readable page through the front, with its own CSP and no ids, and JSON to everything else", async () => {
    const f = await fixture(FILTER);
    const created = await f.create("alice", "run-a", "");
    const browser = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
    const page = await f.raw(await fetch(`${f.server.url}${created.url}`, { headers: browser }));
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toMatch(/^text\/html; charset=utf-8/);
    expect(page.headers["content-security-policy"]).toMatch(/default-src 'none'/);
    expect(page.headers["content-security-policy"]).not.toMatch(/script-src|unsafe-/);
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["x-robots-tag"]).toBe("noindex");
    expect(page.body).toMatch(/Shared on/);
    expect(page.body).not.toMatch(/run-a|thread-a|4bf92f3577b34da6a3ce929d0e0e4736|<script/);
    const json = await f.raw(await fetch(`${f.server.url}${created.url}`));
    expect(json.headers["content-type"]).toMatch(/^application\/json/);
    expect(json.body).not.toMatch(/"runId"|4bf92f3577b34da6a3ce929d0e0e4736/);
    const gone = await f.raw(await fetch(`${f.server.url}/studio/v1/shared/${"E".repeat(43)}`, { headers: browser }));
    expect(gone.status).toBe(404);
    expect(gone.body).toContain("This link has expired or was revoked");
  }, 60_000);

  it("tells a signed-in caller that sharing is turned off, as share_disabled, never route not found", async () => {
    const f = await fixture(FILTER);
    vi.stubEnv("OMEGA_SERVE_RUN_SHARE", "off");
    for (const [method, route, body] of [["POST", f.shareRoute("run-a"), {}], ["GET", f.shareRoute("run-a"), undefined]] as const) {
      const response = await f.call("alice", method, route, body);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "share_disabled", message: "Sharing is turned off on this server." } });
    }
  }, 60_000);

  it("answers the same 404 on every share route and the public read when switched off, then works again when on", async () => {
    const f = await fixture(FILTER);
    const created = await f.create("alice", "run-a");
    const unknownBefore = await f.raw(await f.pub("C".repeat(43)));
    vi.stubEnv("OMEGA_SERVE_RUN_SHARE", "off");
    const off = await f.raw(await f.pub(created.token));
    expect(off.status).toBe(404);
    expect(off.body).toBe(unknownBefore.body);
    for (const [method, route, body] of [
      ["POST", f.shareRoute("run-a"), {}], ["GET", f.shareRoute("run-a"), undefined], ["GET", "/studio/v1/runs/run-a/shares", undefined], ["DELETE", f.shareRoute("run-a"), undefined]
    ] as const) {
      const response = await f.call("alice", method, route, body);
      expect(response.status).toBe(404);
      await response.text();
    }
    vi.unstubAllEnvs();
    expect((await f.pub(created.token)).status).toBe(200);
  }, 60_000);

  it("rate limits per token and per source address with a 429 that carries no detail", async () => {
    const f = await fixture(FILTER);
    const created = await f.create("alice", "run-a");
    // The limiter counts per clock minute in the server's own process. All reads have to fall into one minute.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 50));
    let limited: Awaited<ReturnType<typeof f.raw>> | undefined;
    let served = 0;
    for (let i = 0; i < 80 && limited === undefined; i += 1) {
      const got = await f.raw(await f.pub(created.token));
      if (got.status === 429) limited = got; else { expect(got.status).toBe(200); served += 1; }
    }
    expect(limited).toBeDefined();
    expect(served).toBe(60);
    expect(limited!.body).not.toContain(created.token);
    expect(JSON.parse(limited!.body)).toEqual({ error: { code: "rate_limited", message: "Too many requests" } });
    // The token window is spent, a different token from the same source is still answered (404), until the source window is spent too.
    expect((await f.pub("D".repeat(43))).status).toBe(404);
    let sourceLimited = false;
    for (let i = 0; i < 130 && !sourceLimited; i += 1) {
      const token = Buffer.from(`token-${i}-`.padEnd(32, "x")).toString("base64url");
      const response = await f.pub(token);
      await response.text();
      sourceLimited = response.status === 429;
    }
    expect(sourceLimited).toBe(true);
  }, 120_000);
});

describe("what a share leaves behind", () => {
  it("never holds the token in a log, a receipt, the list, the status answer or the store files", async () => {
    const f = await fixture(FILTER);
    const created = await f.create("alice", "run-a");
    await f.pub(created.token);
    await f.call("alice", "GET", f.shareRoute("run-a"));
    const receipts = await (await f.call("alice", "GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain("shareRun");
    expect(receipts).not.toContain(created.token);
    const list = await (await f.call("alice", "GET", "/studio/v1/runs/run-a/shares")).text();
    expect(list).not.toContain(created.token);
    expect(f.logs.join("")).not.toContain(created.token);
    await f.call("alice", "DELETE", f.shareRoute("run-a"));
    expect(f.logs.join("")).not.toContain(created.token);
    for (const name of await readdir(f.dir)) {
      if (!/^runs\.sqlite/.test(name)) continue;
      expect((await readFile(path.join(f.dir, name))).includes(created.token)).toBe(false);
    }
  }, 60_000);

  // Erasing an Omega Agents transcript takes an agent entry this fixture does not hold: packages/studio/src/chat/omega-agent-erase.test.ts covers it.
  it("deleting a thread revokes its shares at once", async () => {
    const f = await fixture(FILTER);
    const created = await f.create("alice", "run-a");
    expect((await f.pub(created.token)).status).toBe(200);
    const deleted = await f.call("alice", "DELETE", "/studio/v1/threads/thread-a");
    expect(deleted.status).toBe(200);
    await deleted.text();
    expect((await f.pub(created.token)).status).toBe(404);
  }, 60_000);

  it("deleting the run revokes its share at once", async () => {
    const f = await fixture(FILTER);
    const created = await f.create("alice", "run-c");
    expect((await f.pub(created.token)).status).toBe(200);
    const deleted = await f.call("alice", "DELETE", "/studio/v1/runs/run-c");
    expect(deleted.status).toBe(200);
    await deleted.text();
    expect((await f.pub(created.token)).status).toBe(404);
  }, 60_000);
});
