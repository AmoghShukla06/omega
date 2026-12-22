/**
 * A write's merge is authoritative. A FileMemoryStore read that started earlier, read an OLDER document
 * and resolves while the write's own merge read is still in flight must not make the write build on that
 * older document: the write holds the lock, so what IT read is the newest document, and building on the
 * older one would erase another writer's record. Driven deterministically: `readFile` of the store file is
 * gated so the stale read resolves exactly inside that window, and a live peer's lock holds the write back
 * while the peer publishes two documents (real files, real lock).
 */
import { readFile as readFileNow, rename, rm, utimes, writeFile } from "node:fs/promises";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type Gate = { readonly target: string; readonly entered: Promise<void>; enter(): void; release(): void; readonly released: Promise<void> };
let armed: Gate | undefined;
/** The next `readFile` of `target` reads the file NOW but resolves only when the gate is released. */
function arm(target: string): Gate {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  armed = { target, entered, enter, release, released };
  return armed;
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("./held-directory.test-support.js");
  const gatedReadFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const result = await actual.readFile(...args);
    const gate = armed;
    if (gate !== undefined && (handlePaths.get(args[0] as object) ?? String(args[0])) === gate.target) { // a read through a no-follow handle counts as a read of the path it opened
      armed = undefined;
      gate.enter();
      await gate.released;
    }
    return result;
  }) as typeof actual.readFile;
  const handlePaths = new WeakMap<object, string>();
  const recordedOpen = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    handlePaths.set(handle, storePathOf(args[0]));
    return handle;
  }) as typeof actual.open;
  return { ...actual, default: { ...actual, readFile: gatedReadFile, open: recordedOpen }, readFile: gatedReadFile, open: recordedOpen };
});

const { FileMemoryStore } = await import("./stores/memory.js");

const dirs: string[] = [];
afterEach(async () => {
  armed = undefined;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const note = (content: string) => ({ scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, content, tags: [], importance: 0.5 });
const store = (file: string) => new FileMemoryStore(file, { embedder: null, selector: null, graph: false, encryption: false });

describe("FileMemoryStore: a write builds on what its own merge read", () => {
  it("a stale read resolving during the write's merge read does not erase a record another writer published", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-flush-merge-race-")));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const a = store(file);
    await a.put(note("SEED"));

    // The peer's two documents, made by a real store on a copy: C1 adds Y, C2 adds Y and X.
    const peerFile = path.join(dir, "peer.json");
    await writeFile(peerFile, await readFileNow(file, "utf8"));
    const peer = store(peerFile);
    await peer.put(note("PEER-Y"));
    const c1 = await readFileNow(peerFile, "utf8");
    await peer.put(note("PEER-X"));
    const c2 = await readFileNow(peerFile, "utf8");
    const publish = async (contents: string, mtimeOffsetMs: number) => {
      const tmp = `${file}.peer.tmp`;
      await writeFile(tmp, contents);
      const at = new Date(Date.now() + mtimeOffsetMs);
      await utimes(tmp, at, at);
      await rename(tmp, file);
    };

    // A live peer holds the store lock, so A's put (whose load finds nothing new) waits for it.
    await writeFile(`${file}.lock`, "held by a live peer");
    const pending = a.put(note("A-Z"));
    pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // The peer publishes C1; a read on A starts, reads C1, and is held.
    await publish(c1, 1_000);
    const stale = arm(file);
    const reader = a.list();
    await stale.entered;
    // The peer publishes C2 and releases its lock; A's write takes the lock and its merge read (C2) is held.
    await publish(c2, 2_000);
    const fresh = arm(file);
    await rm(`${file}.lock`);
    await fresh.entered;
    // The stale read resolves first, inside the write's merge window; then the write's own read.
    stale.release();
    await reader;
    fresh.release();
    await pending;

    const onDisk = (await store(file).list()).map((record) => record.content).sort();
    expect(onDisk).toEqual(["A-Z", "PEER-X", "PEER-Y", "SEED"]);
    expect((await a.list()).map((record) => record.content).sort()).toEqual(["A-Z", "PEER-X", "PEER-Y", "SEED"]);
  }, 30_000);
});
