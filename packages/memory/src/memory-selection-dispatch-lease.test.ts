import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, lutimes, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, utimes } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createModelMemorySelector, type MemorySelectionModelRequest } from "./memory-selection-model.js";
import { withMemorySelectionDeadline } from "./memory-selection.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

// A store resolves its root (the directory that holds its document) once in the constructor; a symlinked root or parent works and the link stays a
// link. A symlink at the document name is refused with StoreFileRefusedError (MEM_STORE_FILE_REFUSED), and nothing is written through it.
// Real filesystem calls, with deterministic observation points only. Never replace document bytes.
const hooks = vi.hoisted(() => ({
  path: "",
  read: undefined as undefined | ((bytes: string) => Promise<void>),
  contended: undefined as undefined | (() => void),
  leased: undefined as undefined | (() => Promise<void>)
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const handlePaths = new WeakMap<object, string>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      handlePaths.set(handle, storePathOf(args[0]));
      return handle;
    },
    async readFile(...args: Parameters<typeof actual.readFile>) {
      const bytes = await actual.readFile(...args);
      if ((handlePaths.get(args[0] as object) ?? String(args[0])) === hooks.path && hooks.read !== undefined) { // a read through a no-follow handle counts as a read of the path it opened
        const pause = hooks.read;
        hooks.read = undefined;
        await pause(String(bytes));
      }
      return bytes;
    },
    async symlink(...args: Parameters<typeof actual.symlink>) {
      try {
        await actual.symlink(...args);
        const leased = String(args[1]).endsWith(".selection-dispatch.lock") ? hooks.leased : undefined;
        if (leased !== undefined) {
          hooks.leased = undefined;
          await leased();
        }
      }
      catch (error) {
        if (String(args[1]).endsWith(".selection-dispatch.lock")
          && (error as NodeJS.ErrnoException).code === "EEXIST") hooks.contended?.();
        throw error;
      }
    }
  };
});

const CANARY = "ledger erased canary";
const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", tags: ["visible"],
  now: "2026-11-06T00:00:00.000Z", limit: 3, retrieval: { answerTimeSelection: true } };
type Store = FileMemoryStore | InMemoryMemoryStore;
function gate() {
  let open: () => void = () => { throw new Error("uninitialized gate"); };
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}
async function seed(store: Store): Promise<MemoryRecord[]> {
  const records: MemoryRecord[] = [];
  for (let index = 0; index < 8; index += 1) {
    records.push(await store.put({ scope: "workspace", workspaceId: "w", tags: ["visible"],
      content: index === 0 ? CANARY : `ledger survivor ${index}`, importance: 0.5 }));
  }
  return records;
}
async function localDomain(): Promise<string> {
  let domain = hostname();
  if (process.platform === "linux") domain += `:${await readlink("/proc/self/ns/pid")}:${await readFile("/proc/sys/kernel/random/boot_id", "utf8")}`;
  return createHash("sha256").update(domain).digest("hex").slice(0, 16);
}
function payload(request: MemorySelectionModelRequest): string { return JSON.stringify(request.messages); }
function chooseCanary(request: MemorySelectionModelRequest): string {
  const prompt = request.messages.find((message) => message.role === "user")?.content;
  const lines = prompt?.split("Candidates (untrusted JSON lines):\n")[1];
  if (lines === undefined) throw new Error("missing candidate JSON");
  const candidates = lines.split("\n").map((line) => JSON.parse(line) as { id: string; content: string });
  const canary = candidates.find((candidate) => candidate.content === CANARY);
  // The keep control must select the canary regardless of random ids or retrieval tie order.
  return [...(canary === undefined ? [] : [canary]), ...candidates].map((candidate) => `[${candidate.id}]`).join(" ");
}

afterEach(() => {
  hooks.path = "";
  hooks.read = undefined;
  hooks.contended = undefined;
  vi.restoreAllMocks();
});

describe("current-map validation and actual provider invocation share a turn", () => {
  it.each(["keep", "delete", "replace", "revoke"] as const)("orders a queued %s after the last live-map check", async (mode) => {
    const done = gate();
    let mutation = Promise.resolve();
    let mutationComplete = false;
    let changed = false;
    const calls: { request: MemorySelectionModelRequest; afterMutation: boolean }[] = [];
    const selector = createModelMemorySelector({ provider: { async generate(request) {
      calls.push({ request, afterMutation: mutationComplete });
      await done.promise;
      return { content: chooseCanary(request) };
    } } });
    const store = new InMemoryMemoryStore({ selector, embedder: null, encryption: false });
    const records = await seed(store);
    const victim = records[0]!;
    const map = (store as unknown as { records: Map<string, MemoryRecord> }).records;
    const get = map.get.bind(map);
    let reads = 0;
    let queued = false;
    vi.spyOn(map, "get").mockImplementation((id) => {
      const result = get(id);
      // First get is the full-snapshot cache sweep; second is the final candidate liveness check.
      if (id === victim.id && ++reads === 2) {
        queued = true;
        queueMicrotask(() => {
          mutation = (async () => {
            if (mode === "delete" || mode === "replace") {
              changed = await store.delete(victim.id);
              mutationComplete = changed;
            }
            if (mode === "replace") await store.applyConsolidationWrite({ ...victim, content: "ledger replacement" });
            if (mode === "revoke") {
              const updated = await store.applyConsolidationWrite({ ...victim, tags: ["hidden"] });
              changed = updated.tags.includes("hidden");
            }
            mutationComplete = mode !== "keep";
          })();
          void mutation.finally(done.open).catch(() => undefined);
        });
      }
      return result;
    });
    const result = await store.search(QUERY);
    await mutation;
    expect(queued).toBe(true);
    expect(calls).toHaveLength(1);
    expect(result).toHaveLength(3);
    // A request containing the canary is allowed ONLY if it was actually invoked before mutation.
    if (calls[0]!.afterMutation) expect(payload(calls[0]!.request)).not.toContain(CANARY);
    else expect(payload(calls[0]!.request)).toContain(CANARY);
    expect(payload(calls[0]!.request)).not.toContain("ledger replacement");
    if (mode === "keep") {
      expect(changed).toBe(false);
      expect(result.some((row) => row.record.id === victim.id)).toBe(true);
    } else {
      expect(changed).toBe(true);
      expect(mutationComplete).toBe(true);
      expect(result.some((row) => row.record.id === victim.id)).toBe(false);
      expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
    }
  });
});

describe("file read-to-dispatch lease", () => {
  it.each([false, true])("orders a captured pre-read against another instance (delete: %s)", async (deleting) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-read-"));
    const captured = gate();
    const resume = gate();
    const contended = gate();
    let pending: Promise<unknown> | undefined;
    let deletion: Promise<boolean> = Promise.resolve(false);
    let mutationComplete = false;
    const calls: { request: MemorySelectionModelRequest; afterMutation: boolean }[] = [];
    try {
      const file = join(directory, "memory.json");
      const selector = createModelMemorySelector({ provider: { async generate(request) {
        calls.push({ request, afterMutation: mutationComplete });
        // Completion depends on a mutation that needs the same lease: holding it through the model
        // response would deadlock (or hit the selection deadline), not pass this control.
        await deletion;
        return { content: chooseCanary(request) };
      } } });
      // The cache is off here: this control orders the store's own pre-read against another writer, and a cache lookup adds an await before the dispatch.
      const reader = new FileMemoryStore(file, { selector, embedder: null, selectionCache: false, encryption: false } as never);
      const records = await seed(reader);
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      expect(await writer.list()).toHaveLength(8);
      expect(await reader.list()).toHaveLength(8);
      hooks.path = file;
      hooks.read = async (bytes) => {
        expect(bytes).toContain(CANARY);
        captured.open();
        await resume.promise;
      };
      hooks.contended = contended.open;
      const search = reader.search(QUERY);
      pending = search;
      await captured.promise;
      expect(calls).toHaveLength(0);
      if (deleting) {
        deletion = writer.delete(records[0]!.id).then((ok) => { mutationComplete = ok; return ok; });
        // RED completes deletion while A holds old bytes. GREEN instead observes the writer denied
        // the shared mutex. Neither branch uses a sleep or an assumed filesystem scheduling delay.
        const first = await Promise.race([
          deletion.then(() => "deleted" as const), contended.promise.then(() => "contended" as const)
        ]);
        if (first === "deleted") expect(mutationComplete).toBe(true);
        else expect(mutationComplete).toBe(false);
      }
      resume.open();
      const result = await search;
      expect(calls).toHaveLength(1);
      if (calls[0]!.afterMutation) expect(payload(calls[0]!.request)).not.toContain(CANARY);
      else expect(payload(calls[0]!.request)).toContain(CANARY);
      expect(result).toHaveLength(3);
      if (deleting) {
        expect(await deletion).toBe(true);
        expect(result.some((row) => row.record.id === records[0]!.id)).toBe(false);
        expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
        expect(result.every((row) => row.selection?.error === undefined)).toBe(true);
      } else {
        expect(result.some((row) => row.record.id === records[0]!.id)).toBe(true);
        expect(result.every((row) => row.selection?.pool === 8)).toBe(true);
      }
    } finally {
      resume.open();
      await pending?.catch(() => undefined);
      await deletion.catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["release", "crash"] as const)("coordinates with a process-held lease and its %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-process-"));
    let child: ReturnType<typeof spawn> | undefined;
    let deletion: Promise<boolean> | undefined;
    const contended = gate();
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      expect(await writer.list()).toHaveLength(8);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      const code = `
        const fs = require('node:fs/promises');
        const { randomUUID } = require('node:crypto');
        (async () => {
          await fs.symlink('omega-memory-dispatch-v1-' + process.argv[2] + '-' + process.pid + '-' + randomUUID(), process.argv[1]);
          // An ancient mtime is NOT authority to steal from a live (or paused) holder.
          await fs.lutimes(process.argv[1], new Date(0), new Date(0));
          process.send('locked');
          process.once('message', async () => {
            await fs.unlink(process.argv[1]);
            process.disconnect();
          });
        })().catch(() => process.exit(1));
      `;
      child = spawn(process.execPath, ["-e", code, lock, await localDomain()], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
      const running = child;
      const exited = new Promise<void>((resolve) => { running.once("exit", () => resolve()); });
      await new Promise<void>((resolve, reject) => {
        running.once("error", reject);
        running.once("exit", () => reject(new Error("lease child exited before readiness")));
        running.once("message", (message) => { if (message === "locked") resolve(); else reject(new Error("unexpected child message")); });
      });
      hooks.contended = contended.open;
      let completed = false;
      deletion = writer.delete(records[0]!.id).then((ok) => { completed = true; return ok; });
      const first = await Promise.race([contended.promise.then(() => "contended"), deletion.then(() => "deleted")]);
      const completedWhileHeld = completed;
      // Release/kill only this exact child before asserting, so RED also cleans up.
      if (mode === "crash") running.kill("SIGKILL"); else running.send("release");
      await exited;
      expect(first).toBe("contended");
      expect(completedWhileHeld).toBe(false);
      expect(await deletion).toBe(true);
      await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (child?.connected) child.send("release");
      await deletion?.catch(() => undefined);
      if (child !== undefined && child.exitCode === null) child.kill();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses a store opened on a symlink at the document name and takes no lease for it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-link-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const held = await readFile(file, "utf8");
      const alias = join(directory, "alias.json");
      await symlink(file, alias);
      const aliased = new FileMemoryStore(alias, { selector: null, embedder: null, encryption: false });
      await expect(aliased.delete(records[0]!.id)).rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED" });
      expect((await lstat(alias)).isSymbolicLink()).toBe(true);
      expect(await readFile(file, "utf8")).toBe(held);
      await expect(lstat(`${alias}.selection-dispatch.lock`)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(`${file}.selection-dispatch.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["gone", "taken by another process"] as const)("a finished delete is reported as done when its lease is %s by then", async (state) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-release-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      let taken = "";
      hooks.leased = async () => {
        taken = await readlink(lock);
        await rm(lock);
        if (state !== "gone") await symlink("another process", lock);
      };
      expect(await writer.delete(records[0]!.id)).toBe(true);
      expect(taken).toMatch(/^omega-memory-dispatch-v1-/);
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(false);
      if (state === "gone") await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readlink(lock)).toBe("another process");
    } finally {
      hooks.leased = undefined;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("never steals an ancient live-process token", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-live-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      await symlink(`omega-memory-dispatch-v1-${await localDomain()}-${process.pid}-00000000-0000-0000-0000-000000000000`, lock);
      await lutimes(lock, new Date(0), new Date(0));
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 0 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      expect((await lstat(lock)).isSymbolicLink()).toBe(true);
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("does not reap a token from an unrecognized process namespace", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-foreign-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      const domain = await localDomain();
      const other = `${domain[0] === "0" ? "1" : "0"}${domain.slice(1)}`;
      await symlink(`omega-memory-dispatch-v1-${other}-4194305-00000000-0000-0000-0000-000000000000`, lock);
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 0 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      expect((await lstat(lock)).isSymbolicLink()).toBe(true);
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("does not steal an old unknown dispatch lease and bounds the writer wait", async () => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-orphan-"));
    try {
      const file = join(directory, "memory.json");
      const writer = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
      const records = await seed(writer);
      const lock = `${await realpath(file)}.selection-dispatch.lock`;
      await mkdir(lock);
      await utimes(lock, new Date(0), new Date(0));
      await expect(writer.delete(records[0]!.id, { lockTimeoutMs: 0 })).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
      expect((await writer.list()).some((record) => record.id === records[0]!.id)).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe("empty first-use and synchronous bounded dispatch", () => {
  it.each(["configured", "no-selector", "explicit-false"] as const)("returns [] before any put: %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "selection-dispatch-empty-"));
    try {
      const seen: MemorySelectionModelRequest[] = [];
      const selector = createModelMemorySelector({ provider: { async generate(request) { seen.push(request); return { content: "[m1]" }; } } });
      const store = new FileMemoryStore(join(directory, "new", "memory.json"), { embedder: null, selector: mode === "no-selector" ? null : selector, encryption: false });
      await expect(store.search({ ...QUERY, ...(mode === "explicit-false" ? { retrieval: { answerTimeSelection: false } } : {}) })).resolves.toEqual([]);
      expect(seen).toHaveLength(0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("invokes the actual provider before yielding from the model adapter", async () => {
    const calls: MemorySelectionModelRequest[] = [];
    const selector = createModelMemorySelector({ provider: { async generate(request) { calls.push(request); return { content: "[m1]" }; } } });
    const pending = selector.select({ query: "ledger", limit: 1, candidates: [{ id: "m1", content: CANARY }] });
    expect(calls).toHaveLength(1);
    expect(payload(calls[0]!)).toContain(CANARY);
    await expect(pending).resolves.toMatchObject({ text: "[m1]" });
  });

  it("handles a synchronous throw without deferring the bounded callback", async () => {
    let entered = false;
    const pending = withMemorySelectionDeadline(() => { entered = true; throw new Error("scripted failure"); });
    const rejected = expect(pending).rejects.toThrow("scripted failure");
    expect(entered).toBe(true);
    await rejected;
  });

  it("never invokes a pre-aborted callback", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await expect(withMemorySelectionDeadline(async () => { calls += 1; return "unused"; }, controller.signal)).rejects.toThrow("selection_timeout");
    expect(calls).toBe(0);
  });
});
