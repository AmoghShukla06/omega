// `omega serve --memory-store <path>` serves the memory an `omega chat --memory-store <path>` wrote, over
// GET /studio/v1/memory/records, GET /studio/v1/memory/blocks and POST /studio/v1/memory/erase (a set erase with
// receipts). Deterministic fixture: synthetic chat-shaped records written to a sealed FileMemoryStore, real HTTP.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileMemoryStore, isSealedMemoryFile } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { serveCommand } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

interface Served { readonly base: string; readonly token: string; readonly lines: string[]; close(): Promise<void> }

/** One `omega serve` on a copy of the serve fixture, under the package's ignored .omega/. */
async function serve(name: string, extra: (project: string) => readonly string[], setup?: (project: string) => void | Promise<void>): Promise<Served> {
  const port = await freePort();
  const project = fileURLToPath(new URL(`../.omega/serve-memory-store-${name}-${port}`, import.meta.url));
  cpSync(FIXTURE, project, { recursive: true });
  await setup?.(project);
  const tokenFile = path.join(project, ".omega", "serve", "token");
  const lines: string[] = [];
  const stop = new AbortController();
  const running = serveCommand(["--project", project, "--port", String(port), "--store", path.join(project, ".omega", "runs.sqlite"),
    "--token-file", tokenFile, "--create-token-file", "--grace-ms", "0", ...extra(project)],
  { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
  const base = `http://127.0.0.1:${port}`;
  let health: Response | undefined;
  for (let attempt = 0; attempt < 300 && health?.status !== 200; attempt += 1) {
    health = await fetch(`${base}/health`).catch(() => undefined);
    if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (health?.status !== 200) throw new Error(`omega serve did not start:\n${lines.join("\n")}`);
  return {
    base, token: readFileSync(tokenFile, "utf8").trim(), lines,
    close: async () => { stop.abort(); await running; rmSync(project, { recursive: true, force: true }); }
  };
}

/** Chat-shaped records (the runtime's automatic turn writes and the chat's remembered facts) for two owners, and one block. */
async function seedChatMemory(file: string): Promise<void> {
  const store = new FileMemoryStore(file, { graph: true });
  const turn = (ownerId: string, sessionId: string, role: "user" | "assistant", content: string) => store.put({
    scope: "session", ownerId, workspaceId: "ws-demo", agentId: "omega-chat", sessionId, content, tags: ["conversation"], importance: 0.3,
    metadata: { runId: `run-${sessionId}-${role}`, turnRole: role }
  });
  const fact = (ownerId: string, sessionId: string, content: string) => store.put({
    scope: "session", ownerId, workspaceId: "ws-demo", agentId: "omega-chat", sessionId, kind: "semantic", content, tags: ["user-fact", "conversation"], importance: 0.8,
    metadata: { fact: { subject: "user", relation: "prefers", object: "tea" } }
  });
  await turn("owner-a", "sess-a1", "user", "Synthetic question one from owner A.");
  await turn("owner-a", "sess-a1", "assistant", "Synthetic answer one for owner A.");
  // The same remembered fact, stored once in each of owner A's two sessions: a set erase verifies both copies.
  await fact("owner-a", "sess-a1", "Owner A prefers synthetic tea.");
  await fact("owner-a", "sess-a2", "Owner A prefers synthetic tea.");
  await turn("owner-a", "sess-a2", "user", "Synthetic question two from owner A.");
  await turn("owner-b", "sess-b1", "user", "Synthetic question from owner B.");
  await turn("owner-b", "sess-b1", "assistant", "Synthetic answer for owner B.");
  await store.put({ scope: "workspace", workspaceId: "ws-other", content: "A synthetic note with no session.", tags: ["note"], importance: 0.5 });
  await store.createBlock({ label: "persona", content: "Synthetic persona block.", scope: "workspace", workspaceId: "ws-demo", limit: 200 });
}

interface WireRecord { readonly id: string; readonly scope: string; readonly sessionId?: string; readonly workspaceId?: string; readonly ownerId?: string;
  readonly kind: string; readonly content: string; readonly createdAt: string }

describe("omega serve --memory-store", () => {
  let served: Served;
  let memoryFile: string;
  beforeAll(async () => {
    // The chat wrote first (the demo's order): the server opens the file `omega chat --memory-store` wrote, with its keyfile.
    served = await serve("on", (project) => ["--memory-store", path.join(project, ".omega", "chat-memory.json")], async (project) => {
      memoryFile = path.join(project, ".omega", "chat-memory.json");
      await seedChatMemory(memoryFile);
    });
  }, 120_000);
  afterAll(async () => { await served?.close(); }, 60_000);
  const auth = () => ({ authorization: `Bearer ${served.token}` });
  const records = async (query = "") => {
    const response = await fetch(`${served.base}/studio/v1/memory/records${query}`, { headers: auth() });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json() as { records: WireRecord[] }).records;
  };

  it("RED-1160-SEALED: the chat store the server reads is sealed at rest", () => {
    expect(isSealedMemoryFile(readFileSync(memoryFile, "utf8"))).toBe(true);
  });

  it("RED-1160-RECORDS: lists every record newest first with sessionId and kind, and filters by workspaceId, ownerId, sessionId and scope", async () => {
    const all = await records();
    expect(all).toHaveLength(8);
    for (let index = 1; index < all.length; index += 1) expect(Date.parse(all[index - 1]!.createdAt)).toBeGreaterThanOrEqual(Date.parse(all[index]!.createdAt));
    expect(all.find((record) => record.content === "Synthetic question one from owner A.")).toMatchObject({
      scope: "session", sessionId: "sess-a1", workspaceId: "ws-demo", ownerId: "owner-a", kind: "user_turn"
    });
    expect(all.find((record) => record.content === "Synthetic answer one for owner A.")).toMatchObject({ kind: "assistant_reply", sessionId: "sess-a1" });
    expect(all.filter((record) => record.kind === "fact").map((record) => record.sessionId).sort()).toEqual(["sess-a1", "sess-a2"]);
    expect(all.find((record) => record.content === "A synthetic note with no session.")).toMatchObject({ kind: "other", scope: "workspace", workspaceId: "ws-other" });
    expect(Object.keys(all[0]!).sort()).toEqual(expect.arrayContaining(["content", "createdAt", "id", "kind", "scope"]));
    expect((await records("?workspaceId=ws-demo")).map((record) => record.workspaceId)).toEqual(Array(7).fill("ws-demo"));
    expect((await records("?ownerId=owner-b")).map((record) => record.content).sort()).toEqual(["Synthetic answer for owner B.", "Synthetic question from owner B."]);
    expect((await records("?sessionId=sess-a2")).map((record) => record.sessionId)).toEqual(["sess-a2", "sess-a2"]);
    expect((await records("?scope=workspace")).map((record) => record.content)).toEqual(["A synthetic note with no session."]);
    expect(await records("?ownerId=owner-a&limit=2")).toHaveLength(2);
    for (const bad of ["?limit=0", "?limit=501", "?limit=x", "?scope=planet"]) {
      const refused = await fetch(`${served.base}/studio/v1/memory/records${bad}`, { headers: auth() });
      expect(refused.status, bad).toBe(400);
    }
  });

  it("RED-1160-BLOCKS: lists the project's blocks with limit, length and version", async () => {
    const response = await fetch(`${served.base}/studio/v1/memory/blocks?workspaceId=ws-demo`, { headers: auth() });
    expect(response.status).toBe(200);
    const { blocks } = await response.json() as { blocks: Array<Record<string, unknown>> };
    expect(blocks).toEqual([{ id: expect.any(String), label: "persona", scope: "workspace", limit: 200, length: "Synthetic persona block.".length, version: 1,
      content: "Synthetic persona block." }]);
  });

  it("RED-1160-ERASE-AUTH: an erase without the bearer token is refused and erases nothing; an erase naming no selector is refused", async () => {
    const before = (await records()).length;
    const anonymous = await fetch(`${served.base}/studio/v1/memory/erase`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ownerId: "owner-a" }) });
    expect(anonymous.status).toBe(401);
    const empty = await fetch(`${served.base}/studio/v1/memory/erase`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: "{}" });
    expect(empty.status).toBe(400);
    const pathLike = await fetch(`${served.base}/studio/v1/memory/erase`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify({ ownerId: "owner-a", store: "/tmp/other.json" }) });
    expect(pathLike.status).toBe(400);
    expect(await records()).toHaveLength(before);
  });

  it("RED-1160-NO-ORACLE: an erase or read whose selection matches nothing answers the same neutral shape as one that matches", async () => {
    const erase = async (body: unknown) => {
      const response = await fetch(`${served.base}/studio/v1/memory/erase`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await erase({ ownerId: "owner-nobody" })).toEqual({ erased: 0, verified: 0, receipts: [] });
    expect(await erase({ sessionIds: ["sess-nobody"], workspaceId: "ws-nobody" })).toEqual({ erased: 0, verified: 0, receipts: [] });
    expect(await records("?ownerId=owner-nobody")).toEqual([]);
    expect(await records()).toHaveLength(8);
  });

  it("RED-1160-ERASE: a set erase for one owner answers receipts that all verify, both identical copies included; the other owner's records stay", async () => {
    const ownerA = (await records("?ownerId=owner-a")).map((record) => record.id).sort();
    expect(ownerA).toHaveLength(5);
    const response = await fetch(`${served.base}/studio/v1/memory/erase`, { method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify({ ownerId: "owner-a" }) });
    expect(response.status, await response.clone().text()).toBe(200);
    const erased = await response.json() as { erased: number; verified: number; receipts: Array<Record<string, unknown>> };
    expect(erased.erased).toBe(5);
    expect(erased.verified).toBe(5);
    expect(erased.receipts.map((receipt) => receipt.recordId).sort()).toEqual(ownerA);
    expect(erased.receipts.every((receipt) => receipt.verified === true && receipt.deleted === true)).toBe(true);
    expect(JSON.stringify(erased)).not.toContain("synthetic tea");
    expect(await records("?ownerId=owner-a")).toEqual([]);
    expect((await records("?ownerId=owner-b")).map((record) => record.content).sort()).toEqual(["Synthetic answer for owner B.", "Synthetic question from owner B."]);
    // The chat's own store file agrees: owner A is gone, owner B is there.
    const reopened = await new FileMemoryStore(memoryFile, { graph: true }).list();
    expect(reopened.filter((record) => record.ownerId === "owner-a")).toEqual([]);
    expect(reopened.filter((record) => record.ownerId === "owner-b")).toHaveLength(2);
  });
});

describe("omega serve without --memory-store", () => {
  let served: Served;
  beforeAll(async () => { served = await serve("off", () => []); }, 120_000);
  afterAll(async () => { await served?.close(); }, 60_000);

  it("RED-1160-NOT-CONFIGURED: the project memory routes answer 404 memory_store_not_configured", async () => {
    const headers = { authorization: `Bearer ${served.token}`, "content-type": "application/json" };
    for (const [method, route, body] of [["GET", "/studio/v1/memory/records", undefined], ["GET", "/studio/v1/memory/blocks", undefined],
      ["POST", "/studio/v1/memory/erase", JSON.stringify({ ownerId: "owner-a" })]] as const) {
      const response = await fetch(`${served.base}${route}`, { method, headers, ...(body === undefined ? {} : { body }) });
      expect(response.status, route).toBe(404);
      expect(((await response.json()) as { error: { code: string } }).error.code, route).toBe("memory_store_not_configured");
    }
  });
});

describe("omega serve --memory-store with project authentication", () => {
  let served: Served;
  let memoryFile: string;
  beforeAll(async () => {
    served = await serve("auth", (project) => ["--memory-store", path.join(project, ".omega", "chat-memory.json")], async (project) => {
      memoryFile = path.join(project, ".omega", "chat-memory.json");
      await seedChatMemory(memoryFile);
      const manifest = JSON.parse(readFileSync(path.join(project, "omega.studio.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(path.join(project, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
      writeFileSync(path.join(project, "auth.mjs"), [
        "export const auth = {",
        "  authenticate: ({ headers }) => headers['x-omega-project-authorization'] === 'Bearer synthetic-app-user' ? { kind: 'user', id: 'app-user' } : null,",
        "  auth: { '*': () => ({ allow: true }) }",
        "};"
      ].join("\n"));
    });
  }, 120_000);
  afterAll(async () => { await served?.close(); }, 60_000);

  it("RED-1160-OPERATOR-ONLY: an app user is refused 403 on the erase and on both reads, and the store keeps every record", async () => {
    const headers = { authorization: `Bearer ${served.token}`, "x-omega-project-authorization": "Bearer synthetic-app-user", "content-type": "application/json" };
    for (const [method, route, body] of [["POST", "/studio/v1/memory/erase", JSON.stringify({ ownerId: "owner-a" })],
      ["GET", "/studio/v1/memory/records", undefined], ["GET", "/studio/v1/memory/blocks", undefined]] as const) {
      const response = await fetch(`${served.base}${route}`, { method, headers, ...(body === undefined ? {} : { body }) });
      expect(response.status, route).toBe(403);
    }
    expect(await new FileMemoryStore(memoryFile, { graph: true }).list()).toHaveLength(8);
  });

  it("RED-1160-NO-ORACLE-REFUSAL: a refused caller gets byte-identical refusals whether the selected owner, workspace or session has records or none", async () => {
    const headers = { authorization: `Bearer ${served.token}`, "x-omega-project-authorization": "Bearer synthetic-app-user", "content-type": "application/json" };
    const answer = async (method: "GET" | "POST", route: string, body?: unknown) => {
      const response = await fetch(`${served.base}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return `${response.status} ${await response.text()}`;
    };
    const pairs: Array<readonly [string, string]> = [
      [await answer("POST", "/studio/v1/memory/erase", { ownerId: "owner-a" }), await answer("POST", "/studio/v1/memory/erase", { ownerId: "owner-nobody" })],
      [await answer("POST", "/studio/v1/memory/erase", { workspaceId: "ws-demo" }), await answer("POST", "/studio/v1/memory/erase", { workspaceId: "ws-nobody" })],
      [await answer("POST", "/studio/v1/memory/erase", { sessionIds: ["sess-a1"] }), await answer("POST", "/studio/v1/memory/erase", { sessionIds: ["sess-nobody"] })],
      [await answer("GET", "/studio/v1/memory/records?ownerId=owner-a"), await answer("GET", "/studio/v1/memory/records?ownerId=owner-nobody")],
      [await answer("GET", "/studio/v1/memory/blocks?workspaceId=ws-demo"), await answer("GET", "/studio/v1/memory/blocks?workspaceId=ws-nobody")]
    ];
    for (const [existing, absent] of pairs) {
      expect(existing.startsWith("403 ")).toBe(true);
      expect(existing).toBe(absent);
      expect(existing).not.toContain("owner-a");
    }
    expect(await new FileMemoryStore(memoryFile, { graph: true }).list()).toHaveLength(8);
  });
});

describe("omega serve --memory-store with a clear-text file in a folder that is not trusted", () => {
  it("serves its records, erases nothing and says why, and leaves the file as it is", async () => {
    let file = "";
    let plain = "";
    let said = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((text) => { said += String(text); return true; });
    const read = await serve("read-only", (project) => ["--memory-store", path.join(project, ".omega", "chat-memory.json")], async (project) => {
      file = path.join(project, ".omega", "chat-memory.json");
      await new FileMemoryStore(file, { encryption: false, readLog: false }).put({ scope: "workspace", workspaceId: "ws", content: "A synthetic note.", tags: [], importance: 0.5 });
      plain = readFileSync(file, "utf8");
    });
    try {
      const headers = { authorization: `Bearer ${read.token}`, "content-type": "application/json" };
      const listed = await fetch(`${read.base}/studio/v1/memory/records`, { headers });
      expect(listed.status).toBe(200);
      expect((await listed.json() as { records: WireRecord[] }).records.map((record) => record.content)).toEqual(["A synthetic note."]);
      const erase = await fetch(`${read.base}/studio/v1/memory/erase`, { method: "POST", headers, body: JSON.stringify({ workspaceId: "ws" }) });
      expect(erase.status).toBe(503);
      expect(await erase.text()).toContain("only reads the project memory file. Nothing was erased");
      expect(readFileSync(file, "utf8")).toBe(plain);
      expect(said).toContain("Its memory is read, but nothing new is saved in it.");
    } finally {
      spy.mockRestore();
      await read.close();
    }
  }, 120_000);
});
