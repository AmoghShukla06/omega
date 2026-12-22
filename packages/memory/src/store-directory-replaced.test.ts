/**
 * A store or event log keeps to the directory it opened. When that directory is replaced, by another store's or by a restored backup, reads and writes
 * are refused until the store is opened again, also once the store no longer holds its directory open, when it noted the creation time.
 *
 * tmpfs cannot show a regression here, so these tests need a directory on ext4: the first of the temp, working and home directories that is on one. They
 * skip, naming the file systems found, where there is none.
 */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "./contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "./event-log/index.js";
import { FileMemoryStore } from "./stores/memory.js";

const EXT4 = 0xef53;

/** A new directory on ext4 that hands out freed inode numbers again, or why there is none. */
function ext4Directory(): { readonly directory?: string; readonly why: string } {
  if (process.platform !== "linux") return { why: `needs Linux, this is ${process.platform}` };
  const found: string[] = [];
  for (const base of new Set([tmpdir(), process.cwd(), homedir()])) {
    let directory: string;
    try {
      const type = statfsSync(base).type;
      found.push(`${base}: 0x${type.toString(16)}`);
      if (type !== EXT4) continue;
      directory = realpathSync(mkdtempSync(path.join(base, "omega-directory-replaced-")));
    } catch {
      continue;
    }
    for (let round = 0; round < 50; round += 1) {
      const probe = path.join(directory, "probe");
      mkdirSync(probe);
      const first = statSync(probe).ino;
      rmSync(probe, { recursive: true });
      mkdirSync(probe);
      const again = statSync(probe).ino === first;
      rmSync(probe, { recursive: true });
      if (again) return { directory, why: "" };
    }
    rmSync(directory, { recursive: true, force: true });
    found.push(`${base}: no inode number was used again`);
  }
  return { why: `needs ext4 (0x${EXT4.toString(16)}), found ${found.join(", ")}` };
}

const disk = ext4Directory();
if (disk.directory === undefined)
  console.warn(`store-directory-replaced tests skipped: ${disk.why}`);
afterAll(() => {
  if (disk.directory !== undefined) rmSync(disk.directory, { recursive: true, force: true });
});

const ROUNDS = 20;
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const record = (id: string): never =>
  ({
    id,
    kind: "semantic",
    scope: "agent",
    orgId: "acme",
    agentId: "a",
    content: `note ${id}`,
    tags: [],
    importance: 0.5,
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }) as never;
function openStore(directory: string): FileMemoryStore {
  mkdirSync(directory, { recursive: true });
  const options = { embedder: null, selector: null, encryption: false, readLog: false } as never;
  return new FileMemoryStore(path.join(directory, "memory.json"), options);
}
function openLog(directory: string, readOnly = false): MemoryEventLog {
  mkdirSync(directory, { recursive: true });
  return createMemoryEventLog({
    filePath: path.join(directory, "events.jsonl"),
    fsync: false,
    readOnly,
  });
}
const claim = (text: string): never =>
  ({ kind: "claim", scope, producer, content: { text } }) as never;
const REFUSED = expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never;

let round = 0;
let ana = "";
let bo = "";
let backup = "";
function newRound(): void {
  round += 1;
  const top = path.join(disk.directory!, `round-${round}`);
  mkdirSync(top);
  [ana, bo, backup] = ["ana", "bo", "backup"].map((name) => path.join(top, name)) as [
    string,
    string,
    string,
  ];
}
/** Ana's directory is removed, then Bo's store, made after that, is moved to its path. */
async function boTakesThePath(): Promise<void> {
  rmSync(ana, { recursive: true });
  await openStore(bo).put(record("bo-1"));
  renameSync(bo, ana);
}

describe.skipIf(disk.directory === undefined)(
  `a store directory replaced while the store is open${disk.why === "" ? "" : ` (${disk.why})`}`,
  () => {
    beforeEach(newRound);

    for (const used of [true, false]) {
      it(`another store at the path is neither read nor written by a store ${used ? "in use" : "that was only opened"}`, async () => {
        for (let n = 0; n < ROUNDS; n += 1, newRound()) {
          const own = openStore(ana);
          if (used) await own.put(record("ana-1"));
          await boTakesThePath();
          const bytes = readFileSync(path.join(ana, "memory.json"), "utf8");
          await expect(own.put(record("ana-2"))).rejects.toThrow(REFUSED);
          await expect(own.list()).rejects.toThrow(REFUSED);
          expect(readFileSync(path.join(ana, "memory.json"), "utf8")).toBe(bytes);
        }
      }, 60_000);
    }

    it("a backup copied back to the path is refused until the store is opened again", async () => {
      for (let n = 0; n < ROUNDS; n += 1, newRound()) {
        const own = openStore(ana);
        await own.put(record("ana-1"));
        cpSync(ana, backup, { recursive: true });
        await own.put(record("ana-2"));
        rmSync(ana, { recursive: true });
        cpSync(backup, ana, { recursive: true });
        await expect(own.put(record("ana-3"))).rejects.toThrow(REFUSED);
        await expect(own.list()).rejects.toThrow(REFUSED);
        const again = openStore(ana);
        await again.put(record("ana-4"));
        const held = JSON.stringify(await again.list());
        for (const id of ["ana-1", "ana-4"]) expect(held).toContain(id);
        for (const id of ["ana-2", "ana-3"]) expect(held).not.toContain(id);
      }
    }, 60_000);

    for (const [what, replace] of [
      ["another store", boTakesThePath],
      [
        "a backup copied back",
        async () => {
          rmSync(ana, { recursive: true });
          cpSync(backup, ana, { recursive: true });
        },
      ],
    ] as const) {
      it(`${what} is refused too by a store whose directory is no longer held open, after 70 others were opened`, async () => {
        let reused = 0;
        const openOthers = (): void => {
          for (let n = 0; n < 70; n += 1) openStore(path.join(path.dirname(ana), `other-${n}`));
        };
        for (let n = 0; n < 200 && reused < 20; n += 1, newRound()) {
          const own = openStore(ana);
          await own.put(record("ana-1"));
          cpSync(ana, backup, { recursive: true });
          openOthers();
          if (n === 0) {
            await own.put(record("ana-2")); // its own directory, held again and changed since
            openOthers();
          }
          const inode = statSync(ana).ino;
          await replace();
          if (statSync(ana).ino !== inode) continue;
          reused += 1;
          const bytes = readFileSync(path.join(ana, "memory.json"), "utf8");
          await expect(own.put(record("ana-3"))).rejects.toThrow(REFUSED);
          await expect(own.list()).rejects.toThrow(REFUSED);
          expect(readFileSync(path.join(ana, "memory.json"), "utf8")).toBe(bytes);
        }
        expect(reused, "no round reached the case under test").toBeGreaterThan(0);
      }, 120_000);
    }

    it("an open event log refuses the new directory, also after another log was opened over it", () => {
      for (let n = 0; n < ROUNDS; n += 1, newRound()) {
        const own = openLog(ana);
        own.append(claim("ana-1"));
        rmSync(ana, { recursive: true });
        openLog(bo).append(claim("bo-1"));
        renameSync(bo, ana);
        expect(() => own.append(claim("ana-2"))).toThrow(REFUSED);
        const texts = (log: MemoryEventLog): string => JSON.stringify(log.list());
        expect(texts(openLog(ana, true))).toContain("bo-1");
        const again = openLog(ana);
        again.append(claim("bo-2"));
        expect(() => own.append(claim("ana-3"))).toThrow(REFUSED);
        expect(readFileSync(path.join(ana, "events.jsonl"), "utf8")).not.toContain("ana-");
        again.append(claim("bo-3"));
        expect(texts(openLog(ana, true))).toMatch(/bo-1.*bo-2.*bo-3/);
      }
    }, 60_000);

    it("opening many stores and logs keeps a bounded number of directories open", async () => {
      const top = path.dirname(ana);
      const open = (): number =>
        readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`).startsWith(top);
          } catch {
            return false;
          }
        }).length;
      const stores = Array.from({ length: 150 }, (_, n) => openStore(path.join(top, `store-${n}`)));
      for (const store of stores) await store.put(record("one"));
      expect(open()).toBeLessThanOrEqual(64);
      for (const store of stores) await store.list();
      expect(open()).toBeLessThanOrEqual(64);
      for (let n = 0; n < 150; n += 1) {
        openLog(path.join(top, `log-${n}`)).append(claim("one"));
        openLog(path.join(top, `log-${n}`), true);
      }
      expect(open()).toBeLessThanOrEqual(128);
    }, 60_000);

    it("the refusal of a save says what happened and what to do", async () => {
      const own = openStore(ana);
      await own.put(record("ana-1"));
      await boTakesThePath();
      const error: Error = await own.put(record("ana-2")).then(
        () => new Error("saved"),
        (thrown: Error) => thrown,
      );
      expect(error.message).toMatch(/moved or replaced after it was opened/);
      expect(error.message).toMatch(/[Oo]pen the store or event log again/);
      expect(error.message).not.toMatch(/^A read/);
      expect(error.message).not.toContain(ana);
    });
  },
);
