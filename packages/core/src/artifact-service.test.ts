import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import type { ArtifactRef } from "./harness-os-contracts.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactScope } from "./artifact-service.js";
import { createArtifactFs, type ArtifactFS } from "./harness-os-artifact-fs.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec } from "./types.js";

const scope = {
  appName: "reports", userId: "reader", sessionId: "chat-1", orgId: "org-1", workspaceId: "ws-1"
} satisfies ArtifactScope;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (value: Uint8Array | undefined): string | undefined =>
  value === undefined ? undefined : new TextDecoder().decode(value);

let root: string;
let store: ArtifactFS;
let ArtifactService: typeof import("./artifact-service.js")["ArtifactService"];
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "omega-artifact-service-"));
  store = createArtifactFs({ root });
  // Resolve per test so the tests-only revision reports every missing API by name, not one collection failure.
  const modulePath = "./artifact-service.js";
  ArtifactService = (await import(modulePath)).ArtifactService;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe.each(["memory", "auto"] as const)("ArtifactService (%s catalog)", (catalog) => {
  const service = () => new ArtifactService(store, { catalog });

  it("saves versions zero and one and loads latest or explicit bytes and MIME types", async () => {
    const artifacts = service();
    expect(await artifacts.save(scope, "report.txt", bytes("first"), { mimeType: "text/plain" })).toBe(0);
    expect(await artifacts.save(scope, "report.txt", bytes("second"), { mimeType: "text/markdown" })).toBe(1);
    const first = await artifacts.load(scope, "report.txt", 0);
    const latest = await artifacts.load(scope, "report.txt");
    expect(text(first?.bytes)).toBe("first");
    expect(first).toMatchObject({ version: 0, mimeType: "text/plain", ref: { contentType: "text/plain" } });
    expect(text(latest?.bytes)).toBe("second");
    expect(latest).toMatchObject({ version: 1, mimeType: "text/markdown" });
    expect(await artifacts.load(scope, "report.txt", 1)).toEqual(latest);
    expect(await store.get(first!.ref)).toEqual(first!.bytes);
    expect(await artifacts.load(scope, "report.txt", 99)).toBeUndefined();
    expect(await artifacts.load(scope, "missing.txt")).toBeUndefined();
  });

  it("isolates scopes and filenames under inherited toJSON and preserves readable history", async () => {
    // The polluted prototype lives only in a child process: in the vitest worker, Node's IPC
    // serialization would call it on Buffer data and the pool would reject the message.
    const result = await catalogProbe(`
      const { createHash } = await import('node:crypto');
      const blobs = new Map();
      // Content-addressed memory blobs; the catalog itself still uses real files under root.
      const memoryStore = { root,
        put: async (bytes, options) => {
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          blobs.set(sha256, Uint8Array.from(bytes));
          return { protocol: 'omega-artifact-ref/v0', id: 'blob-' + sha256, kind: 'file', sha256,
            sizeBytes: bytes.byteLength, contentType: options?.mediaType };
        },
        get: async (ref) => Uint8Array.from(blobs.get(ref.sha256))
      };
      const catalog = ${JSON.stringify(catalog)};
      const artifacts = new ArtifactService(memoryStore, { catalog });
      const other = { ...scope, orgId: 'org-2', userId: 'reader-2', sessionId: 'chat-2' };
      const text = (value) => value === undefined ? undefined : new TextDecoder().decode(value);
      const bytes = (value) => new TextEncoder().encode(value);
      const original = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON');
      let pollutedCalls = 0;
      const polluted = async (operation) => {
        Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value: () => 'shared' });
        if (JSON.stringify({ probe: true }) === '"shared"') pollutedCalls += 1;
        try { return await operation(); }
        finally {
          if (original === undefined) Reflect.deleteProperty(Object.prototype, 'toJSON');
          else Object.defineProperty(Object.prototype, 'toJSON', original);
        }
      };
      const saves = [
        await polluted(() => artifacts.save(scope, 'note.txt', bytes('first'))),
        await polluted(async () => (await artifacts.load(other, 'note.txt')) === undefined),
        await polluted(() => artifacts.save(other, 'note.txt', bytes('other'))),
        await polluted(() => artifacts.save(scope, 'second.txt', bytes('second name'))),
        await polluted(() => artifacts.save(scope, 'note.txt', bytes('latest')))
      ];
      const firstVersion = text((await polluted(() => artifacts.load(scope, 'note.txt', 0)))?.bytes);
      const otherLatest = text((await polluted(() => artifacts.load(other, 'note.txt')))?.bytes);
      const filenames = await polluted(() => artifacts.listFilenames(scope));
      await polluted(() => artifacts.delete(other, 'note.txt'));
      const reopened = catalog === 'auto' ? new ArtifactService(memoryStore, { catalog }) : artifacts;
      // Stringify only after the prototype is restored.
      console.log(JSON.stringify({ saves, firstVersion, otherLatest, filenames,
        versions: await reopened.listVersions(scope, 'note.txt'),
        latest: text((await reopened.load(scope, 'note.txt'))?.bytes),
        secondName: text((await reopened.load(scope, 'second.txt'))?.bytes),
        otherVersions: await reopened.listVersions(other, 'note.txt'),
        pollutedCalls, restored: Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON') === original }));
    `);
    expect(result.exit, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      saves: [0, true, 0, 0, 1], firstVersion: "first", otherLatest: "other", filenames: ["note.txt", "second.txt"],
      versions: [0, 1], latest: "latest", secondName: "second name", otherVersions: [], pollutedCalls: 9, restored: true
    });
  });

  it("deduplicates identical bytes to one blob while preserving both versions and MIME types", async () => {
    const artifacts = service();
    await artifacts.save(scope, "same.bin", bytes("same"), { mimeType: "application/octet-stream" });
    await artifacts.save(scope, "same.bin", bytes("same"), { mimeType: "text/plain" });
    const first = (await artifacts.load(scope, "same.bin", 0))!;
    const second = (await artifacts.load(scope, "same.bin", 1))!;
    expect(first.ref.id).toBe(second.ref.id);
    expect(first.ref.sha256).toBe(second.ref.sha256);
    expect(first.mimeType).toBe("application/octet-stream");
    expect(second.mimeType).toBe("text/plain");
    expect(await store.list()).toHaveLength(1);
    expect(await artifacts.listVersions(scope, "same.bin")).toEqual([0, 1]);
  });

  it("accepts inline binary and text parts without fetching remote URLs", async () => {
    const artifacts = service();
    await artifacts.save(scope, "picture.png", { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    const picture = (await artifacts.load(scope, "picture.png"))!;
    expect([...picture.bytes]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(picture).toMatchObject({
      mimeType: "image/png", detectedMimeType: "image/png",
      ref: { contentType: "image/png" }
    });
    await artifacts.save(scope, "note.txt", { type: "text", text: "hello" });
    expect(await artifacts.load(scope, "note.txt")).toMatchObject({ mimeType: "text/plain" });
    expect(text((await artifacts.load(scope, "note.txt"))?.bytes)).toBe("hello");
    await expect(artifacts.save(scope, "remote.bin", { type: "file", url: "https://example.invalid/data" }))
      .rejects.toThrow(/inline/i);
    await expect(artifacts.save(scope, "invalid.bin", { type: "file", data: "not base64!" }))
      .rejects.toThrow(/base64/i);
  });

  it("keeps the type the caller gave everywhere, and reports the type found in the bytes beside it", async () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const given: Array<[string, string | number[], string]> = [
      ["text/html", "<p>hi</p>", "application/octet-stream"], ["text/html; charset=utf-8", "<p>hi</p>", "application/octet-stream"],
      ["TEXT/CSV; header=present", "a,b\n", "text/csv"], ["application/x-report", "report", "application/octet-stream"],
      ["image/svg+xml", "<svg/>", "application/octet-stream"], ["text/plain", png, "image/png"],
      ["image/png", "<html>not an image</html>", "application/octet-stream"], ["image/png", png, "image/png"]
    ];
    const mediaTypes: unknown[] = [];
    const recording = { root, get: store.get.bind(store),
      put: (...args: Parameters<ArtifactFS["put"]>) => { mediaTypes.push(args[1]?.mediaType); return store.put(...args); } };
    const artifacts = new ArtifactService(recording, { catalog });
    for (const [mimeType, content] of given) {
      await artifacts.save(scope, "typed", typeof content === "string" ? bytes(content) : Uint8Array.from(content), { mimeType });
    }
    expect(mediaTypes).toEqual(given.map(([mimeType]) => mimeType));
    const reopened = catalog === "auto" ? new ArtifactService(store) : artifacts;
    for (const [version, [mimeType, , detectedMimeType]] of given.entries()) {
      expect(await reopened.load(scope, "typed", version)).toMatchObject({ mimeType, declaredMimeType: mimeType, detectedMimeType, ref: { contentType: mimeType } });
    }
  });

  it.runIf(catalog === "auto")("writes the catalog 1.9.0 wrote, and reads the one other builds wrote with the types swapped", async () => {
    const catalogPath = path.join(root, ".artifact-catalog.json");
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await service().save(scope, "logo", png, { mimeType: "application/x-logo" });
    const written = JSON.parse(await readFile(catalogPath, "utf8")) as { entries: Array<{ versions: Array<Record<string, unknown> & { ref: Record<string, unknown> }> }> };
    const [version] = written.entries[0]!.versions;
    expect(Object.keys(version!).sort()).toEqual(["mimeType", "ref", "version"]);

    Object.assign(version!, { mimeType: "image/png", declaredMimeType: "application/x-logo", detectedMimeType: "image/png" });
    version!.ref["contentType"] = "image/png";
    await writeFile(catalogPath, JSON.stringify(written));
    const given = { mimeType: "application/x-logo", declaredMimeType: "application/x-logo", detectedMimeType: "image/png", ref: { contentType: "application/x-logo" } };
    expect(await service().load(scope, "logo")).toMatchObject(given);
    await service().save(scope, "other", bytes("rewrites the catalog"));
    expect(await service().load(scope, "logo")).toMatchObject(given);
    expect(await readFile(catalogPath, "utf8")).not.toContain("declaredMimeType");
  });

  it("normalizes an omitted store ref size before publishing readable versions", async () => {
    const adapter = {
      root,
      put: async (...args: Parameters<ArtifactFS["put"]>) => {
        const { sizeBytes: _sizeBytes, ...ref } = await store.put(...args);
        return ref;
      },
      get: store.get.bind(store)
    };
    const artifacts = new ArtifactService(adapter, { catalog });
    const other = { ...scope, sessionId: "unrelated" };
    await artifacts.save(other, "other.txt", bytes("unrelated"));
    expect(await artifacts.save(scope, "report.txt", bytes("héllo"))).toBe(0);
    const reopened = catalog === "auto" ? new ArtifactService(adapter) : artifacts;
    expect(await reopened.listFilenames(other)).toEqual(["other.txt"]);
    expect(await reopened.listVersions(scope, "report.txt")).toEqual([0]);
    expect(await reopened.load(scope, "report.txt")).toMatchObject({ ref: { sizeBytes: bytes("héllo").byteLength } });
    expect(text((await reopened.load(scope, "report.txt"))?.bytes)).toBe("héllo");
    expect(await reopened.save(scope, "report.txt", bytes("next"))).toBe(1);
    await reopened.delete(other, "other.txt");
    expect(await reopened.listFilenames(other)).toEqual([]);
  });

  it("preserves optional store ref fields across loads and catalog rewrites", async () => {
    const fields = {
      uri: "fixture://artifact/location", createdAt: "2026-01-01T00:00:00.000Z",
      contentType: "application/x-adapter", metadata: { bucket: "fixture", nested: { flags: [true, null, 7] } }
    };
    const adapter = {
      root,
      put: async (...args: Parameters<ArtifactFS["put"]>) => ({ ...await store.put(...args), ...fields }),
      get: async (ref: ArtifactRef) => {
        expect(ref).toMatchObject(fields);
        return store.get(ref);
      }
    };
    const artifacts = new ArtifactService(adapter, { catalog });
    await artifacts.save(scope, "report.txt", bytes("retained"));
    const reopened = catalog === "auto" ? new ArtifactService(adapter) : artifacts;
    expect(text((await reopened.load(scope, "report.txt"))?.bytes)).toBe("retained");
    await reopened.save(scope, "other.txt", bytes("rewrite"));
    expect((await reopened.load(scope, "report.txt"))?.ref).toMatchObject(fields);
    await reopened.delete(scope, "other.txt");
    expect((await reopened.load(scope, "report.txt"))?.ref).toMatchObject(fields);
  });

  it.each([
    ["protocol", "invalid"], ["id", ""], ["kind", "image"], ["sha256", "invalid"],
    ["sizeBytes", -1], ["sizeBytes", null], ["uri", 7], ["createdAt", false],
    ["contentType", 7], ["metadata", []]
  ])("rejects invalid store ref %s=%j without publishing or consuming a version", async (field, value) => {
    const artifacts = service();
    await artifacts.save(scope, "retained.txt", bytes("retained"));
    const valid = await store.put(bytes("candidate"), { kind: "file" });
    vi.spyOn(store, "put").mockResolvedValueOnce({ ...valid, [field]: value } as ArtifactRef);
    await expect(artifacts.save(scope, "candidate.txt", bytes("candidate"))).rejects.toThrow();
    const reopened = catalog === "auto" ? service() : artifacts;
    expect(await reopened.listFilenames(scope)).toEqual(["retained.txt"]);
    expect(text((await reopened.load(scope, "retained.txt"))?.bytes)).toBe("retained");
    expect(await reopened.save(scope, "candidate.txt", bytes("valid"))).toBe(0);
  });

  it.each([
    ["Date", new Date("2026-01-01T00:00:00.000Z")],
    ["array toJSON", { toJSON: () => [] }],
    ["null toJSON", { toJSON: () => null }]
  ])("rejects non-object serialized metadata (%s) before publication and preserves history", async (_label, metadata) => {
    const artifacts = service();
    await artifacts.save(scope, "retained.txt", bytes("first"));
    await artifacts.save(scope, "retained.txt", bytes("second"));
    await artifacts.save(scope, "other.txt", bytes("other"));
    const catalogPath = path.join(root, ".artifact-catalog.json");
    const before = catalog === "auto" ? await readFile(catalogPath, "utf8") : undefined;
    const valid = await store.put(bytes("candidate"), { kind: "file" });
    vi.spyOn(store, "put").mockResolvedValueOnce({ ...valid, metadata } as ArtifactRef);
    await expect(artifacts.save(scope, "retained.txt", bytes("candidate"))).rejects.toThrow(/metadata/i);
    if (catalog === "auto") expect(await readFile(catalogPath, "utf8")).toBe(before);
    const reopened = catalog === "auto" ? service() : artifacts;
    expect(await reopened.listFilenames(scope)).toEqual(["other.txt", "retained.txt"]);
    expect(await reopened.listVersions(scope, "retained.txt")).toEqual([0, 1]);
    expect(text((await reopened.load(scope, "retained.txt", 0))?.bytes)).toBe("first");
    expect(text((await reopened.load(scope, "retained.txt"))?.bytes)).toBe("second");
    expect(text((await reopened.load(scope, "other.txt"))?.bytes)).toBe("other");
    expect(await reopened.save(scope, "retained.txt", bytes("valid"))).toBe(2);
  });

  it("accepts and copies cross-realm Uint8Array content", async () => {
    const content = runInNewContext("new Uint8Array([0, 1, 2, 255])") as Uint8Array;
    const artifacts = service();
    const pending = artifacts.save(scope, "realm.bin", content);
    content.fill(9);
    expect(await pending).toBe(0);
    expect([...(await artifacts.load(scope, "realm.bin"))!.bytes]).toEqual([0, 1, 2, 255]);
  });

  it("shares user-prefixed names across sessions but never users apps orgs or workspaces", async () => {
    const artifacts = service();
    await artifacts.save(scope, "user:profile.png", bytes("profile"), { mimeType: "image/png" });
    const otherSession = { ...scope, sessionId: "chat-2" };
    expect(text((await artifacts.load(otherSession, "user:profile.png"))?.bytes)).toBe("profile");
    expect(await artifacts.listFilenames(otherSession)).toEqual(["user:profile.png"]);
    expect(await artifacts.save(otherSession, "user:profile.png", bytes("new"))).toBe(1);
    for (const other of [
      { ...scope, userId: "other" }, { ...scope, appName: "other" },
      { ...scope, orgId: "other" }, { ...scope, workspaceId: "other" },
      { appName: scope.appName, userId: scope.userId, sessionId: scope.sessionId },
      { appName: scope.appName, userId: scope.userId, sessionId: scope.sessionId, orgId: scope.orgId },
      { appName: scope.appName, userId: scope.userId, sessionId: scope.sessionId, workspaceId: scope.workspaceId }
    ]) {
      expect(await artifacts.load(other, "user:profile.png")).toBeUndefined();
      expect(await artifacts.listFilenames(other)).toEqual([]);
      expect(await artifacts.listVersions(other, "user:profile.png")).toEqual([]);
      await artifacts.delete(other, "user:profile.png");
    }
    expect(await artifacts.listVersions(scope, "user:profile.png")).toEqual([0, 1]);
  });

  it("keeps session filenames private and absent tenant ids in a separate partition", async () => {
    const artifacts = service();
    const unscoped = { appName: scope.appName, userId: scope.userId, sessionId: scope.sessionId };
    await artifacts.save(scope, "note.txt", bytes("tenant"));
    await artifacts.save(unscoped, "note.txt", bytes("no tenant"));
    expect(await artifacts.load({ ...scope, sessionId: "chat-2" }, "note.txt")).toBeUndefined();
    expect(await artifacts.load({ ...scope, userId: "other" }, "note.txt")).toBeUndefined();
    expect(text((await artifacts.load(scope, "note.txt"))?.bytes)).toBe("tenant");
    expect(text((await artifacts.load(unscoped, "note.txt"))?.bytes)).toBe("no tenant");
    await artifacts.delete(unscoped, "note.txt");
    expect(await artifacts.listVersions(scope, "note.txt")).toEqual([0]);
  });

  it("lists sorted visible names and versions and deletes catalog entries without deleting shared blobs", async () => {
    const artifacts = service();
    await artifacts.save(scope, "z.txt", bytes("shared"));
    await artifacts.save(scope, "a.txt", bytes("shared"));
    await artifacts.save(scope, "a.txt", bytes("new"));
    await artifacts.save(scope, "user:b.txt", bytes("shared"));
    expect(await artifacts.listFilenames(scope)).toEqual(["a.txt", "user:b.txt", "z.txt"]);
    expect(await artifacts.listVersions(scope, "a.txt")).toEqual([0, 1]);
    expect(await artifacts.listVersions(scope, "missing.txt")).toEqual([]);
    const ref = (await artifacts.load(scope, "a.txt", 0))!.ref;
    await artifacts.delete(scope, "a.txt");
    await artifacts.delete(scope, "a.txt");
    expect(await artifacts.load(scope, "a.txt")).toBeUndefined();
    expect(await artifacts.load(scope, "a.txt", 0)).toBeUndefined();
    expect(await artifacts.listVersions(scope, "a.txt")).toEqual([]);
    expect(await artifacts.listFilenames(scope)).toEqual(["user:b.txt", "z.txt"]);
    expect(await store.has(ref)).toBe(true);
    expect(text((await artifacts.load(scope, "z.txt"))?.bytes)).toBe("shared");
    // Versions remain monotonic even after a delete; old explicit versions never alias new content.
    expect(await artifacts.save(scope, "a.txt", bytes("recreated"))).toBe(2);
    expect(await artifacts.listVersions(scope, "a.txt")).toEqual([2]);
    await artifacts.delete({ ...scope, sessionId: "chat-2" }, "user:b.txt");
    expect(await artifacts.load(scope, "user:b.txt")).toBeUndefined();
  });

  it("allocates distinct consecutive versions for concurrent saves", async () => {
    const artifacts = service();
    const versions = await Promise.all(Array.from({ length: 16 }, (_, index) =>
      artifacts.save(scope, "parallel.bin", bytes(String(index)))));
    expect([...versions].sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, index) => index));
    for (const [index, version] of versions.entries()) {
      expect(text((await artifacts.load(scope, "parallel.bin", version))?.bytes)).toBe(String(index));
    }
  });

  it("does not allocate a version when blob storage fails", async () => {
    const artifacts = service();
    vi.spyOn(store, "put").mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(artifacts.save(scope, "retry.bin", bytes("first"))).rejects.toThrow("storage unavailable");
    expect(await artifacts.listFilenames(scope)).toEqual([]);
    expect(await artifacts.save(scope, "retry.bin", bytes("second"))).toBe(0);
  });

  it.each(["", "../x", "a\u0000b", "a".repeat(256), "user:", "user:../x", "a/b", "a\\b"])(
    "rejects invalid filename %j before writing any blob", async (filename) => {
      const artifacts = service();
      const put = vi.spyOn(store, "put");
      await expect(artifacts.save(scope, filename, bytes("never"))).rejects.toThrow(/filename/i);
      await expect(artifacts.load(scope, filename)).rejects.toThrow(/filename/i);
      await expect(artifacts.listVersions(scope, filename)).rejects.toThrow(/filename/i);
      await expect(artifacts.delete(scope, filename)).rejects.toThrow(/filename/i);
      expect(put).not.toHaveBeenCalled();
      expect(await store.list()).toEqual([]);
    }
  );

  it("rejects invalid explicit versions rather than silently loading latest", async () => {
    const artifacts = service();
    await artifacts.save(scope, "note.txt", bytes("latest"));
    for (const version of [-1, 0.5, NaN, Infinity]) {
      await expect(artifacts.load(scope, "note.txt", version)).rejects.toThrow(/version/i);
    }
  });

  it("requires a user for user-wide names and snapshots bound scope before caller mutation", async () => {
    const artifacts = service();
    const anonymous = { appName: "reports", sessionId: "anonymous" };
    await artifacts.save(anonymous, "note.txt", bytes("session only"));
    await expect(artifacts.save(anonymous, "user:note.txt", bytes("never"))).rejects.toThrow(/userId/);
    expect(await artifacts.listFilenames(anonymous)).toEqual(["note.txt"]);
    const mutable = { ...scope };
    const bound = artifacts.bind(mutable);
    mutable.userId = "changed";
    mutable.orgId = "changed";
    await bound.save("bound.txt", bytes("original"));
    expect(text((await artifacts.load(scope, "bound.txt"))?.bytes)).toBe("original");
    expect(await artifacts.load(mutable, "bound.txt")).toBeUndefined();
  });
});

describe("catalog selection and identity reads", () => {
  it("defaults to an in-memory catalog when the blob store has no local directory", async () => {
    const remote = { root: "s3://example/artifacts", put: store.put.bind(store), get: store.get.bind(store) };
    const first = new ArtifactService(remote);
    await first.save(scope, "report.txt", bytes("remote"));
    expect(text((await first.load(scope, "report.txt"))?.bytes)).toBe("remote");
    expect(await new ArtifactService(remote).listFilenames(scope)).toEqual([]);
    expect(await store.list()).toHaveLength(1);
  });

  it("reads identity descriptors rather than proxy get-trap substitutions", async () => {
    const artifacts = new ArtifactService(store);
    const wrapped = new Proxy(scope, {
      get(target, key, receiver) {
        return key === "orgId" || key === "workspaceId" ? "substituted" : Reflect.get(target, key, receiver);
      }
    });
    await artifacts.save(wrapped, "report.txt", bytes("original identity"));
    expect(text((await artifacts.load(scope, "report.txt"))?.bytes)).toBe("original identity");
    expect(await artifacts.load({ ...scope, orgId: "substituted", workspaceId: "substituted" }, "report.txt"))
      .toBeUndefined();
  });
});

describe("persistent artifact catalog", () => {
  it("keeps filename base64 and hash validation independent of mutable RegExp.test", async () => {
    await new ArtifactService(store).save(scope, "seed.txt", bytes("seed"));
    const result = await catalogProbe(`
      RegExp.prototype.test = () => false;
      const memory = new ArtifactService(serviceStore(), { catalog: 'memory' });
      function serviceStore() {
        return {
          put: async () => JSON.parse(await readFile(catalogPath, 'utf8')).entries[0].versions[0].ref,
          get: async () => new Uint8Array()
        };
      }
      let rejectedPath = false;
      try { await memory.save(scope, 'a/b', new Uint8Array()); }
      catch { rejectedPath = true; }
      let acceptedBase64 = false;
      try { await memory.save(scope, 'valid.bin', { type: 'file', data: 'AAEC/w==' }); acceptedBase64 = true; }
      catch {}
      let acceptedHash = false;
      try { acceptedHash = (await service.listVersions(scope, 'seed.txt')).length === 1; }
      catch {}
      console.log(JSON.stringify({ rejectedPath, acceptedBase64, acceptedHash }));
    `);
    expect(result.exit, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ rejectedPath: true, acceptedBase64: true, acceptedHash: true });
  });

  it("survives a new service and blob store instance and retains deletion watermarks", async () => {
    const first = new ArtifactService(store);
    await first.save(scope, "report.txt", bytes("old"), { mimeType: "text/plain" });
    await first.save(scope, "report.txt", bytes("new"), { mimeType: "text/markdown" });
    const second = new ArtifactService(createArtifactFs({ root }));
    expect(await second.listFilenames(scope)).toEqual(["report.txt"]);
    expect(await second.listVersions(scope, "report.txt")).toEqual([0, 1]);
    expect(text((await second.load(scope, "report.txt", 0))?.bytes)).toBe("old");
    expect(await second.load(scope, "report.txt")).toMatchObject({ version: 1, mimeType: "text/markdown" });
    await second.delete(scope, "report.txt");
    const third = new ArtifactService(createArtifactFs({ root }));
    expect(await third.listFilenames(scope)).toEqual([]);
    expect(await third.save(scope, "report.txt", bytes("after restart"))).toBe(2);
    expect(await first.listVersions(scope, "report.txt")).toEqual([2]);
  });

  it("serializes concurrent saves by independent service instances sharing the directory", async () => {
    const instances = [new ArtifactService(store), new ArtifactService(createArtifactFs({ root }))];
    const versions = await Promise.all(Array.from({ length: 16 }, (_, index) =>
      instances[index % 2]!.save(scope, "parallel.txt", bytes(String(index)))));
    expect([...versions].sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, index) => index));
    for (const [index, version] of versions.entries()) {
      expect(text((await instances[0]!.load(scope, "parallel.txt", version))?.bytes)).toBe(String(index));
    }
  });

  it("refuses an oversized catalog update without replacing readable version history", async () => {
    const artifacts = new ArtifactService(store);
    await artifacts.save(scope, "report.txt", bytes("retained"));
    await expect(artifacts.save({ ...scope, orgId: "x".repeat(16 * 1024 * 1024) }, "huge.txt", bytes("not published")))
      .rejects.toMatchObject({ name: "ArtifactFsError", code: "content_too_large" });
    const reopened = new ArtifactService(store);
    expect(await reopened.listVersions(scope, "report.txt")).toEqual([0]);
    expect(text((await reopened.load(scope, "report.txt"))?.bytes)).toBe("retained");
    expect(await reopened.save(scope, "report.txt", bytes("next"))).toBe(1);
  });

  it("fails closed on a corrupt catalog instead of reusing existing version numbers", async () => {
    const artifacts = new ArtifactService(store);
    await artifacts.save(scope, "report.txt", bytes("old"));
    await writeFile(path.join(root, ".artifact-catalog.json"), '{"format":1,"entries":"broken"}');
    await expect(new ArtifactService(store).listFilenames(scope)).rejects.toThrow(/catalog/i);
    await expect(artifacts.save(scope, "report.txt", bytes("new"))).rejects.toThrow(/catalog/i);
  });
});

// Bound hostile I/O in a killable process, so a RED FIFO read cannot strand the test runner.
async function catalogProbe(body: string, timeoutMs = 5_000): Promise<{ exit: number | string | null; stdout: string; stderr: string }> {
  const bundle = path.join(root, "artifact-service.mjs");
  const vitest = createRequire(import.meta.url).resolve("vitest");
  const { buildSync } = createRequire(createRequire(vitest).resolve("vite"))("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [fileURLToPath(new URL("./artifact-service.ts", import.meta.url))], outfile: bundle,
    bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const bundleUrl = pathToFileURL(bundle).href;
  const script = `
    import { ArtifactService } from ${JSON.stringify(bundleUrl)};
    import { Worker } from 'node:worker_threads';
    import { once } from 'node:events';
    import { fork } from 'node:child_process';
    import { pathToFileURL } from 'node:url';
    import { existsSync } from 'node:fs';
    import { chmod, mkdir, open, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
    import path from 'node:path';
    const root = process.argv[1], bundleUrl = ${JSON.stringify(bundleUrl)};
    const scope = ${JSON.stringify(scope)};
    const catalogPath = path.join(root, '.artifact-catalog.json'), lockPath = catalogPath + '.lock';
    const service = new ArtifactService({ root,
      // Reuse the real seed blob: these probes exercise catalog allocation, not blob I/O.
      put: async () => JSON.parse(await readFile(catalogPath, 'utf8')).entries[0].versions[0].ref,
      get: async () => { throw new Error('unexpected blob get'); }
    });
    ${body}
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, root], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const exit = await new Promise<number | string | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? signal));
    });
    return { exit, stdout, stderr };
  } finally { clearTimeout(killer); }
}

// Pause real catalog I/O, not the lock helper. The async gate leaves the worker's event loop
// running so the holder can renew while slow storage is outstanding.
const pausedCatalogWorker = `
  const { parentPort, workerData } = require('node:worker_threads');
  const fs = require('node:fs/promises');
  const { syncBuiltinESMExports } = require('node:module');
  let paused = false;
  for (const name of ['open', 'readFile', 'writeFile']) {
    const original = fs[name];
    fs[name] = async (...args) => {
      const catalogRead = name !== 'writeFile' && args[0] === workerData.catalogPath;
      const catalogWrite = name === 'writeFile' && typeof args[0] === 'string'
        && args[0].startsWith(workerData.catalogPath + '.') && args[0].endsWith('.tmp')
        && !args[0].startsWith(workerData.catalogPath + '.lock');
      if (!paused && (workerData.pause === 'write' ? catalogWrite : catalogRead)) {
        paused = true;
        parentPort.postMessage('held');
        await new Promise(resolve => parentPort.once('message', resolve));
      }
      return original(...args);
    };
  }
  syncBuiltinESMExports();
  import(workerData.bundleUrl).then(async ({ ArtifactService }) => {
    const service = new ArtifactService({ root: workerData.root, put: async () => workerData.ref });
    try {
      const result = workerData.pause === 'write'
        ? await service.save(workerData.scope, 'report.txt', new Uint8Array())
        : await service.listFilenames(workerData.scope);
      parentPort.postMessage({ result });
    } catch (error) {
      parentPort.postMessage({ failure: { name: error.name, code: error.code, message: error.message } });
    } finally { parentPort.close(); }
  }).catch(error => { throw error; });
`;

const startCatalogWorker = (pause: "read" | "write" = "read") => `
  if (!existsSync(catalogPath)) await writeFile(catalogPath, '{"format":1,"entries":[]}');
  const ref = JSON.parse(await readFile(catalogPath, 'utf8')).entries[0]?.versions[0]?.ref;
  const worker = new Worker(${JSON.stringify(pausedCatalogWorker)}, { eval: true, execArgv: [],
    workerData: { root, scope, catalogPath, bundleUrl, ref, pause: ${JSON.stringify(pause)} } });
  const [message] = await once(worker, 'message');
  if (message !== 'held') throw new Error('worker did not acquire catalog lock');
`;

// The same small fixture runs in both a surviving worker and a genuinely separate forked process.
// It is generated inside the test's private directory; no extra tracked fixture or dependency.
const catalogContender = `
  import { parentPort, workerData } from 'node:worker_threads';
  import { readFile } from 'node:fs/promises';
  import path from 'node:path';
  const data = workerData ?? JSON.parse(process.argv[2]);
  const parentGone = () => process.exit(1);
  if (!parentPort) process.once('disconnect', parentGone);
  const { ArtifactService } = await import(data.bundleUrl);
  const service = new ArtifactService({ root: data.root, put: async () =>
    JSON.parse(await readFile(path.join(data.root, '.artifact-catalog.json'), 'utf8')).entries[0].versions[0].ref });
  try {
    const version = await service.save(data.scope, 'report.txt', new Uint8Array());
    const result = { version, pid: process.pid };
    if (parentPort) parentPort.postMessage(result); else process.send(result);
  } catch (error) {
    const result = { failure: { name: error.name, code: error.code, message: error.message } };
    if (parentPort) parentPort.postMessage(result); else process.send(result);
  } finally {
    if (parentPort) parentPort.close();
    else { process.off('disconnect', parentGone); process.disconnect(); }
  }
`;

// Freeze the wall clock and block immediately after the vulnerable ownership read. The returned
// timestamp is captured BEFORE the pause, so the original check succeeds even after a takeover.
const delayedLeaseWorker = `
  const { parentPort, workerData } = require('node:worker_threads');
  const fs = require('node:fs'), asyncFs = require('node:fs/promises');
  // Only the synchronous pre-publication renewal participates in this controlled schedule.
  const interval = globalThis.setInterval;
  globalThis.setInterval = (callback, _delay, ...args) => interval(callback, 60_000, ...args);
  const clock = new BigInt64Array(workerData.clock), gate = new Int32Array(workerData.gate);
  const lockPath = workerData.catalogPath + '.lock', descriptors = new Map();
  const open = fs.openSync, close = fs.closeSync, rename = fs.renameSync, write = asyncFs.writeFile;
  let leaseRead = false, prepared = false, published = false, checks = 0, paused = false;
  fs.openSync = (...args) => { const fd = open(...args); descriptors.set(fd, args[0]); return fd; };
  fs.closeSync = fd => {
    leaseRead = descriptors.get(fd) === lockPath;
    descriptors.delete(fd); return close(fd);
  };
  asyncFs.writeFile = async (...args) => {
    const result = await write(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(workerData.catalogPath + '.')
      && !args[0].startsWith(lockPath) && args[0].endsWith('.tmp')) {
      prepared = true;
      if (workerData.phase === 'renew') {
        const lease = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        Atomics.store(clock, 0, BigInt(lease.expiresAt - 10));
      }
    }
    return result;
  };
  fs.renameSync = (...args) => {
    const result = rename(...args);
    if (args[1] === workerData.catalogPath) {
      published = true; checks = 0;
      if (workerData.phase === 'release') {
        const lease = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        Atomics.store(clock, 0, BigInt(lease.expiresAt - 10));
      }
    }
    return result;
  };
  Date.now = () => {
    const now = Number(Atomics.load(clock, 0)), ownershipRead = leaseRead;
    leaseRead = false;
    const active = workerData.phase === 'renew' ? prepared && !published : published;
    if (!paused && active && ownershipRead && ++checks === 2) {
      paused = true;
      parentPort.postMessage({ paused: true, expiresAt: JSON.parse(fs.readFileSync(lockPath, 'utf8')).expiresAt });
      Atomics.wait(gate, 0, 0);
    }
    return now;
  };
  require('node:module').syncBuiltinESMExports();
  import(workerData.bundleUrl).then(async ({ ArtifactService }) => {
    try {
      const service = new ArtifactService({ root: workerData.root, put: async () => workerData.ref });
      parentPort.postMessage({ version: await service.save(workerData.scope, 'report.txt', new Uint8Array()) });
    } catch (error) {
      parentPort.postMessage({ failure: { name: error.name, code: error.code, message: error.message } });
    } finally { parentPort.close(); }
  }).catch(error => { throw error; });
`;

// Successor holds its lease while we inspect it, using the same deterministic wall clock.
const clockedCatalogWorker = `
  const interval = globalThis.setInterval;
  globalThis.setInterval = (callback, _delay, ...args) => interval(callback, 60_000, ...args);
  const sharedClock = new BigInt64Array(require('node:worker_threads').workerData.clock);
  Date.now = () => Number(Atomics.load(sharedClock, 0));
` + pausedCatalogWorker;

// Stop only after a guard is fully published AND its private temporary has been removed.
// Terminating here leaves the exact interrupted-recovery state without fixture-created lock files.
const interruptedRecoveryWorker = `
  const { parentPort, workerData } = require('node:worker_threads');
  const fs = require('node:fs'), clock = new BigInt64Array(workerData.clock);
  const gate = new Int32Array(workerData.gate), lockPath = workerData.catalogPath + '.lock';
  Date.now = () => Number(Atomics.load(clock, 0));
  const link = fs.linkSync, unlink = fs.unlinkSync;
  let marker, temporary;
  fs.linkSync = (...args) => {
    const result = link(...args);
    if (typeof args[1] === 'string' && args[1].startsWith(lockPath + '.')) {
      temporary = args[0]; marker = args[1];
    }
    return result;
  };
  fs.unlinkSync = (...args) => {
    const result = unlink(...args);
    if (args[0] === temporary) {
      parentPort.postMessage({ path: marker, text: fs.readFileSync(marker, 'utf8'), temporary });
      Atomics.wait(gate, 0, 0);
    }
    return result;
  };
  require('node:module').syncBuiltinESMExports();
  import(workerData.bundleUrl).then(async ({ ArtifactService }) => {
    await new ArtifactService({ root: workerData.root }).listFilenames(workerData.scope);
    throw new Error('recovery finished without publishing a guard');
  }).catch(error => { throw error; });
`;

const interruptedGuardChain = (levels: number) => `
  ${startCatalogWorker()}
  await worker.terminate();
  const clock = new SharedArrayBuffer(8), gate = new SharedArrayBuffer(4);
  const wall = new BigInt64Array(clock);
  Date.now = () => Number(Atomics.load(wall, 0));
  const abandoned = [{ path: lockPath, text: await readFile(lockPath, 'utf8') }];
  for (let level = 0; level < ${levels}; level++) {
    const parent = abandoned.at(-1);
    Atomics.store(wall, 0, BigInt(JSON.parse(parent.text).expiresAt + 1));
    const recovery = new Worker(${JSON.stringify(interruptedRecoveryWorker)}, { eval: true, execArgv: [],
      workerData: { root, scope, catalogPath, bundleUrl, clock, gate } });
    const [created] = await once(recovery, 'message');
    await recovery.terminate();
    if (await readFile(parent.path, 'utf8') !== parent.text) throw new Error('parent changed before interruption');
    abandoned.push(created);
  }
`;

// Keep persisted wall-clock expiries fixed while exhausting the independent acquisition budget.
const acceleratedAcquisitionBudget = `
  const { performance } = await import('node:perf_hooks');
  const timeout = globalThis.setTimeout;
  let elapsed = 0;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => elapsed });
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 25) return timeout(callback, delay, ...args);
    elapsed += delay;
    queueMicrotask(() => callback(...args));
  };
`;

describe("catalog path safety and worker recovery", () => {
  for (const levels of [4, 12]) {
    it(`recovers ${levels} expired nested takeover guards after interrupted workers within one lease period`, { timeout: 15_000 }, async () => {
      await new ArtifactService(store).save(scope, "report.txt", bytes("seed"));
      const result = await catalogProbe(`
        ${interruptedGuardChain(levels)}
        const last = abandoned.at(-1);
        Atomics.store(wall, 0, BigInt(JSON.parse(last.text).expiresAt + 1));
        ${acceleratedAcquisitionBudget}
        // A new service with the real seed ref exercises a write and a catalog read after recovery.
        const recovered = new ArtifactService({ root, put: async () => ref });
        const version = await recovered.save(scope, 'report.txt', new Uint8Array());
        const versions = await recovered.listVersions(scope, 'report.txt');
        const names = abandoned.slice(1).flatMap(record => [record.path, record.temporary]).map(name => path.basename(name));
        process.stdout.write(JSON.stringify({ version, versions, elapsed, levels: abandoned.length - 1,
          longestName: Math.max(...names.map(name => Buffer.byteLength(name, 'utf8'))),
          leaseFiles: (await readdir(root)).filter(name => name.startsWith('.artifact-catalog.json.lock')) }));
      `, 10_000);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      const out = JSON.parse(result.stdout);
      expect(out).toMatchObject({ version: 1, versions: [0, 1], levels, leaseFiles: [] });
      expect(out.elapsed).toBeLessThan(10_000);
      expect(out.longestName).toBeLessThanOrEqual(255);
    });
  }

  for (const levels of [1, 2, 3, 4]) {
    it(`preserves a live takeover guard at level ${levels} and recovers only after its expiry`, { timeout: 15_000 }, async () => {
      await new ArtifactService(store).save(scope, "report.txt", bytes("seed"));
      const result = await catalogProbe(`
        ${interruptedGuardChain(levels)}
        ${acceleratedAcquisitionBudget}
        let failure;
        try { await service.save(scope, 'report.txt', new Uint8Array()); }
        catch (error) { failure = { name: error.name, code: error.code, message: error.message }; }
        const waited = elapsed;
        const retained = await Promise.all(abandoned.map(async record =>
          await readFile(record.path, 'utf8') === record.text));
        const before = JSON.parse(await readFile(catalogPath, 'utf8')).entries[0].versions.map(row => row.version);
        const last = abandoned.at(-1);
        Atomics.store(wall, 0, BigInt(JSON.parse(last.text).expiresAt + 1));
        const fresh = new ArtifactService({ root, put: async () => ref });
        const version = await fresh.save(scope, 'report.txt', new Uint8Array());
        process.stdout.write(JSON.stringify({ failure, waited, retained, before, version,
          recoveredIn: elapsed - waited, versions: await fresh.listVersions(scope, 'report.txt'),
          leaseFiles: (await readdir(root)).filter(name => name.startsWith('.artifact-catalog.json.lock')) }));
      `, 10_000);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      const out = JSON.parse(result.stdout);
      expect(out.failure).toMatchObject({ name: "ArtifactFsError", code: "integrity_failed" });
      expect(out.failure.message).toMatch(/timed out/i);
      expect(out.waited).toBe(60_000);
      expect(out.retained).toEqual(Array.from({ length: levels + 1 }, () => true));
      expect(out).toMatchObject({ before: [0], version: 1, versions: [0, 1], leaseFiles: [] });
      expect(out.recoveredIn).toBeLessThan(10_000);
    });
  }

  for (const [phase, successor] of [["renew", "held"], ["renew", "released"], ["release", "held"]] as const) {
    it(`guards delayed ${phase} after its ownership check against a ${successor} successor lease`, { timeout: 15_000 }, async () => {
      await new ArtifactService(store).save(scope, "report.txt", bytes("seed"));
      const result = await catalogProbe(`
        const clock = new SharedArrayBuffer(8), gate = new SharedArrayBuffer(4);
        const wall = new BigInt64Array(clock), signal = new Int32Array(gate);
        Atomics.store(wall, 0, BigInt(Date.now()));
        Date.now = () => Number(Atomics.load(wall, 0));
        const ref = JSON.parse(await readFile(catalogPath, 'utf8')).entries[0].versions[0].ref;
        const worker = new Worker(${JSON.stringify(delayedLeaseWorker)}, { eval: true, execArgv: [],
          workerData: { root, scope, catalogPath, bundleUrl, ref, clock, gate, phase: ${JSON.stringify(phase)} } });
        const [pause] = await once(worker, 'message');
        if (!pause.paused) throw new Error('holder did not pause at the ownership check');
        Atomics.store(wall, 0, BigInt(pause.expiresAt + 1));
        const winner = [await service.save(scope, 'report.txt', new Uint8Array()),
          await service.save(scope, 'report.txt', new Uint8Array())];
        let successor;
        if (${JSON.stringify(successor)} === 'held') {
          successor = new Worker(${JSON.stringify(clockedCatalogWorker)}, { eval: true, execArgv: [],
            workerData: { root, scope, catalogPath, bundleUrl, ref, clock, pause: 'read' } });
          const [held] = await once(successor, 'message');
          if (held !== 'held') throw new Error('successor did not acquire the lease');
        }
        const before = existsSync(lockPath) ? await readFile(lockPath, 'utf8') : undefined;
        const finished = once(worker, 'message'), exited = once(worker, 'exit');
        Atomics.store(signal, 0, 1); Atomics.notify(signal, 0);
        const [holder] = await finished;
        await exited;
        const after = existsSync(lockPath) ? await readFile(lockPath, 'utf8') : undefined;
        const versions = JSON.parse(await readFile(catalogPath, 'utf8')).entries[0].versions.map(row => row.version);
        let successorResult;
        if (successor) {
          const finished = once(successor, 'message'), exited = once(successor, 'exit');
          successor.postMessage('resume');
          [successorResult] = await finished; await exited;
        }
        process.stdout.write(JSON.stringify({ holder, winner, retained: before === after, versions, successorResult,
          leaseFiles: (await readdir(root)).filter(name => name.startsWith('.artifact-catalog.json.lock')) }));
      `, 10_000);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      const out = JSON.parse(result.stdout);
      expect(out.retained).toBe(true);
      expect(out.winner).toEqual(phase === "renew" ? [1, 2] : [2, 3]);
      expect(out.versions).toEqual(phase === "renew" ? [0, 1, 2] : [0, 1, 2, 3]);
      if (phase === "renew") {
        expect(out.holder).toMatchObject({ failure: { name: "ArtifactFsError", code: "integrity_failed" } });
        expect(out.holder.failure.message).toMatch(/lease/i);
      } else expect(out.holder).toEqual({ version: 1 });
      if (successor === "held") expect(out.successorResult).toEqual({ result: ["report.txt"] });
      expect(out.leaseFiles).toEqual([]);
    });
  }

  it("bounds acquisition by monotonic elapsed time after a terminated holder and wall-clock rollback", { timeout: 15_000 }, async () => {
    const result = await catalogProbe(`
      ${startCatalogWorker()}
      await worker.terminate();
      const held = await readFile(lockPath, 'utf8'), wallStart = Date.now();
      const { performance } = await import('node:perf_hooks');
      const timeout = globalThis.setTimeout;
      let elapsed = 0, polls = 0;
      Date.now = () => wallStart - (polls === 0 ? 0 : 300_000);
      Object.defineProperty(performance, 'now', { configurable: true, value: () => elapsed });
      globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay !== 25) return timeout(callback, delay, ...args);
        elapsed += delay; polls++;
        if (elapsed > 60_000) throw new Error('elapsed acquisition budget exceeded');
        queueMicrotask(() => callback(...args));
      };
      let failure;
      try { await service.listFilenames(scope); }
      catch (error) { failure = { name: error.name, code: error.code, message: error.message }; }
      process.stdout.write(JSON.stringify({ failure, elapsed, polls, retained: await readFile(lockPath, 'utf8') === held }));
    `);
    expect(result, result.stderr).toMatchObject({ exit: 0 });
    const out = JSON.parse(result.stdout);
    expect(out.failure).toMatchObject({ name: "ArtifactFsError", code: "integrity_failed" });
    expect(out.failure.message).toMatch(/timed out/i);
    expect(out.elapsed).toBe(60_000);
    expect(out.polls).toBe(2_400);
    expect(out.retained).toBe(true);
  });

  it("removes a lease temporary when writing fails after exclusive creation and preserves the write error", { timeout: 15_000 }, async () => {
    const result = await catalogProbe(`
      const fs = (await import('node:fs')).default;
      const originalOpen = fs.openSync, close = fs.closeSync, write = fs.writeFileSync;
      const descriptors = new Map(), failure = Object.assign(new Error('fixture write failure'), { code: 'ENOSPC' });
      const isTemporary = name => typeof name === 'string' && name.startsWith(lockPath + '.') && name.endsWith('.tmp');
      fs.openSync = (...args) => { const fd = originalOpen(...args); descriptors.set(fd, args[0]); return fd; };
      fs.closeSync = fd => { descriptors.delete(fd); return close(fd); };
      fs.writeFileSync = (...args) => {
        const target = args[0];
        if (isTemporary(typeof target === 'number' ? descriptors.get(target) : target)) {
          // Match an actual ENOSPC after O_EXCL: an empty file exists even though no path was returned.
          if (typeof target !== 'number') close(originalOpen(target, 'wx', 0o600));
          throw failure;
        }
        return write(...args);
      };
      (await import('node:module')).syncBuiltinESMExports();
      let originalError = false;
      try { await service.listFilenames(scope); } catch (error) { originalError = error === failure; }
      process.stdout.write(JSON.stringify({ originalError, unlocked: !existsSync(lockPath),
        temporary: (await readdir(root)).filter(name => name.startsWith('.artifact-catalog.json.lock.') && name.endsWith('.tmp')) }));
    `);
    expect(result, result.stderr).toMatchObject({ exit: 0 });
    expect(JSON.parse(result.stdout)).toEqual({ originalError: true, unlocked: true, temporary: [] });
  });

  for (const kind of ["symlink", "dangling symlink", "FIFO", "symlink to FIFO", "replaced by FIFO", "oversized", "growing"]) {
    it(`rejects a ${kind} catalog quickly with a typed error and releases the lock`, { timeout: 15_000 }, async (context) => {
      if (kind.includes("FIFO")) {
        const made = spawnSync("mkfifo", [path.join(root, "fifo-target")]);
        if (made.error && (made.error as NodeJS.ErrnoException).code === "ENOENT") { context.skip(); return; }
        expect(made.status).toBe(0);
      }
      const result = await catalogProbe(`
        const kind = ${JSON.stringify(kind)};
        if (kind === 'symlink' || kind === 'dangling symlink') {
          const target = path.join(root, 'target.json');
          if (kind === 'symlink') await writeFile(target, '{"format":1,"entries":[]}');
          await symlink(target, catalogPath);
        } else if (kind === 'FIFO') {
          await rename(path.join(root, 'fifo-target'), catalogPath);
        } else if (kind === 'symlink to FIFO') {
          await symlink(path.join(root, 'fifo-target'), catalogPath);
        } else if (kind === 'replaced by FIFO') {
          await writeFile(catalogPath, '{"format":1,"entries":[]}');
          const fs = (await import('node:fs/promises')).default;
          const original = fs.lstat;
          let replaced = false;
          fs.lstat = async (...args) => {
            const info = await original(...args);
            if (args[0] === catalogPath && !replaced) {
              replaced = true;
              await rename(path.join(root, 'fifo-target'), catalogPath);
            }
            return info;
          };
          (await import('node:module')).syncBuiltinESMExports();
        } else {
          const handle = await open(catalogPath, 'w');
          await handle.truncate(16 * 1024 * 1024 + 1);
          await handle.close();
          if (kind === 'growing') {
            const fs = (await import('node:fs/promises')).default;
            const original = fs.open;
            fs.open = async (...args) => {
              const handle = await original(...args);
              const stat = handle.stat.bind(handle);
              handle.stat = async (...statArgs) => {
                const info = await stat(...statArgs);
                if (args[0] === catalogPath) info.size = 0; // grew after the size check
                return info;
              };
              return handle;
            };
            (await import('node:module')).syncBuiltinESMExports();
          }
        }
        const started = Date.now();
        let failure;
        try { await service.listFilenames(scope); }
        catch (error) { failure = { name: error.name, code: error.code }; }
        const elapsed = Date.now() - started, unlocked = !existsSync(lockPath);
        await rm(catalogPath);
        const recovered = await service.listFilenames(scope);
        process.stdout.write(JSON.stringify({ failure, elapsed, unlocked, recovered }));
      `);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      const out = JSON.parse(result.stdout);
      expect(out.failure).toEqual({ name: "ArtifactFsError", code: kind === "oversized" || kind === "growing" ? "content_too_large" : "integrity_failed" });
      expect(out.elapsed).toBeLessThan(2_000);
      expect(out.unlocked).toBe(true);
      expect(out.recovered).toEqual([]);
    });
  }

  for (const contender of ["worker", "forked process"] as const) {
    it(`recovers a terminated worker's catalog lease in surviving ${contender}s within one lease period`, { timeout: 22_000 }, async () => {
      await new ArtifactService(store).save(scope, "report.txt", bytes("seed"));
      const result = await catalogProbe(`
        ${startCatalogWorker()}
        const held = JSON.parse(await readFile(lockPath, 'utf8'));
        await worker.terminate(); // The owner process deliberately remains alive.
        const fixture = path.join(root, 'contender.mjs');
        await writeFile(fixture, ${JSON.stringify(catalogContender)});
        const started = Date.now(), data = { root, scope, bundleUrl };
        const contenders = Array.from({ length: 3 }, () => ${JSON.stringify(contender)} === 'worker'
          ? new Worker(pathToFileURL(fixture), { workerData: data, execArgv: [] })
          : fork(fixture, [JSON.stringify(data)], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
        const results = await Promise.all(contenders.map(async child => {
          const exited = once(child, 'exit');
          const [message] = await once(child, 'message');
          await exited;
          return message;
        }));
        const elapsed = Date.now() - started;
        process.stdout.write(JSON.stringify({ held, results, elapsed, ownerPid: process.pid,
          versions: await service.listVersions(scope, 'report.txt'), unlocked: !existsSync(lockPath) }));
      `, 18_000);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      const out = JSON.parse(result.stdout);
      expect(out.held).toMatchObject({ token: expect.any(String), pid: out.ownerPid, host: expect.any(String), expiresAt: expect.any(Number) });
      expect(out.results.map((row: { version: number }) => row.version).sort()).toEqual([1, 2, 3]);
      expect(out.results.every((row: { pid: number }) => contender === "worker" ? row.pid === out.ownerPid : row.pid !== out.ownerPid)).toBe(true);
      expect(out.elapsed).toBeLessThan(13_000);
      expect(out.versions).toEqual([0, 1, 2, 3]);
      expect(out.unlocked).toBe(true);
    });
  }

  it("renews a live slow holder across three lease periods without admitting a waiter", { timeout: 45_000 }, async () => {
    const result = await catalogProbe(`
      ${startCatalogWorker()}
      const before = JSON.parse(await readFile(lockPath, 'utf8'));
      let completed = false;
      const waiting = service.listFilenames(scope).then(names => { completed = true; return { names }; },
        error => { completed = true; return { failure: error.message }; });
      await new Promise(resolve => setTimeout(resolve, 31_000));
      const after = JSON.parse(await readFile(lockPath, 'utf8'));
      const stole = completed || after.token !== before.token;
      const finished = once(worker, 'message');
      const exited = once(worker, 'exit');
      worker.postMessage('resume');
      const [holder] = await finished;
      await exited;
      process.stdout.write(JSON.stringify({ stole, before, after, holder, waiter: await waiting,
        unlocked: !existsSync(lockPath) }));
    `, 40_000);
    expect(result, result.stderr).toMatchObject({ exit: 0 });
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({ stole: false, holder: { result: [] }, waiter: { names: [] }, unlocked: true });
    expect(out.after.expiresAt).toBeGreaterThan(out.before.expiresAt + 20_000);
  });

  it("fences a replaced holder before publication and preserves the winner's versions", { timeout: 15_000 }, async () => {
    await new ArtifactService(store).save(scope, "report.txt", bytes("seed"));
    const result = await catalogProbe(`
      ${startCatalogWorker("write")}
      const holder = JSON.parse(await readFile(lockPath, 'utf8'));
      const replacement = lockPath + '.fixture';
      await writeFile(replacement, JSON.stringify({ ...holder, token: 'fixture-expired-owner', expiresAt: 0 }));
      await rename(replacement, lockPath);
      const winner = [await service.save(scope, 'report.txt', new Uint8Array()),
        await service.save(scope, 'report.txt', new Uint8Array())];
      const finished = once(worker, 'message'), exited = once(worker, 'exit');
      worker.postMessage('resume');
      const [loser] = await finished;
      await exited;
      process.stdout.write(JSON.stringify({ winner, loser, versions: await service.listVersions(scope, 'report.txt'),
        unlocked: !existsSync(lockPath) }));
    `, 10_000);
    expect(result, result.stderr).toMatchObject({ exit: 0 });
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({ winner: [1, 2], loser: { failure: { name: "ArtifactFsError", code: "integrity_failed" } }, versions: [0, 1, 2], unlocked: true });
    expect(out.loser.failure.message).toMatch(/lease/i);
  });

  for (const change of ["expired", "replaced"] as const) {
    it(`never renews or releases a ${change} lease after ownership is lost`, { timeout: 15_000 }, async () => {
      await new ArtifactService(store).save(scope, "report.txt", bytes("seed"));
      const result = await catalogProbe(`
        ${startCatalogWorker("write")}
        const holder = JSON.parse(await readFile(lockPath, 'utf8'));
        const replacement = JSON.stringify({ ...holder,
          token: ${JSON.stringify(change)} === 'expired' ? holder.token : 'fixture-live-winner',
          expiresAt: ${JSON.stringify(change)} === 'expired' ? 0 : Date.now() + 10_000 });
        await writeFile(lockPath + '.fixture', replacement);
        await rename(lockPath + '.fixture', lockPath);
        // Exercise the timer callback as well as the immediate pre-publication check.
        await new Promise(resolve => setTimeout(resolve, 2_500));
        const finished = once(worker, 'message'), exited = once(worker, 'exit');
        worker.postMessage('resume');
        const [loser] = await finished;
        await exited;
        const retained = await readFile(lockPath, 'utf8') === replacement;
        await rm(lockPath);
        process.stdout.write(JSON.stringify({ loser, retained, versions: await service.listVersions(scope, 'report.txt'),
          next: await service.save(scope, 'report.txt', new Uint8Array()) }));
      `, 10_000);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      expect(JSON.parse(result.stdout)).toMatchObject({ loser: { failure: { name: "ArtifactFsError", code: "integrity_failed" } },
        retained: true, versions: [0], next: 1 });
    });
  }

  it("rejects inherited lease identity and expiry fields instead of using them for takeover", { timeout: 15_000 }, async () => {
    const result = await catalogProbe(`
      await writeFile(lockPath, '{}');
      const fields = { token: 'inherited-owner', pid: process.pid, host: 'fixture', expiresAt: 0 };
      const originals = Object.keys(fields).map(key => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)]);
      let failure;
      try {
        for (const [key, value] of Object.entries(fields)) Object.defineProperty(Object.prototype, key, { configurable: true, value });
        try { await service.listFilenames(scope); }
        catch (error) { failure = { name: error.name, code: error.code }; }
      } finally {
        for (const [key, original] of originals) {
          if (original === undefined) Reflect.deleteProperty(Object.prototype, key);
          else Object.defineProperty(Object.prototype, key, original);
        }
      }
      await rm(lockPath, { force: true });
      process.stdout.write(JSON.stringify({ failure, recovered: await service.listFilenames(scope) }));
    `);
    expect(result, result.stderr).toMatchObject({ exit: 0 });
    expect(JSON.parse(result.stdout)).toEqual({ failure: { name: "ArtifactFsError", code: "integrity_failed" }, recovered: [] });
  });

  for (const caller of ["main thread", "worker"]) {
    it(`does not use temporary IPC paths for a ${caller} with a non-writable TMPDIR`, { timeout: 15_000 }, async () => {
      const result = await catalogProbe(`
        const temp = path.join(root, 'read-only-temp');
        await mkdir(temp, { mode: 0o500 });
        process.env.TMPDIR = temp;
        const noTemp = ${JSON.stringify(`
          const os = require('node:os'), net = require('node:net');
          // Also catch use under a privileged CI uid that can bypass directory permissions.
          os.tmpdir = () => { throw new Error('unexpected tmpdir use'); };
          net.createServer = () => { throw new Error('unexpected IPC endpoint'); };
          require('node:module').syncBuiltinESMExports();
        `)};
        let names;
        try {
          if (${JSON.stringify(caller)} === 'worker') {
            const source = noTemp + ${JSON.stringify(`
              const { parentPort, workerData } = require('node:worker_threads');
              import(workerData.bundleUrl).then(async ({ ArtifactService }) => {
                const names = await new ArtifactService({ root: workerData.root }).listFilenames(workerData.scope);
                parentPort.postMessage(names); parentPort.close();
              }).catch(error => { throw error; });
            `)};
            const worker = new Worker(source, { eval: true, execArgv: [], workerData: { root, scope, bundleUrl } });
            const exited = once(worker, 'exit');
            [names] = await once(worker, 'message');
            await exited;
          } else {
            const require = (await import('node:module')).createRequire(bundleUrl);
            new Function('require', noTemp)(require);
            names = await service.listFilenames(scope);
          }
          process.stdout.write(JSON.stringify({ names, tempFiles: await readdir(temp), unlocked: !existsSync(lockPath) }));
        } finally { await chmod(temp, 0o700); }
      `);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      expect(JSON.parse(result.stdout)).toEqual({ names: [], tempFiles: [], unlocked: true });
    });
  }

  for (const kind of ["symlink", "dangling symlink", "FIFO", "symlink to FIFO", "replaced by FIFO", "oversized", "growing"]) {
    it(`rejects a ${kind} lease record with a bounded typed error`, { timeout: 15_000 }, async (context) => {
      if (kind.includes("FIFO")) {
        const made = spawnSync("mkfifo", [path.join(root, "fifo-target")]);
        if (made.error && (made.error as NodeJS.ErrnoException).code === "ENOENT") { context.skip(); return; }
        expect(made.status).toBe(0);
      }
      const result = await catalogProbe(`
        const kind = ${JSON.stringify(kind)};
        const record = JSON.stringify({ token: 'fixture-owner', pid: process.pid, host: 'fixture', expiresAt: 0 });
        if (kind === 'symlink' || kind === 'dangling symlink') {
          const target = path.join(root, 'lease-target.json');
          if (kind === 'symlink') await writeFile(target, record);
          await symlink(target, lockPath);
        } else if (kind === 'FIFO') {
          await rename(path.join(root, 'fifo-target'), lockPath);
        } else if (kind === 'symlink to FIFO') {
          await symlink(path.join(root, 'fifo-target'), lockPath);
        } else if (kind === 'replaced by FIFO') {
          await writeFile(lockPath, record);
          const fs = (await import('node:fs')).default;
          const original = fs.lstatSync;
          let replaced = false;
          fs.lstatSync = (...args) => {
            const info = original(...args);
            if (args[0] === lockPath && !replaced) {
              replaced = true; fs.renameSync(path.join(root, 'fifo-target'), lockPath);
            }
            return info;
          };
          (await import('node:module')).syncBuiltinESMExports();
        } else {
          const handle = await open(lockPath, 'w');
          await handle.truncate(4097);
          await handle.close();
          if (kind === 'growing') {
            const fs = (await import('node:fs')).default, stat = fs.fstatSync;
            fs.fstatSync = (...args) => { const info = stat(...args); info.size = 0; return info; };
            (await import('node:module')).syncBuiltinESMExports();
          }
        }
        const started = Date.now();
        let failure;
        try { await service.listFilenames(scope); }
        catch (error) { failure = { name: error.name, code: error.code }; }
        const elapsed = Date.now() - started;
        await rm(lockPath);
        const recovered = await service.listFilenames(scope);
        process.stdout.write(JSON.stringify({ failure, elapsed, recovered }));
      `);
      expect(result, result.stderr).toMatchObject({ exit: 0 });
      const out = JSON.parse(result.stdout);
      expect(out.failure).toEqual({ name: "ArtifactFsError", code: kind === "oversized" || kind === "growing" ? "content_too_large" : "integrity_failed" });
      expect(out.elapsed).toBeLessThan(2_000);
      expect(out.recovered).toEqual([]);
    });
  }
});

describe("runtime artifact context", () => {
  it("lets a tool save load list and delete with the run's captured identity, not metadata or mutated context", async () => {
    const artifacts = new ArtifactService(store);
    const model = scriptedModel({ turns: [
      { toolCalls: [{ id: "save-1", name: "save_report", arguments: {} }] }, "done"
    ] });
    const tools = new ToolRegistry().register({
      name: "save_report", description: "Save a report", inputSchema: { type: "object", properties: {} },
      execute: async (_args, context) => {
        expect(context.artifacts).toBeDefined();
        Object.assign(context, { userId: "changed", orgId: "changed", workspaceId: "changed", sessionId: "changed" });
        const bound = context.artifacts!;
        const version = await bound.save("report.txt", bytes("tool output"), { mimeType: "text/plain" });
        const loaded = await bound.load("report.txt");
        expect(await bound.listFilenames()).toEqual(["report.txt"]);
        expect(await bound.listVersions("report.txt")).toEqual([0]);
        await bound.save("temporary.txt", bytes("delete me"));
        await bound.delete("temporary.txt");
        expect(await bound.load("temporary.txt")).toBeUndefined();
        return { version, text: text(loaded?.bytes) ?? "missing" };
      }
    });
    const runtime = new OmegaRuntime({
      tools, providers: new ProviderRegistry().register(model), autoTracing: false,
      artifactService: artifacts, artifactAppName: scope.appName
    });
    const agent: AgentSpec = {
      id: "writer", name: "Writer", model: model.id, instructions: "Use save_report.", tools: ["save_report"]
    };
    const result = await runtime.run(agent, {
      input: "save", sessionId: scope.sessionId, userId: scope.userId, orgId: scope.orgId, workspaceId: scope.workspaceId,
      metadata: { appName: "forged", orgId: "forged", workspaceId: "forged" }
    });
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { version: 0, text: "tool output" } });
    expect(text((await artifacts.load(scope, "report.txt"))?.bytes)).toBe("tool output");
    expect(await artifacts.load({ ...scope, appName: "forged" }, "report.txt")).toBeUndefined();
    expect(await artifacts.load({ ...scope, orgId: "changed" }, "report.txt")).toBeUndefined();
    expect(await artifacts.load({ appName: scope.appName, userId: scope.userId, sessionId: scope.sessionId }, "report.txt"))
      .toBeUndefined();
  });
});

// review #3008 (P2): a legacy catalog row with malformed optional ref fields stays readable; only new puts are strict.
describe("ArtifactService legacy catalog reload", () => {
  it("drops malformed legacy optional ref fields on reload instead of rejecting the catalog", async () => {
    const artifacts = new ArtifactService(store, { catalog: "auto" });
    await artifacts.save(scope, "legacy.txt", bytes("legacy"));
    await artifacts.save(scope, "other.txt", bytes("other"));
    const file = path.join(root, ".artifact-catalog.json");
    const stored = JSON.parse(await readFile(file, "utf8"));
    const rows = JSON.stringify(stored);
    // Mutate the first stored ref the way an old writer persisted a Date metadata value (a string).
    let mutated = false;
    const walk = (value: unknown): void => {
      if (mutated || value === null || typeof value !== "object") return;
      if (!Array.isArray(value) && (value as { protocol?: unknown }).protocol !== undefined && (value as { sha256?: unknown }).sha256 !== undefined) {
        (value as Record<string, unknown>).metadata = "2026-01-01T00:00:00.000Z";
        (value as Record<string, unknown>).uri = 7;
        mutated = true; return;
      }
      for (const item of Object.values(value as object)) walk(item);
    };
    walk(stored);
    expect(mutated).toBe(true);
    expect(JSON.stringify(stored)).not.toBe(rows);
    await writeFile(file, JSON.stringify(stored));
    const reopened = new ArtifactService(store, { catalog: "auto" });
    expect((await reopened.listFilenames(scope)).sort()).toEqual(["legacy.txt", "other.txt"]);
    expect(text((await reopened.load(scope, "legacy.txt"))?.bytes)).toBe("legacy");
    expect(text((await reopened.load(scope, "other.txt"))?.bytes)).toBe("other");
    const ref = (await reopened.load(scope, "legacy.txt"))?.ref as Record<string, unknown> | undefined;
    expect(ref?.metadata).toBeUndefined();
    expect(ref?.uri).toBeUndefined();
    // review #3295 (P3): an unrelated save rewrites the catalog without re-publishing the malformed fields.
    await reopened.save(scope, "third.txt", bytes("third"));
    const rewritten = JSON.stringify(JSON.parse(await readFile(file, "utf8")));
    expect(rewritten).not.toContain("2026-01-01T00:00:00.000Z");
    const again = new ArtifactService(store, { catalog: "auto" });
    expect((await again.listFilenames(scope)).sort()).toEqual(["legacy.txt", "other.txt", "third.txt"]);
  });

  // review #3295 (P2): legacy metadata whose snapshot cannot be taken is dropped, not fatal.
  it("drops legacy metadata whose snapshot throws on reload", async () => {
    const artifacts = new ArtifactService(store, { catalog: "auto" });
    await artifacts.save(scope, "legacy.txt", bytes("legacy"));
    const file = path.join(root, ".artifact-catalog.json");
    // Deep enough to overflow a recursive copy, written as text: JSON.parse (iterative in V8) accepts it.
    const depth = 200_000;
    const deepText = '{"a":'.repeat(depth) + "{}" + "}".repeat(depth);
    const stored = JSON.parse(await readFile(file, "utf8"));
    let mutated = false;
    const walk = (value: unknown): void => {
      if (mutated || value === null || typeof value !== "object") return;
      if (!Array.isArray(value) && (value as { sha256?: unknown }).sha256 !== undefined) { (value as Record<string, unknown>).metadata = "__DEEP_METADATA__"; mutated = true; return; }
      for (const item of Object.values(value as object)) walk(item);
    };
    walk(stored);
    expect(mutated).toBe(true);
    await writeFile(file, JSON.stringify(stored).replace('"__DEEP_METADATA__"', deepText));
    const reopened = new ArtifactService(store, { catalog: "auto" });
    expect(text((await reopened.load(scope, "legacy.txt"))?.bytes)).toBe("legacy");
    expect(((await reopened.load(scope, "legacy.txt"))?.ref as Record<string, unknown> | undefined)?.metadata).toBeUndefined();
  });
});
