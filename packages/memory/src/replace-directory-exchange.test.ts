/**
 * A replace commits with one rename, and a rename looks up the parent of its source and the parent of its target one after the other. These tests put
 * an exchange of the store directory with another (real) directory exactly between those two lookups, every time, through a mock of `node:fs` that
 * only this file installs: the source parent is opened, the two directories trade places, the target parent is looked up, and the entry moves between
 * the two parents the lookups found. That is what the kernel does when another process exchanges the directories inside the call. The other directory
 * must keep its own bytes, for every writer in the memory package that replaces a file by rename.
 *
 * The second half turns the `/proc/self/fd` route off: a normal save still works, and a save that landed in the other directory is refused.
 * Synthetic fixtures (Ana, Bo); the real filesystem; Linux only (the mock needs directory descriptors with `/proc/self/fd`).
 */
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fakeKuzu,
  faissRecord,
  media,
  mediaTenant,
  openFaiss,
  PINNED_STORES,
  treeOf,
} from "./pinned-stores.test-support.js";

const seam = vi.hoisted(() => ({
  /** The two directories to exchange inside the next matching two-name call; undefined: no exchange. */
  exchange: undefined as
    | {
        readonly a: string;
        readonly b: string;
        readonly match: (to: string) => boolean;
        readonly back: boolean;
      }
    | undefined,
  /** The two directories to exchange just before the next matching call that opens, reads or removes one name; `back` puts them back right after it. */
  around: undefined as
    | {
        readonly a: string;
        readonly b: string;
        readonly match: (call: string, name: string) => boolean;
        readonly back: boolean;
      }
    | undefined,
  /** True: `/proc/self/fd/<fd>/.` answers with another directory's identity, as a stand-in for `/proc` would. */
  procOther: false,
  /** Calls that were run with an exchange inside or around them. */
  hits: 0,
  /** True: `/proc/self/fd` answers as on a host where it is missing. */
  procOff: false,
  /** Names passed to `fsync`, by the real path of the descriptor. */
  synced: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const isProc = (file: unknown): boolean =>
    typeof file === "string" && file.startsWith("/proc/self/fd");
  const missing = (call: string): Error =>
    Object.assign(new Error(`ENOENT: no such file or directory, ${call}`), {
      code: "ENOENT",
      syscall: call,
    });
  const guard = <F extends (...args: never[]) => unknown>(call: string, fn: F): F =>
    ((...args: Parameters<F>) => {
      if (seam.procOff && args.some(isProc)) throw missing(call);
      const plan = seam.around;
      if (
        plan === undefined ||
        typeof args[0] !== "string" ||
        !plan.match(call, path.basename(args[0]))
      )
        return fn(...args);
      seam.around = undefined;
      seam.hits += 1;
      trade(plan.a, plan.b);
      try {
        return fn(...args);
      } finally {
        if (plan.back) trade(plan.a, plan.b);
      }
    }) as unknown as F;
  const trade = (a: string, b: string): void => {
    real.renameSync(a, `${a}.trade`);
    real.renameSync(b, a);
    real.renameSync(`${a}.trade`, b);
  };
  /** One rename or link as the kernel runs it: the source parent's lookup, the exchange, the target parent's lookup, then the move between the two. */
  const twoNames =
    (fn: (from: string, to: string) => void) =>
    (from: string, to: string): void => {
      if (seam.procOff && (isProc(from) || isProc(to))) throw missing("rename");
      const plan = seam.exchange;
      if (plan === undefined || !plan.match(to)) return fn(from, to);
      seam.hits += 1;
      const directory = real.constants.O_RDONLY | real.constants.O_DIRECTORY;
      const source = real.openSync(
        real.realpathSync(from.slice(0, from.lastIndexOf("/"))),
        directory,
      );
      trade(plan.a, plan.b);
      let target: number | undefined;
      try {
        target = real.openSync(`${to.slice(0, to.lastIndexOf("/"))}/.`, directory);
        fn(
          `/proc/self/fd/${source}/${path.basename(from)}`,
          `/proc/self/fd/${target}/${path.basename(to)}`,
        );
      } finally {
        if (plan.back) trade(plan.a, plan.b);
        real.closeSync(source);
        if (target !== undefined) real.closeSync(target);
      }
    };
  const mocked = {
    ...real,
    renameSync: twoNames(real.renameSync as (from: string, to: string) => void),
    linkSync: twoNames(real.linkSync as (from: string, to: string) => void),
    openSync: guard("open", real.openSync),
    readFileSync: guard("readFile", real.readFileSync as never),
    copyFileSync: guard("copyFile", real.copyFileSync),
    statSync: guard("stat", ((file: string, ...rest: never[]) =>
      real.statSync(
        seam.procOther && isProc(file) && file.endsWith("/.") ? "/" : file,
        ...rest,
      )) as never),
    lstatSync: guard("lstat", real.lstatSync as never),
    existsSync: ((file: string) =>
      !(seam.procOff && isProc(file)) && real.existsSync(file)) as typeof real.existsSync,
    readdirSync: guard("scandir", real.readdirSync as never),
    unlinkSync: guard("unlink", real.unlinkSync as never),
    fsyncSync: (fd: number): void => {
      seam.synced.push(real.realpathSync(`/proc/self/fd/${fd}`));
      real.fsyncSync(fd);
    },
  };
  return { ...mocked, default: mocked };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const fs = await import("node:fs");
  const isProc = (file: unknown): boolean =>
    typeof file === "string" && file.startsWith("/proc/self/fd");
  const guard = <F extends (...args: never[]) => Promise<unknown>>(call: string, fn: F): F =>
    (async (...args: Parameters<F>) => {
      if (seam.procOff && args.some(isProc))
        throw Object.assign(new Error(`ENOENT: no such file or directory, ${call}`), {
          code: "ENOENT",
          syscall: call,
        });
      const plan = seam.around;
      if (
        plan === undefined ||
        typeof args[0] !== "string" ||
        !plan.match(call, path.basename(args[0]))
      )
        return fn(...args);
      seam.around = undefined;
      seam.hits += 1;
      const trade = (): void => {
        fs.renameSync(plan.a, `${plan.a}.trade`);
        fs.renameSync(plan.b, plan.a);
        fs.renameSync(`${plan.a}.trade`, plan.b);
      };
      trade();
      try {
        return await fn(...args);
      } finally {
        if (plan.back) trade();
      }
    }) as unknown as F;
  const mocked = {
    ...real,
    rename: async (from: string, to: string) => fs.renameSync(from, to),
    link: async (from: string, to: string) => fs.linkSync(from, to),
    open: guard("open", real.open as never),
    readFile: guard("readFile", real.readFile as never),
    stat: guard("stat", real.stat as never),
    lstat: guard("lstat", real.lstat as never),
    readdir: guard("scandir", real.readdir as never),
    rm: guard("rm", real.rm as never),
  };
  return { ...mocked, default: mocked };
});

type Modules = {
  readonly log: typeof import("./event-log/index.js");
  readonly contracts: typeof import("./contracts.js");
  readonly memory: typeof import("./stores/memory.js");
  readonly lock: typeof import("./memory-file-lock.js");
  readonly write: typeof import("./store-file-write.js");
  readonly repair: typeof import("./event-log/repair.js");
};
/** Fresh modules: the route decision and the directory pins are kept per process. */
async function modules(): Promise<Modules> {
  vi.resetModules();
  return {
    log: await import("./event-log/index.js"),
    contracts: await import("./contracts.js"),
    memory: await import("./stores/memory.js"),
    lock: await import("./memory-file-lock.js"),
    write: await import("./store-file-write.js"),
    repair: await import("./event-log/repair.js"),
  };
}

let top = "";
let ana = "";
let bo = "";
let loaded: Modules;
beforeEach(async () => {
  loaded = await modules();
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-replace-exchange-")));
  ana = path.join(top, "ana");
  bo = path.join(top, "bo");
  mkdirSync(ana);
  mkdirSync(bo);
}, 60_000); // the first load transforms the whole package
afterEach(() => {
  seam.exchange = undefined;
  seam.around = undefined;
  seam.hits = 0;
  seam.procOff = false;
  seam.procOther = false;
  seam.synced = [];
  rmSync(top, { recursive: true, force: true });
});

/** The regular files of a directory (a lock kept as a dangling link holds no data). */
const files = (directory: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(directory)
      .sort()
      .filter((name) => lstatSync(path.join(directory, name)).isFile())
      .map((name) => [name, readFileSync(path.join(directory, name), "utf8")]),
  );
/** Exchange the two directories inside the next rename or link to `name`; `back` puts them back before the call returns. */
const exchangeInside = (name: string | RegExp, back: boolean): void => {
  seam.exchange = {
    a: ana,
    b: bo,
    back,
    match: (to) =>
      typeof name === "string" ? path.basename(to) === name : name.test(path.basename(to)),
  };
};
/** Exchange the two directories just before the next `call` on `name`; `back` puts them back right after it. */
const exchangeAround = (call: string, name: string | RegExp, back: boolean): void => {
  seam.around = {
    a: ana,
    b: bo,
    back,
    match: (made, on) => made === call && (typeof name === "string" ? on === name : name.test(on)),
  };
};
/** Trade the two directories now. */
const exchangeNow = (): void => {
  renameSync(ana, path.join(top, "t"));
  renameSync(bo, ana);
  renameSync(path.join(top, "t"), bo);
};
/** Ana's and Bo's directories, wherever they are now (told apart by the inode each had before the call). */
function whereabouts(): () => { readonly ana: string; readonly bo: string } {
  const inode = statSync(ana).ino;
  return () => (statSync(ana).ino === inode ? { ana, bo } : { ana: bo, bo: ana });
}

const record = {
  scope: "workspace" as const,
  workspaceId: "w",
  kind: "semantic" as const,
  tags: [] as string[],
  importance: 0.5,
  metadata: { omegaRetentionClass: "operational" },
};
const producer = { id: "w", source: "learning" as const };

describe.skipIf(process.platform !== "linux")(
  "a directory exchanged between the two lookups of a replace",
  () => {
    for (const back of [true, false]) {
      const how = back ? "and put back before the call returns" : "and left exchanged";

      it(`event log erase, ${how}: the log rewrite does not replace Bo's log`, async () => {
        const { log, contracts } = loaded;
        const scope = contracts.createMemoryScopeRef({
          id: "scope-a",
          scope: "agent",
          orgId: "acme",
          agentId: "a",
        });
        const file = path.join(ana, "events.jsonl");
        const own = log.createMemoryEventLog({ filePath: file, fsync: false });
        const target = own.append({
          kind: "claim",
          scope,
          producer,
          content: { text: "Ana's secret CANARY_1" },
        });
        writeFileSync(path.join(bo, "events.jsonl"), "Bo's log\n");
        const at = whereabouts();
        exchangeInside("events.jsonl", back);
        let ok = true;
        try {
          own.erase(target.id, { reason: "subject erasure", producer });
        } catch {
          ok = false;
        }
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual({ "events.jsonl": "Bo's log\n" });
        expect(files(at().ana)["events.jsonl"]).not.toContain("CANARY_1"); // the rewrite is in Ana's own directory
        expect(ok).toBe(back); // left exchanged: the path no longer names Ana's directory, so the erase is not reported as complete
        expect(Object.keys(files(at().ana)).sort()).toEqual([
          "events.jsonl",
          "events.jsonl.anchor.json",
        ]); // no temp is left
      });

      it(`event log anchor, ${how}: the anchor replace does not replace Bo's anchor`, async () => {
        const { log, contracts } = loaded;
        const scope = contracts.createMemoryScopeRef({
          id: "scope-a",
          scope: "agent",
          orgId: "acme",
          agentId: "a",
        });
        const own = log.createMemoryEventLog({
          filePath: path.join(ana, "events.jsonl"),
          fsync: false,
        });
        own.append({ kind: "claim", scope, producer, content: { text: "one" } });
        writeFileSync(path.join(bo, "events.jsonl.anchor.json"), "Bo's anchor\n");
        const at = whereabouts();
        exchangeInside("events.jsonl.anchor.json", back);
        own.append({ kind: "claim", scope, producer, content: { text: "two" } });
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual({ "events.jsonl.anchor.json": "Bo's anchor\n" });
        expect(JSON.parse(files(at().ana)["events.jsonl.anchor.json"]!)).toMatchObject({ seq: 1 });
      });

      it(`document store put, ${how}: the publish does not replace Bo's document`, async () => {
        const { memory } = loaded;
        const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
          embedder: null,
          selector: null,
          encryption: false,
          readLog: false,
          lockTimeoutMs: 250,
        } as never);
        await store.put({ ...record, content: "Ana's first entry" });
        writeFileSync(path.join(bo, "memory.json"), "Bo's document\n");
        const at = whereabouts();
        exchangeInside("memory.json", back);
        const outcome = await store.put({ ...record, content: "Ana's second entry" }).then(
          () => "saved",
          () => "refused",
        );
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual({ "memory.json": "Bo's document\n" });
        expect(files(at().ana)["memory.json"]).toContain("Ana's second entry");
        expect(outcome).toBe(back ? "saved" : "refused");
        expect(
          Object.keys(files(at().ana)).filter(
            (name) =>
              /\.(tmp|lock)$/.test(name) &&
              name.startsWith("memory.json.") &&
              !name.includes("selection-dispatch"),
          ),
        ).toEqual([]);
      });

      it(`the shared replace helpers, ${how}: Bo's file keeps its bytes`, async () => {
        const { write, lock } = loaded;
        const writers: Array<readonly [string, (file: string) => void | Promise<void>]> = [
          ["writeStoreFileSync", (file) => write.writeStoreFileSync(file, "new\n")],
          ["writeStoreFile", (file) => write.writeStoreFile(file, "new\n")],
          ["writeFileAtomically", (file) => lock.writeFileAtomically(file, "new\n")],
          ["writeFileExclusively", (file) => lock.writeFileExclusively(file, async () => "new\n")],
        ];
        for (const [name, run] of writers) {
          rmSync(ana, { recursive: true });
          mkdirSync(ana);
          rmSync(bo, { recursive: true });
          mkdirSync(bo);
          writeFileSync(path.join(ana, "side.json"), "old\n");
          writeFileSync(path.join(bo, "side.json"), "Bo's side file\n");
          const at = whereabouts();
          seam.hits = 0;
          exchangeInside("side.json", back);
          try {
            await run(path.join(ana, "side.json"));
          } catch {
            /* a refusal is allowed when the directories stay exchanged */ expect(back, name).toBe(
              false,
            );
          }
          seam.exchange = undefined;
          expect(seam.hits, name).toBe(1);
          expect(files(at().bo), name).toEqual({ "side.json": "Bo's side file\n" });
          expect(files(at().ana), name).toEqual({ "side.json": "new\n" });
        }
      });

      it(`event log repair, ${how}: neither the cut log nor the new anchor replaces Bo's files`, async () => {
        for (const name of ["events.jsonl", "events.jsonl.anchor.json"]) {
          rmSync(ana, { recursive: true });
          mkdirSync(ana);
          rmSync(bo, { recursive: true });
          mkdirSync(bo);
          const { log, contracts, repair } = await modules();
          const scope = contracts.createMemoryScopeRef({
            id: "scope-a",
            scope: "agent",
            orgId: "acme",
            agentId: "a",
          });
          const file = path.join(ana, "events.jsonl");
          const own = log.createMemoryEventLog({ filePath: file, fsync: false });
          for (const text of ["one", "two", "three"])
            own.append({ kind: "claim", scope, producer, content: { text } });
          writeFileSync(file, readFileSync(file, "utf8").replace('"three"', '"THREE"')); // the third event no longer matches its hash
          writeFileSync(path.join(bo, name), "Bo's file\n");
          const at = whereabouts();
          seam.hits = 0;
          exchangeInside(name, back);
          let ok = true;
          try {
            repair.repairMemoryEventLog({ filePath: file, fsync: false });
          } catch {
            ok = false;
          }
          seam.exchange = undefined;
          expect(seam.hits, name).toBe(1);
          expect(files(at().bo), name).toEqual({ [name]: "Bo's file\n" });
          expect(ok, name).toBe(back);
        }
      });
    }

    it("a move of a damaged sidecar out of the way stays in the store's own directory", async () => {
      const { memory } = loaded;
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      await store.put({ ...record, content: "Ana's first entry" });
      writeFileSync(path.join(ana, "memory.json.tombstones.json"), "Ana's damaged sidecar {");
      writeFileSync(path.join(bo, "bo.txt"), "Bo\n");
      const at = whereabouts();
      exchangeInside(/^memory\.json\.tombstones\.json\.damaged-/, true);
      await store.put({ ...record, content: "Ana's second entry" }).catch(() => undefined);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({ "bo.txt": "Bo\n" });
    });

    it("a new store key is linked into the store's own directory only", async () => {
      const { memory } = loaded;
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: true,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      const at = whereabouts();
      exchangeInside(/key$/, true);
      await store.put({ ...record, content: "Ana's first entry" }).catch(() => undefined);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({});
    });

    it("the directory is flushed after the rename, and it is the store's own", async () => {
      const { log, contracts, write } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const own = log.createMemoryEventLog({ filePath: path.join(ana, "events.jsonl") });
      seam.synced = [];
      own.append({ kind: "claim", scope, producer, content: { text: "one" } });
      expect(seam.synced.at(-1)).toBe(ana);
      seam.synced = [];
      write.writeStoreFileSync(path.join(ana, "side.json"), "new\n");
      expect(seam.synced.map((each) => (each === ana ? "directory" : "file"))).toEqual([
        "file",
        "directory",
      ]);
    });
  },
);

describe.skipIf(process.platform !== "linux")(
  "a read of a store whose directory was exchanged",
  () => {
    const options = {
      embedder: null,
      selector: null,
      encryption: false,
      readLog: false,
      lockTimeoutMs: 250,
    } as never;
    /** Ana's store with two entries, the second written by another store object so that the first has to read the file again; Bo's store beside it. */
    async function twoStores(): Promise<InstanceType<Modules["memory"]["FileMemoryStore"]>> {
      const { memory } = loaded;
      await new memory.FileMemoryStore(path.join(bo, "memory.json"), options).put({
        ...record,
        content: "Bo's private entry",
      });
      const own = new memory.FileMemoryStore(path.join(ana, "memory.json"), options);
      await own.put({ ...record, content: "Ana's first entry" });
      await new memory.FileMemoryStore(path.join(ana, "memory.json"), options).put({
        ...record,
        content: "Ana's second entry",
      });
      return own;
    }

    it("document store put: Bo's records do not come into Ana's document, and none of hers is lost", async () => {
      const own = await twoStores();
      const before = files(bo);
      // The put reads the document more than once; each read gets its own run with the exchange around it.
      for (let turn = 0; turn < 3; turn += 1) {
        let seen = 0;
        seam.around = {
          a: ana,
          b: bo,
          back: true,
          match: (call, name) => call === "open" && name === "memory.json" && seen++ === turn,
        };
        await own.put({ ...record, content: `Ana's entry ${turn}` }).catch(() => undefined);
        seam.around = undefined;
        expect(files(bo)).toEqual(before);
        const now = files(ana)["memory.json"]!;
        expect(now).not.toContain("Bo's private entry");
        for (const text of ["Ana's first entry", "Ana's second entry"]) expect(now).toContain(text);
      }
      expect(seam.hits).toBeGreaterThan(0);
    });

    for (const off of [false, true]) {
      it(`document store reads: Bo's records are never returned${off ? " (without /proc/self/fd)" : ""}`, async () => {
        seam.procOff = off;
        const own = await twoStores();
        exchangeNow();
        for (const read of [
          () => own.search({ text: "entry", scope: "workspace", workspaceId: "w" }),
          () => own.list(),
          () => own.exportSnapshot({ includeOperations: true }),
        ]) {
          const answer = await read().then(
            (value) => JSON.stringify(value),
            (error: { code?: string }) => `refused ${error.code}`,
          );
          expect(answer).not.toContain("Bo's private entry");
        }
        await expect(
          new loaded.memory.FileMemoryStore(path.join(bo, "memory.json"), options).list(),
        ).resolves.toHaveLength(2); // Ana's own store, at the path it has now
        exchangeNow();
        expect(JSON.stringify(await own.list())).toContain("Ana's second entry");
      });
    }

    it("event log: a log stays in its own directory after another one is opened over Bo's, which took its path", () => {
      const { log, contracts } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const file = path.join(ana, "events.jsonl");
      const own = log.createMemoryEventLog({ filePath: file, fsync: false });
      own.append({ kind: "claim", scope, producer, content: { text: "Ana's event" } });
      log
        .createMemoryEventLog({ filePath: path.join(bo, "events.jsonl"), fsync: false })
        .append({ kind: "claim", scope, producer, content: { text: "Bo's event" } });
      exchangeNow();
      const bos = log.createMemoryEventLog({ filePath: file, fsync: false }); // opened now: the directory that is there now
      expect(JSON.stringify(bos.list())).toContain("Bo's event");
      const more = (text: string) =>
        ({ kind: "claim", scope, producer, content: { text } }) as const;
      expect(() => own.append(more("Ana's second event"))).toThrow(
        expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never,
      );
      bos.append(more("Bo's second event"));
      exchangeNow();
      own.append(more("Ana's third event"));
      expect(() => bos.append(more("Bo's third event"))).toThrow(
        expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never,
      );
      expect(readFileSync(file, "utf8")).not.toContain("Bo's");
      expect(readFileSync(path.join(bo, "events.jsonl"), "utf8")).not.toContain("Ana's");
    });
  },
);

describe.skipIf(process.platform !== "linux")("files moved aside or removed beside a store", () => {
  it("a store entry is removed in its own directory, whatever takes the directory's place", async () => {
    const { write } = loaded;
    const calls: Array<readonly [string, string, (file: string) => void]> = [
      ["unlinkStoreFileSync", "unlink", write.unlinkStoreFileSync],
      ["unlinkStoreEntrySync", "unlink", write.unlinkStoreEntrySync],
    ];
    for (const [what, call, run] of calls) {
      writeFileSync(path.join(ana, "old.json"), "Ana's\n");
      writeFileSync(path.join(bo, "old.json"), "Bo's\n");
      seam.hits = 0;
      exchangeAround(call, "old.json", true);
      run(path.join(ana, "old.json"));
      expect(seam.hits, what).toBe(1);
      expect(files(bo), what).toEqual({ "old.json": "Bo's\n" });
      expect(files(ana), what).toEqual({});
    }
  });

  for (const back of [true, false]) {
    const how = back ? "and put back right after it" : "and left exchanged";
    /** Swap the directories around the next open of `name`, run `write`, and return the files of both directories after it. */
    const openedDuring = async (name: string, write: () => unknown) => {
      const at = whereabouts();
      exchangeAround("open", name, back);
      const refused = await (async () => void (await write()))().then(
        () => undefined,
        (error: { readonly code?: string }) => error.code,
      );
      expect(seam.hits).toBe(1);
      return { refused, ana: files(at().ana), bo: files(at().bo) };
    };
    const refusal = back ? undefined : "MEM_STORE_FILE_REFUSED";

    it(`an append, directories exchanged at its open ${how}: nothing is created in or added to Bo's directory`, async () => {
      const { write } = loaded;
      const log = path.join(ana, "log.jsonl");
      write.appendStoreFileSync(path.join(ana, "other.jsonl"), "Ana's\n"); // her directory is known from here on
      const created = await openedDuring("log.jsonl", () =>
        write.appendStoreFileSync(log, "Ana's\n"),
      );
      expect(created.bo).toEqual({});
      expect(created.refused).toBe(refusal);
      if (!back) return;
      expect(created.ana["log.jsonl"]).toBe("Ana's\n");
      writeFileSync(path.join(bo, "log.jsonl"), "Bo's\n");
      seam.hits = 0;
      const added = await openedDuring("log.jsonl", () =>
        write.appendStoreFileSync(log, "Ana's\n"),
      );
      expect(added.bo).toEqual({ "log.jsonl": "Bo's\n" });
      expect(added.ana["log.jsonl"]).toBe("Ana's\nAna's\n");
    });

    it(`the managed memory log, directories exchanged at its open ${how}: no file is created in Bo's directory`, async () => {
      const { createManagedMemoryStore } = await import("./service/store.js");
      const { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } = await import("./service/types.js");
      const folder = path.join(ana, "memory-service");
      mkdirSync(folder);
      const other = path.join(bo, "memory-service");
      mkdirSync(other);
      const store = createManagedMemoryStore({ rootDir: ana });
      seam.around = {
        a: folder,
        b: other,
        back,
        match: (call, name) => call === "open" && name === "grants.jsonl",
      };
      const append = () =>
        store.appendGrantOp({
          protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL,
          op: "grant",
          node: "/org/team",
          principalId: "ana",
          rights: ["read"],
          by: "ana",
          at: "2026-12-22T00:00:00.000Z",
        });
      if (back) append();
      else expect(append).toThrow(expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }));
      expect(seam.hits).toBe(1);
      expect(files(back ? other : folder)).toEqual({});
    });

    for (const bos of [undefined, "Bo's reads\n"])
      it(`a read log append, directories exchanged at its open ${how}: ${bos === undefined ? "no log is created in Bo's directory" : "Bo's log keeps its bytes"}`, async () => {
        const { MemoryReadLogSidecar } = await import("./stores/memory-read-log.js");
        if (bos !== undefined) writeFileSync(path.join(bo, "m.json.reads.jsonl"), bos);
        const own = new MemoryReadLogSidecar(path.join(ana, "m.json.reads.jsonl"), 10);
        await own.entries(); // no log yet
        const at = whereabouts();
        // The first open of an append is its read of the log; the one that writes comes after the directory was checked.
        let opens = 0;
        seam.around = {
          a: ana,
          b: bo,
          back,
          match: (call, name) =>
            call === "open" && name === "m.json.reads.jsonl" && (opens += 1) === 2,
        };
        await own.append({
          at: "2026-12-22T00:00:00.000Z",
          caller: "ana",
          kind: "get",
          ids: ["ana-1"],
        } as never);
        expect(seam.hits).toBe(1);
        expect(files(at().bo)).toEqual(bos === undefined ? {} : { "m.json.reads.jsonl": bos });
        expect(files(at().ana)["m.json.reads.jsonl"]).toContain("ana-1");
      });

    it(`the evaluation cache, directories exchanged at its open ${how}: Bo's cache keeps its bytes`, async () => {
      const { JsonlContentCache } = await import("./eval/content-cache.js");
      const file = path.join(ana, "cache.jsonl");
      const cache = await JsonlContentCache.open<number>(file);
      writeFileSync(path.join(bo, "cache.jsonl"), "Bo's cache\n");
      cache.set("ana", 1);
      const {
        refused,
        ana: anas,
        bo: bos,
      } = await openedDuring("cache.jsonl", () => cache.flush());
      expect(refused).toBeUndefined();
      expect(bos).toEqual({ "cache.jsonl": "Bo's cache\n" });
      expect(anas["cache.jsonl"]).toContain('"ana"');
    });
  }

  it("a read log erase does not rewrite the log of another store that was opened over Ana's path", async () => {
    const { MemoryReadLogSidecar } = await import("./stores/memory-read-log.js");
    const { pinStoreFilePath } = await import("./memory-file-durability.js");
    const name = "m.json.reads.jsonl";
    const entry = (id: string) =>
      ({ at: "2026-12-22T00:00:00.000Z", caller: "ana", kind: "get", ids: [id] }) as never;
    pinStoreFilePath(path.join(ana, "m.json"));
    const own = new MemoryReadLogSidecar(path.join(ana, name), 10);
    await own.append(entry("ana-1"));
    writeFileSync(path.join(bo, name), "Bo's reads\n");
    // Her erase has read her log. Bo's store is then opened while his directory is at Ana's path, and the path names it once more as the erase opens the
    // directory to write the new log.
    let step = 0;
    seam.around = {
      a: ana,
      b: bo,
      back: true,
      match: (call, on) => {
        if (step === 0 && call === "open" && on === name) step = 1;
        else if (step === 1 && call === "lstat" && on === "ana") {
          step = 2;
          exchangeNow();
          pinStoreFilePath(path.join(ana, "m.json"));
          exchangeNow();
          step = 3;
        } else if (step === 3 && call === "open" && on === "ana") return true;
        return false;
      },
    };
    await own.erase(new Set(["ana-1"])).catch(() => undefined);
    expect(seam.hits).toBe(1);
    expect(files(bo)).toEqual({ [name]: "Bo's reads\n" });
  });

  it("event log repair: the backup of the log is written beside Ana's log", async () => {
    const { log, contracts, repair } = loaded;
    const scope = contracts.createMemoryScopeRef({
      id: "scope-a",
      scope: "agent",
      orgId: "acme",
      agentId: "a",
    });
    const file = path.join(ana, "events.jsonl");
    const own = log.createMemoryEventLog({ filePath: file, fsync: false });
    for (const text of ["one", "two", "three"])
      own.append({ kind: "claim", scope, producer, content: { text } });
    writeFileSync(file, readFileSync(file, "utf8").replace('"three"', '"THREE"'));
    exchangeAround("copyFile", "events.jsonl", true);
    repair.repairMemoryEventLog({ filePath: file, fsync: false });
    expect(seam.hits).toBe(1);
    expect(files(bo)).toEqual({});
    expect(
      Object.entries(files(ana)).some(
        ([name, text]) => name !== "events.jsonl" && text.includes("THREE"),
      ),
    ).toBe(true);
  });
});

describe.skipIf(process.platform !== "linux")("the vector cache of an event log", () => {
  const cacheName = "events.jsonl.vectors.jsonl";
  const line = (key: string, value: number) => `${JSON.stringify({ k: key, v: [value] })}\n`;
  const openLog = () =>
    loaded.log.createMemoryEventLog({ filePath: path.join(ana, "events.jsonl"), fsync: false });

  for (const when of ["before", "during"])
    it(`the first vector goes nowhere when the directory was exchanged ${when} the write`, () => {
      writeFileSync(path.join(bo, cacheName), "Bo's cache\n");
      const cache = openLog().vectorCache!; // nothing was written through this log yet
      const at = whereabouts();
      if (when === "before") exchangeNow();
      else exchangeAround("lstat", "ana", false); // the first look the write takes at the directory
      cache.put("ana", [1]);
      expect(seam.hits).toBe(when === "before" ? 0 : 1);
      expect(files(at().bo)).toEqual({ [cacheName]: "Bo's cache\n" });
      expect(files(at().ana)).toEqual({});
      expect(cache.get("ana")).toEqual([1]); // recall goes on from memory
      openLog().vectorCache!.put("bo", [2]); // opened now: the directory that is there now
      expect(files(at().bo)).toEqual({ [cacheName]: `Bo's cache\n${line("bo", 2)}` });
    });

  it("a cache opened on its own keeps its first vector in the directory it was opened in", async () => {
    const { createMemoryVectorJsonlStore } = loaded.log;
    const errors: unknown[] = [];
    const cache = createMemoryVectorJsonlStore({
      filePath: path.join(ana, "v.jsonl"),
      onError: (phase, error) => errors.push([phase, (error as { code?: string }).code]),
    });
    exchangeNow();
    cache.put("ana", [1]);
    expect([files(ana), files(bo)]).toEqual([{}, {}]);
    expect(errors).toEqual([["append", "MEM_STORE_FILE_REFUSED"]]);
  });

  for (const back of [true, false])
    it(`a rewrite of the cache, directories exchanged as it opens the directory ${back ? "and put back right after it" : "and left exchanged"}: Bo's cache keeps its bytes`, () => {
      // One line more than the file may hold before the next vector rewrites it.
      let full = "";
      for (let index = 0; index <= 20_000; index += 1) full += line(`k${index}`, index);
      const file = path.join(ana, cacheName);
      writeFileSync(file, full);
      writeFileSync(path.join(bo, cacheName), "Bo's cache\n");
      const cache = openLog().vectorCache!;
      const at = whereabouts();
      seam.around = {
        a: ana,
        b: bo,
        back,
        match: (call, name) =>
          call === "open" && name === "ana" && readFileSync(file, "utf8") === full + line("ana", 1), // its line is added, the rewrite is next
      };
      cache.put("ana", [1]);
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({ [cacheName]: "Bo's cache\n" });
      expect(files(at().ana)).toEqual({ [cacheName]: full + line("ana", 1) }); // not rewritten, nothing lost, no temp left
    });

  it("a rewrite of the cache lands in the log's own directory", () => {
    const { createMemoryVectorJsonlStore } = loaded.log;
    const cache = createMemoryVectorJsonlStore({
      filePath: path.join(ana, "v.jsonl"),
      maxEntries: 1,
    });
    cache.put("a", [1]);
    cache.put("b", [2]);
    exchangeInside("v.jsonl", true);
    cache.put("c", [3]);
    expect(seam.hits).toBe(1);
    expect(files(bo)).toEqual({});
    expect(files(ana)).toEqual({ "v.jsonl": line("c", 3) });
  });

  it("a rewrite without /proc/self/fd writes no vector into the directory that took its place", () => {
    seam.procOff = true;
    const { createMemoryVectorJsonlStore } = loaded.log;
    const errors: unknown[] = [];
    const cache = createMemoryVectorJsonlStore({
      filePath: path.join(ana, "v.jsonl"),
      maxEntries: 1,
      onError: (phase, error) => errors.push([phase, (error as { code?: string }).code]),
    });
    cache.put("a", [1]);
    cache.put("b", [2]);
    writeFileSync(path.join(bo, "v.jsonl"), "Bo's cache\n");
    const at = whereabouts();
    exchangeAround("open", /^v\.jsonl\.[0-9a-f]{16}$/, false);
    cache.put("c", [3]);
    expect(seam.hits).toBe(1);
    expect(files(at().bo)).toEqual({ "v.jsonl": "Bo's cache\n" });
    expect(files(at().ana)).toEqual({ "v.jsonl": line("a", 1) + line("b", 2) + line("c", 3) });
    expect(errors).toEqual([["compact", "MEM_STORE_FILE_REFUSED"]]);
  });

  it("the cache is read from the log's own directory", () => {
    writeFileSync(path.join(ana, cacheName), line("ana", 1));
    writeFileSync(path.join(bo, cacheName), line("bo", 2));
    const cache = openLog().vectorCache!;
    exchangeAround("open", cacheName, true);
    expect(cache.get("bo")).toBeUndefined();
    expect(cache.get("ana")).toEqual([1]);
    expect(seam.hits).toBe(1);
  });
});

describe.skipIf(process.platform !== "linux")("without a usable /proc/self/fd", () => {
  for (const kind of ["missing", "a stand-in that answers for another directory"] as const)
    it(`a normal save, erase and replace work (${kind})`, async () => {
      if (kind === "missing") seam.procOff = true;
      else seam.procOther = true;
      const { log, contracts, memory, write, lock } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const own = log.createMemoryEventLog({ filePath: path.join(ana, "events.jsonl") });
      const target = own.append({ kind: "claim", scope, producer, content: { text: "CANARY_1" } });
      own.erase(target.id, { reason: "subject erasure", producer });
      expect(own.verifyChain().ok).toBe(true);
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
      } as never);
      await store.put({ ...record, content: "Ana's entry" });
      write.writeStoreFileSync(path.join(ana, "a.json"), "a\n");
      await write.writeStoreFile(path.join(ana, "b.json"), "b\n");
      await lock.writeFileAtomically(path.join(ana, "c.json"), "c\n");
      const now = files(ana);
      expect(now["events.jsonl"]).not.toContain("CANARY_1");
      expect(now["memory.json"]).toContain("Ana's entry");
      expect([now["a.json"], now["b.json"], now["c.json"]]).toEqual(["a\n", "b\n", "c\n"]);
    });

  it("appends work, and none reaches a log of the directory that took the place of the store's", async () => {
    const { MemoryReadLogSidecar } = await import("./stores/memory-read-log.js");
    const { write } = loaded;
    seam.procOff = true;
    const [log, reads] = ["log.jsonl", "m.json.reads.jsonl"];
    const entry = (id: string) =>
      ({ at: "2026-12-22T00:00:00.000Z", caller: "ana", kind: "get", ids: [id] }) as never;
    for (const back of [true, false]) {
      const own = new MemoryReadLogSidecar(path.join(ana, reads), 10);
      await own.entries(); // no log yet
      for (const name of [log, reads]) writeFileSync(path.join(bo, name), "Bo's\n");
      const at = whereabouts();
      let opens = 0;
      seam.around = {
        a: ana,
        b: bo,
        back,
        match: (call, name) => call === "open" && name === reads && (opens += 1) === 2,
      };
      seam.hits = 0;
      await own.append(entry("ana-1"));
      expect(seam.hits).toBe(1);
      expect(files(at().bo)).toEqual({ [log]: "Bo's\n", [reads]: "Bo's\n" });
      if (!back) exchangeNow();
      await own.append(entry("ana-2"));
      expect(readFileSync(path.join(ana, reads), "utf8")).toContain("ana-2");
      write.appendStoreFileSync(path.join(ana, log), "Ana's\n");
      await write.appendStoreFile(path.join(ana, log), "Ana's\n");
      expect(readFileSync(path.join(ana, log), "utf8")).toBe("Ana's\nAna's\n");
      for (const name of [log, reads]) rmSync(path.join(ana, name));
    }
  });

  for (const back of [true, false]) {
    it(`a replace that landed in the other directory is not reported as saved (${back ? "put back" : "left exchanged"})`, async () => {
      seam.procOff = true;
      const { log, contracts, memory, write, lock } = loaded;
      const scope = contracts.createMemoryScopeRef({
        id: "scope-a",
        scope: "agent",
        orgId: "acme",
        agentId: "a",
      });
      const own = log.createMemoryEventLog({
        filePath: path.join(ana, "events.jsonl"),
        fsync: false,
      });
      const target = own.append({ kind: "claim", scope, producer, content: { text: "CANARY_1" } });
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      await store.put({ ...record, content: "Ana's first entry" });
      const reset = (): void => {
        if (statSync(ana).ino !== inode) {
          rmSync(path.join(top, "t"), { recursive: true, force: true });
          swapBack();
        }
      };
      const inode = statSync(ana).ino;
      const swapBack = (): void => {
        seam.exchange = undefined;
        const fsRename = (from: string, to: string): void => {
          rename(from, to);
        };
        fsRename(ana, path.join(top, "t"));
        fsRename(bo, ana);
        fsRename(path.join(top, "t"), bo);
      };
      const { renameSync: rename } = await import("node:fs");
      const calls: Array<readonly [string, string, () => unknown]> = [
        [
          "erase",
          "events.jsonl",
          () => own.erase(target.id, { reason: "subject erasure", producer }),
        ],
        ["put", "memory.json", () => store.put({ ...record, content: "Ana's second entry" })],
        [
          "writeStoreFileSync",
          "a.json",
          () => write.writeStoreFileSync(path.join(ana, "a.json"), "a\n"),
        ],
        ["writeStoreFile", "b.json", () => write.writeStoreFile(path.join(ana, "b.json"), "b\n")],
        [
          "writeFileAtomically",
          "c.json",
          () => lock.writeFileAtomically(path.join(ana, "c.json"), "c\n"),
        ],
      ];
      for (const [what, name, run] of calls) {
        seam.hits = 0;
        exchangeInside(name, back);
        let refused = false;
        try {
          await run();
        } catch {
          refused = true;
        }
        seam.exchange = undefined;
        expect(seam.hits, what).toBe(1);
        expect(refused, what).toBe(true);
        reset();
      }
    });
  }
});

describe.skipIf(process.platform !== "linux")(
  "the stores that keep a file outside a record store's root",
  () => {
    for (const store of PINNED_STORES) {
      for (const back of [true, false])
        it(`${store.name}: a save does not replace Bo's file (${back ? "put back" : "left exchanged"})`, async () => {
          await (await store.open(bo)).write("same"); // the same name in both directories, also where the content gives the name
          const own = await store.open(ana);
          await own.write("same");
          await own.write("ana-1");
          const bos = treeOf(bo);
          const at = whereabouts();
          seam.exchange = { a: ana, b: bo, back, match: (to) => store.isData(path.basename(to)) };
          const outcome = await own.write("same").then(
            () => "saved",
            () => "refused",
          );
          seam.exchange = undefined;
          expect(seam.hits).toBe(1);
          expect(treeOf(at().bo)).toEqual(bos);
          expect(outcome).toBe(back ? "saved" : "refused");
          expect(Object.keys(treeOf(at().ana)).filter((name) => /\.tmp$/.test(name))).toEqual([]);
          if (!back) exchangeNow();
          expect(await own.read()).toContain("ana-1");
        });

      it(`${store.name}: a read does not return Bo's data`, async () => {
        await (await store.open(bo)).write("bo-1");
        const own = await store.open(ana);
        await own.write("ana-1");
        seam.around = {
          a: ana,
          b: bo,
          back: true,
          match: (call, name) => (call === "open" || call === "readFile") && store.isData(name),
        };
        const answer = await own.read().catch(() => "refused");
        seam.around = undefined;
        expect(seam.hits).toBe(1);
        expect(answer).not.toContain("bo-1");
      });
    }

    it("media vault: an erase does not overwrite or remove Bo's copy of the same image", async () => {
      const { FileSystemMediaVault } = await import("./multimodal/vault.js");
      const tenant = mediaTenant("acme");
      for (const [call, kind] of [
        ["open", ".blob"],
        ["unlink", ".blob"],
        ["open", ".meta.json"],
        ["unlink", ".meta.json"],
      ] as const) {
        await new FileSystemMediaVault(bo).put({ tenant, bytes: media("same") });
        const vault = new FileSystemMediaVault(ana);
        const { artifactRef } = await vault.put({ tenant, bytes: media("same") });
        const bos = treeOf(bo);
        seam.hits = 0;
        seam.around = {
          a: ana,
          b: bo,
          back: true,
          match: (made, name) => made === call && name.endsWith(kind),
        };
        expect(await vault.eraseArtifact(artifactRef, tenant)).toBe(true);
        seam.around = undefined;
        expect(seam.hits, `${call} ${kind}`).toBe(1);
        expect(treeOf(bo), `${call} ${kind}`).toEqual(bos);
        expect(treeOf(ana), `${call} ${kind}`).toEqual({});
      }
    });

    it("FAISS sidecar: a damaged file is moved aside in its own directory", async () => {
      await (await openFaiss(bo)).put(faissRecord("bo-1"));
      const own = await openFaiss(ana);
      writeFileSync(path.join(ana, "faiss.json"), "damaged {");
      const bos = files(bo);
      exchangeInside(/\.corrupt-/, true);
      await expect(own.list()).rejects.toMatchObject({ name: "FaissSidecarCorruptError" });
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(bo)).toEqual(bos);
      expect(Object.values(files(ana))).toEqual(["damaged {"]);
    });

    it("embedded graph database: the rebuilt database replaces the store's own file only", async () => {
      const { KuzuLocalMemoryStore } = await import("./backends/memory-kuzu-local.js");
      const open = (directory: string) =>
        KuzuLocalMemoryStore.open(path.join(directory, "graph.db"), {
          loadModule: fakeKuzu().loadModule,
          embedder: null,
        });
      await (await open(bo)).put(faissRecord("bo-1"));
      const own = await open(ana);
      const first = await own.put(faissRecord("ana-1"));
      await own.put(faissRecord("ana-2"));
      const bos = files(bo);
      exchangeInside("graph.db", true);
      await own.delete(first.id);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(files(bo)).toEqual(bos);
      expect((await own.list()).map((each) => each.content)).toEqual(["ana-2"]);
      expect(Object.keys(files(ana))).toEqual(["graph.db"]);
    });

    it("document store: a save takes and releases the turn in its own directory, and leaves Bo's turn alone", async () => {
      const { memory } = loaded;
      const store = new memory.FileMemoryStore(path.join(ana, "memory.json"), {
        embedder: null,
        selector: null,
        encryption: false,
        readLog: false,
        lockTimeoutMs: 250,
      } as never);
      await store.put({ ...record, content: "Ana's first entry" });
      const turn = "memory.json.selection-dispatch.lock";
      symlinkSync("another process", path.join(bo, turn));
      const at = whereabouts();
      exchangeInside("memory.json", false);
      await store.put({ ...record, content: "Ana's second entry" }).catch(() => undefined);
      seam.exchange = undefined;
      expect(seam.hits).toBe(1);
      expect(readdirSync(at().bo)).toEqual([turn]);
      expect(readdirSync(at().ana)).not.toContain(turn);
    });
  },
);

describe.skipIf(process.platform !== "linux")("those stores without a usable /proc/self/fd", () => {
  for (const store of PINNED_STORES) {
    it(`${store.name}: saves and reads work, and another directory at the path is refused`, async () => {
      seam.procOff = true;
      const own = await store.open(ana);
      await own.write("ana-1");
      await own.write("ana-2");
      expect(await own.read()).toContain("ana-1");
      await (await store.open(bo)).write("bo-1");
      const bos = treeOf(bo);
      exchangeNow();
      const refused = { code: "MEM_STORE_FILE_REFUSED" };
      await expect(own.write("ana-3")).rejects.toMatchObject(refused);
      await expect(own.read()).rejects.toMatchObject(refused);
      expect(treeOf(ana)).toEqual(bos);
    });

    for (const back of [true, false])
      it(`${store.name}: a save that landed in the other directory is not reported as saved (${back ? "put back" : "left exchanged"})`, async () => {
        seam.procOff = true;
        const own = await store.open(ana);
        await own.write("same");
        seam.exchange = { a: ana, b: bo, back, match: (to) => store.isData(path.basename(to)) };
        await expect(own.write("same")).rejects.toThrow();
        seam.exchange = undefined;
        expect(seam.hits).toBe(1);
      });
  }
});
