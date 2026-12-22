// the project memory routes in the document (openapi-memory-project.ts), the typed client and the shape suite's
// pass agree with the DTOs of src/memory-project.ts. Deterministic fixtures: synthetic records, a stubbed fetch and call.
import { describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioClientOptions } from "../client/client.js";
import type {
  StudioProjectMemoryBlocks, StudioProjectMemoryErase, StudioProjectMemoryErased, StudioProjectMemoryRecords
} from "../memory-project.js";
import { validateStudioJsonSchema } from "./json-schema.js";
import { STUDIO_MEMORY_PROJECT_OPERATIONS } from "./openapi-memory-project.js";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";
import { STUDIO_MEMORY_PROJECT_SHAPE_SKIPPED_STATUSES, exerciseProjectMemory } from "./shape-memory-project.js";
import type { StudioShapeCall } from "./shape-runs.js";
import { checkResponse } from "./shape-suite.js";

const document = studioOpenApiDocument();
const valid = (name: string, value: object) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);
const records: StudioProjectMemoryRecords = { records: [
  { id: "mem_2", scope: "session", sessionId: "sess-a1", workspaceId: "ws-demo", ownerId: "owner-a", kind: "assistant_reply",
    content: "Synthetic answer.", createdAt: "2026-11-29T12:00:01.000Z" },
  { id: "mem_1", scope: "workspace", workspaceId: "ws-other", kind: "other", content: "A synthetic note.", createdAt: "2026-11-29T12:00:00.000Z" }
] };
const blocks: StudioProjectMemoryBlocks = { blocks: [
  { id: "blk_1", label: "persona", scope: "workspace", limit: 200, length: 24, version: 1, content: "Synthetic persona block." }
] };
const erased: StudioProjectMemoryErased = { erased: 1, verified: 1, receipts: [{
  protocol: "omega-memory-deletion/v0", recordId: "mem_2", deletedAt: "2026-11-29T12:01:00.000Z", found: true, deleted: true,
  contentSha256: "a".repeat(64), scope: "session", cascadedLinkIds: [], danglingLinkIds: [], auditEntriesRedacted: 1,
  auditContentResidual: false, physicalResidual: false, tombstonesErased: 0, verified: true, setErase: true
}] };

describe("project memory operations", () => {
  it("declares the three routes with their statuses; the erase is keyed like createRunMemory", () => {
    const byId = Object.fromEntries(STUDIO_OPERATIONS.map((operation) => [operation.operationId, operation]));
    expect(STUDIO_MEMORY_PROJECT_OPERATIONS.map((operation) => `${operation.method} ${operation.path} ${operation.operationId}`)).toEqual([
      "get /studio/v1/memory/records listProjectMemoryRecords", "get /studio/v1/memory/blocks listProjectMemoryBlocks",
      "post /studio/v1/memory/erase eraseProjectMemory"
    ]);
    for (const operation of STUDIO_MEMORY_PROJECT_OPERATIONS) expect(byId[operation.operationId]).toBe(operation);
    expect(Object.keys(byId.listProjectMemoryRecords!.responses)).toEqual(["200", "400", "401", "403", "404", "503"]);
    expect(Object.keys(byId.listProjectMemoryBlocks!.responses)).toEqual(["200", "400", "401", "403", "404", "503"]);
    expect(Object.keys(byId.eraseProjectMemory!.responses)).toEqual(["200", "400", "401", "403", "404", "409", "422", "503"]);
    expect(byId.eraseProjectMemory!.requestBody).toBe("StudioProjectMemoryErase");
    expect(byId.eraseProjectMemory!.parameters.find((parameter) => parameter.name === "Idempotency-Key"))
      .toEqual(byId.createRunMemory!.parameters.find((parameter) => parameter.name === "Idempotency-Key"));
    expect(byId.listProjectMemoryRecords!.parameters.map((parameter) => parameter.name)).toEqual(["workspaceId", "ownerId", "sessionId", "scope", "limit"]);
    expect(byId.listProjectMemoryRecords!.parameters.find((parameter) => parameter.name === "limit")!.schema).toEqual({ type: "integer", minimum: 1, maximum: 500 });
  });

  it("the bodies of src/memory-project.ts validate; a stray field, a bad kind or an erase with no selector does not", () => {
    expect(valid("StudioProjectMemoryRecords", records)).toEqual([]);
    expect(valid("StudioProjectMemoryBlocks", blocks)).toEqual([]);
    expect(valid("StudioProjectMemoryErased", erased)).toEqual([]);
    expect(valid("StudioProjectMemoryErased", { erased: 0, verified: 0, receipts: [] })).toEqual([]);
    for (const body of [{ ownerId: "owner-a" }, { workspaceId: "ws-demo" }, { sessionIds: ["sess-a1", "sess-a2"] },
      { ownerId: "owner-a", workspaceId: "ws-demo", sessionIds: ["sess-a1"] }] satisfies StudioProjectMemoryErase[]) {
      expect(valid("StudioProjectMemoryErase", body), JSON.stringify(body)).toEqual([]);
    }
    for (const body of [{}, { ownerId: "owner-a", store: "/tmp/other.json" }, { ownerId: "" }, { sessionIds: [] }, { sessionIds: "sess-a1" }]) {
      expect(valid("StudioProjectMemoryErase", body), JSON.stringify(body)).not.toEqual([]);
    }
    expect(valid("StudioProjectMemoryRecords", { records: [{ ...records.records[0]!, kind: "tool_call" }] })).not.toEqual([]);
    expect(valid("StudioProjectMemoryRecords", { records: [{ ...records.records[0]!, tags: [] }] })).not.toEqual([]);
    expect(valid("StudioProjectMemoryBlocks", { blocks: [{ ...blocks.blocks[0]!, length: -1 }] })).not.toEqual([]);
    expect(valid("StudioProjectMemoryErased", { ...erased, receipts: [{ ...erased.receipts[0]!, content: "Synthetic answer." }] })).not.toEqual([]);
  });

  it("a corrected record carries supersededBy, the record that corrects it supersedes; no status field, ids are strings", () => {
    const corrected = { records: [
      { id: "mem_porto", scope: "user", workspaceId: "ws-demo", ownerId: "dana", kind: "fact", content: "Dana moved to Porto.",
        createdAt: "2026-11-29T12:00:01.000Z", supersedes: "mem_lisbon" },
      { id: "mem_lisbon", scope: "user", workspaceId: "ws-demo", ownerId: "dana", kind: "fact", content: "Dana lives in Lisbon.",
        createdAt: "2026-11-29T12:00:00.000Z", supersededBy: "mem_porto" }
    ] };
    expect(valid("StudioProjectMemoryRecords", corrected)).toEqual([]);
    expect(checkResponse(document, "get", "/studio/v1/memory/records", 200, "application/json", JSON.stringify(corrected)).ok).toBe(true);
    const [porto, lisbon] = corrected.records;
    expect(valid("StudioProjectMemoryRecords", { records: [{ ...lisbon, status: "replaced" }] })).not.toEqual([]);
    expect(valid("StudioProjectMemoryRecords", { records: [{ ...lisbon, supersededBy: 7 }] })).not.toEqual([]);
    expect(valid("StudioProjectMemoryRecords", { records: [{ ...porto, supersedes: ["mem_lisbon"] }] })).not.toEqual([]);
  });

  it("a live answer checks against the document: 200, and 404 memory_store_not_configured", () => {
    const notConfigured = JSON.stringify({ error: { code: "memory_store_not_configured", message: "No memory store is configured." } });
    expect(checkResponse(document, "get", "/studio/v1/memory/records?limit=2", 200, "application/json", JSON.stringify(records)).ok).toBe(true);
    expect(checkResponse(document, "get", "/studio/v1/memory/blocks", 200, "application/json", JSON.stringify(blocks)).ok).toBe(true);
    expect(checkResponse(document, "post", "/studio/v1/memory/erase", 200, "application/json", JSON.stringify(erased)).ok).toBe(true);
    for (const [method, url] of [["get", "/studio/v1/memory/records"], ["get", "/studio/v1/memory/blocks"], ["post", "/studio/v1/memory/erase"]] as const) {
      expect(checkResponse(document, method, url, 404, "application/json", notConfigured), url).toMatchObject({ ok: true });
    }
    expect(checkResponse(document, "get", "/studio/v1/memory/records", 200, "application/json", JSON.stringify({ records: [{ id: "x" }] })).ok).toBe(false);
  });

  it("dev words the three as any token route; serve marks them operator-only", () => {
    const paths = (mode: "dev" | "serve") =>
      (studioOpenApiDocument(mode === "dev" ? { mode } : { mode, deployment: null }).paths as Record<string, Record<string, Record<string, string | boolean | object>>>);
    const of = (mode: "dev" | "serve") => [paths(mode)["/studio/v1/memory/records"]!.get!, paths(mode)["/studio/v1/memory/blocks"]!.get!,
      paths(mode)["/studio/v1/memory/erase"]!.post!];
    for (const operation of of("dev")) expect(operation["x-omega-serve-operator-only"], String(operation.operationId)).toBeUndefined();
    for (const operation of of("serve")) {
      expect(operation["x-omega-serve-operator-only"], String(operation.operationId)).toBe(true);
      expect(String(operation.summary)).toMatch(/Under omega serve only the deployment's operator can call this; app users get 403\.$/);
      expect(JSON.stringify(operation)).not.toMatch(/omega dev/);
    }
    expect(of("serve").map((operation) => operation.tags)).toEqual([["Memory"], ["Memory"], ["Memory"]]);
  });
});

describe("StudioClient project memory", () => {
  const response = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  function setup() {
    const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response({}));
    return { fetch, client: new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch }) };
  }

  it("lists records with the given filters only, and blocks of one workspace", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response(records));
    expect(await client.listProjectMemoryRecords()).toEqual(records);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/memory/records", expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response(records));
    await client.listProjectMemoryRecords({ ownerId: "owner a", sessionId: "sess/1", scope: "session", limit: 2 });
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/memory/records?ownerId=owner+a&sessionId=sess" + encodeURIComponent("/") + "1&scope=session&limit=2",
      expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response(blocks));
    expect(await client.listProjectMemoryBlocks({ workspaceId: "ws-demo" })).toEqual(blocks);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/memory/blocks?workspaceId=ws-demo", expect.objectContaining({ method: "GET" }));
  });

  it("erases with a JSON body and sends the Idempotency-Key when given", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response(erased));
    expect(await client.eraseProjectMemory({ ownerId: "owner-a" }, { idempotencyKey: "erase-owner-a" })).toEqual(erased);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://studio.invalid/studio/v1/memory/erase");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ ownerId: "owner-a" });
    expect(new Headers(init?.headers).get("idempotency-key")).toBe("erase-owner-a");
    fetch.mockResolvedValueOnce(response(erased));
    await client.eraseProjectMemory({ sessionIds: ["sess-a1"] });
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("idempotency-key")).toBeNull();
  });
});

describe("shape suite pass over the project memory routes", () => {
  type Sent = Parameters<StudioShapeCall>[2];
  const stub = (status: (method: string, path: string) => number) => {
    const calls: Array<{ method: string; path: string; body: NonNullable<Sent>["body"] }> = [];
    const call: StudioShapeCall = async (method, path, init = {}) => {
      calls.push({ method, path, body: init.body });
      return { status: status(method, path), body: undefined, text: "", headers: new Headers() };
    };
    return { call, calls };
  };

  it("without a store it asks for each 404, the erase with a selector included, and no read can answer 200", async () => {
    const { call, calls } = stub(() => 404);
    expect((await exerciseProjectMemory(call)).sort()).toEqual([
      "eraseProjectMemory 400", "listProjectMemoryBlocks 200", "listProjectMemoryBlocks 400", "listProjectMemoryRecords 200", "listProjectMemoryRecords 400"
    ]);
    expect(calls.filter((item) => item.method === "POST").map((item) => item.body)).toEqual([{}, { ownerId: "shape-conformance-no-such-owner" }]);
  });

  it("with a store it reads, sends refused requests only, and erases nothing", async () => {
    const { call, calls } = stub((method, path) => (path.includes("limit=0") || path.endsWith("workspaceId=") || method === "POST" ? 400 : 200));
    expect((await exerciseProjectMemory(call)).sort()).toEqual(["eraseProjectMemory 404", "listProjectMemoryBlocks 404", "listProjectMemoryRecords 404"]);
    expect(calls.filter((item) => item.method === "POST").map((item) => item.body)).toEqual([{}]);
  });

  it("skips by design only the erase that erases, its keyed answers and the store failures", () => {
    expect([...STUDIO_MEMORY_PROJECT_SHAPE_SKIPPED_STATUSES].sort()).toEqual([
      "eraseProjectMemory 200", "eraseProjectMemory 409", "eraseProjectMemory 422", "eraseProjectMemory 503",
      "listProjectMemoryBlocks 503", "listProjectMemoryRecords 503"
    ]);
  });
});

// The record's own kind (MemoryRecord.kind) on both memory routes: memoryKind, optional, one of the five MemoryKind values.
describe("memoryKind on the project records and the run memory list", () => {
  const memoryKinds = ["working", "episodic", "semantic", "procedural", "preference"];
  const runRecord = { id: "mem_run_1", scope: "session", content: "Synthetic run note.", tags: [], createdAt: "2026-11-29T12:00:02.000Z" };

  it("StudioProjectMemoryRecord and StudioMemoryRecord declare memoryKind as an optional MemoryKind; kind keeps its four values", () => {
    const schemas = (document.components as { schemas: Record<string, { properties: Record<string, unknown>; required: string[] }> }).schemas;
    for (const name of ["StudioProjectMemoryRecord", "StudioMemoryRecord"]) {
      expect(schemas[name]!.properties.memoryKind, name).toEqual({ enum: memoryKinds });
      expect(schemas[name]!.required, name).not.toContain("memoryKind");
    }
    expect(schemas.StudioProjectMemoryRecord!.properties.kind).toEqual({ enum: ["fact", "user_turn", "assistant_reply", "other"] });
  });

  it("records with each memoryKind validate and check on both routes; a kind outside MemoryKind does not", () => {
    for (const memoryKind of memoryKinds) {
      const project = { records: [{ ...records.records[0]!, memoryKind }] };
      const run = { available: true, records: [{ ...runRecord, memoryKind }] };
      expect(valid("StudioProjectMemoryRecords", project), memoryKind).toEqual([]);
      expect(valid("StudioRunMemory", run), memoryKind).toEqual([]);
      expect(checkResponse(document, "get", "/studio/v1/memory/records", 200, "application/json", JSON.stringify(project)).ok, memoryKind).toBe(true);
      expect(checkResponse(document, "get", "/studio/v1/runs/run_1/memory", 200, "application/json", JSON.stringify(run)).ok, memoryKind).toBe(true);
    }
    for (const memoryKind of ["fact", "other", "tool_call", "", 1, null]) {
      expect(valid("StudioProjectMemoryRecords", { records: [{ ...records.records[0]!, memoryKind }] }), String(memoryKind)).not.toEqual([]);
      expect(valid("StudioRunMemory", { available: true, records: [{ ...runRecord, memoryKind }] }), String(memoryKind)).not.toEqual([]);
    }
    expect(valid("StudioRunMemory", { available: true, records: [runRecord] })).toEqual([]);
  });
});
