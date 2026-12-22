/**
 * No host path, SQL text or record id reaches a remote caller through a memory error. The handler's 500 answers a fixed
 * body from a closed map of known error classes (anything else is `internal_error`) and logs the original message once,
 * on the server only; MemoryReadLogEraseError keeps the sidecar path off its message and off its enumerable keys.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({ rewrite: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const side = (file: unknown): boolean => typeof file === "string" && file.includes(".reads.jsonl");
  return {
    ...real,
    writeFile: (async (file: never, ...rest: never[]) => {
      if (faults.rewrite && side(file)) throw Object.assign(new Error("EIO write"), { code: "EIO" });
      return (real.writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    }) as typeof real.writeFile,
    rename: (async (from: never, to: never) => {
      if (faults.rewrite && side(to)) throw Object.assign(new Error("EIO rename"), { code: "EIO" });
      return real.rename(from, to);
    }) as typeof real.rename
  };
});

import { Bm25MemoryBackend } from "./memory-backend.js";
import { createMemoryBackendHttpHandler } from "./remote-memory-backend.js";
import { FileMemoryStore, MemoryReadLogEraseError } from "./stores/memory.js";
import { MemoryIdentityRequiredError } from "./stores/memory-tenant-refusals.js";

const SIDECAR = "/srv/data/acme/memory.json.reads.jsonl";
const dirs: string[] = [];
afterEach(async () => {
  faults.rewrite = false;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const bearer = { authorization: "Bearer tok" };
const FORGET = { method: "POST", path: "/memory/forget", body: { id: "rec_123" }, headers: bearer };

class ThrowingBackend extends Bm25MemoryBackend {
  constructor(private readonly failure: unknown) { super(); }
  override async forget(): Promise<boolean> { throw this.failure; }
}

describe("MemoryReadLogEraseError keeps the host path private", () => {
  it("(a) the message holds only the id count", () => {
    const error = new MemoryReadLogEraseError(SIDECAR, 2);
    expect(error.message).not.toContain("/srv/data");
    expect(error.message).not.toContain("reads.jsonl");
    expect(error.message).toBe("The read access log could not be scrubbed of 2 erased record id(s); they are withheld from reads until a later call scrubs it.");
  });
  it("(b) JSON.stringify and a spread hold no path", () => {
    const error = new MemoryReadLogEraseError(SIDECAR, 2);
    expect(JSON.stringify(error)).not.toContain("/srv/data");
    expect(JSON.stringify({ ...error })).not.toContain("/srv/data");
    expect(Object.keys(error)).not.toContain("sidecarPath");
    expect({ ...error }).toMatchObject({ code: "MEMORY_READ_LOG_ERASE_FAILED", idCount: 2 });
  });
  it("(c) error.sidecarPath still equals the path, as a non-enumerable own property", () => {
    const error = new MemoryReadLogEraseError(SIDECAR, 2);
    expect(error.sidecarPath).toBe(SIDECAR);
    expect(Object.getOwnPropertyDescriptor(error, "sidecarPath")?.enumerable).toBe(false);
  });
});

describe("the memory HTTP handler's 500 is a fixed body from a closed map", () => {
  it("(d) a file store whose read-log scrub fails answers memory_read_log_erase_failed with the id count and no path", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-remote-errors-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, selector: null, encryption: false /* (fi-security ruling 12-01): "on an encrypted store the read log is OFF by default"; this cell tests the read-log sidecar, so the store is clear */ });
    const record = await store.put({ scope: "workspace", kind: "semantic", workspaceId: "w1", tags: [], importance: 0.5, content: "erase me" });
    await store.get(record.id);
    const backend = new (class extends Bm25MemoryBackend {
      override async forget(id: string): Promise<boolean> { return store.delete(id); }
    })();
    const logged: unknown[] = [];
    const handler = createMemoryBackendHttpHandler(backend, { token: "tok", onError: (error: unknown) => { logged.push(error); } });
    faults.rewrite = true;
    const reply = await handler({ ...FORGET, body: { id: record.id } });
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ error: "memory_read_log_erase_failed", idCount: 1 });
    expect(JSON.stringify(reply.body)).not.toContain(dir);
    expect(logged).toHaveLength(1);
  });

  it("(e) an unknown error answers internal_error with neither the path nor the id; the message is logged once, server-side", async () => {
    const failure = new Error("open /srv/data/acme/memory.json failed for record rec_123");
    const logged: unknown[] = [];
    const handler = createMemoryBackendHttpHandler(new ThrowingBackend(failure), { token: "tok", onError: (error: unknown) => { logged.push(error); } });
    const reply = await handler(FORGET);
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ error: "internal_error" });
    expect(JSON.stringify(reply)).not.toMatch(/srv\/data|rec_123/);
    expect(logged).toEqual([failure]);
  });

  it("(e2) a thrown non-Error value answers internal_error too", async () => {
    const handler = createMemoryBackendHttpHandler(new ThrowingBackend("SELECT * FROM memories WHERE id='rec_123'"), { token: "tok" });
    const reply = await handler(FORGET);
    expect(reply).toEqual({ status: 500, body: { error: "internal_error" } });
  });

  it("(e3) a throwing onError never changes the reply", async () => {
    const handler = createMemoryBackendHttpHandler(new ThrowingBackend(new Error("boom /srv/x")), { token: "tok", onError: () => { throw new Error("log sink down /srv/y"); } });
    expect(await handler(FORGET)).toEqual({ status: 500, body: { error: "internal_error" } });
  });

  it("(e4) a MemoryIdentityRequiredError answers its fixed code and no operation text", async () => {
    const handler = createMemoryBackendHttpHandler(new ThrowingBackend(new MemoryIdentityRequiredError("delete")), { token: "tok" });
    expect(await handler(FORGET)).toEqual({ status: 500, body: { error: "memory_identity_required" } });
  });

  it("(g) the 401 and 404 bodies are unchanged", async () => {
    const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "tok" });
    const refused = await handler({ method: "POST", path: "/memory/stats", body: {} });
    expect(refused.status).toBe(401);
    const unknown = await handler({ method: "POST", path: "/memory/nope", body: {}, headers: bearer });
    expect(unknown.status).toBe(404);
    expect(refused.body).toEqual(await createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "tok" })({ method: "GET", path: "/x", body: {} }).then((r) => r.body));
    expect(JSON.stringify(unknown.body)).toContain("/memory/nope");
  });
});
