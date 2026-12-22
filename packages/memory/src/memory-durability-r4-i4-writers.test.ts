/**
 * R4 durability line, invariant I4 (A4) and N-10: every write into a store directory goes through a random temp name opened
 * O_CREAT|O_EXCL|O_NOFOLLOW (mode 0600), is flushed, renamed over its target, and the directory is flushed after it; a write refuses
 * (and touches nothing a symlink points at) when its target name is a symlink or its parent directory is a symlink.
 * One describe per writer. Where the refusal is not specified, the minimal safe outcome is asserted: the victim file stays
 * byte-identical and nothing is created outside the store directory.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>; no network.
 */
import { constants, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/** Every create, rename and link call on a path, recorded while `calls.on` holds (the wrappers pass every call through to the real function). */
const calls = vi.hoisted(() => ({ on: false, log: [] as Array<{ fn: string; path: string; to?: string; flags?: unknown }> }));
/** A name in a held directory (`/proc/self/fd/<fd>/<name>`) as the path it stands for when the call is made: the directory that descriptor holds. */
const inHeld = (value: string): string => value.replace(/^\/proc\/self\/fd\/\d+(?=\/)/, (held) => readlinkSync(held)).replace(/\/\.$/, "");
const asPath = (value: unknown): string | undefined => (typeof value === "string" ? inHeld(value) : value instanceof URL ? value.pathname : undefined);
const note = (fn: string, file: unknown, flags?: unknown, to?: unknown): void => {
  const p = asPath(file);
  if (calls.on && p !== undefined) calls.log.push({ fn, path: p, ...(flags === undefined ? {} : { flags }), ...(asPath(to) === undefined ? {} : { to: asPath(to) }) });
};
const optionFlag = (options: unknown, fallback: string): unknown => (options !== null && typeof options === "object" && "flag" in options ? (options as { flag: unknown }).flag : fallback);
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const wrapped = {
    ...real,
    openSync: ((file: never, flags: never, ...rest: never[]) => { note("open", file, flags); return (real.openSync as (...a: unknown[]) => number)(file, flags, ...rest); }) as typeof real.openSync,
    writeFileSync: ((file: never, data: never, options: never) => { if (typeof file === "string") note("open", file, optionFlag(options, "w")); return (real.writeFileSync as (...a: unknown[]) => void)(file, data, options); }) as typeof real.writeFileSync,
    appendFileSync: ((file: never, data: never, options: never) => { if (typeof file === "string") note("open", file, optionFlag(options, "a")); return (real.appendFileSync as (...a: unknown[]) => void)(file, data, options); }) as typeof real.appendFileSync,
    copyFileSync: ((from: never, to: never, mode: never) => { note("open", to, mode); return (real.copyFileSync as (...a: unknown[]) => void)(from, to, mode); }) as typeof real.copyFileSync,
    renameSync: ((from: never, to: never) => { note("publish", from, undefined, to); return real.renameSync(from, to); }) as typeof real.renameSync,
    linkSync: ((from: never, to: never) => { note("publish", from, undefined, to); return real.linkSync(from, to); }) as typeof real.linkSync
  };
  return { ...wrapped, default: wrapped };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const wrapped = {
    ...real,
    open: ((file: never, flags: never, ...rest: never[]) => { note("open", file, flags); return (real.open as (...a: unknown[]) => Promise<unknown>)(file, flags, ...rest); }) as typeof real.open,
    writeFile: ((file: never, data: never, options: never) => { if (typeof file === "string") note("open", file, optionFlag(options, "w")); return (real.writeFile as (...a: unknown[]) => Promise<void>)(file, data, options); }) as typeof real.writeFile,
    appendFile: ((file: never, data: never, options: never) => { if (typeof file === "string") note("open", file, optionFlag(options, "a")); return (real.appendFile as (...a: unknown[]) => Promise<void>)(file, data, options); }) as typeof real.appendFile,
    copyFile: ((from: never, to: never, mode: never) => { note("open", to, mode); return (real.copyFile as (...a: unknown[]) => Promise<void>)(from, to, mode); }) as typeof real.copyFile,
    rename: ((from: never, to: never) => { note("publish", from, undefined, to); return real.rename(from, to); }) as typeof real.rename,
    link: ((from: never, to: never) => { note("publish", from, undefined, to); return real.link(from, to); }) as typeof real.link
  };
  return { ...wrapped, default: wrapped };
});

import { createMemoryEventLog, createMemoryVectorJsonlStore, repairMemoryEventLog } from "./event-log/index.js";
import { createMemoryScopeRef } from "./contracts.js";
import { writeFileExclusively } from "./memory-file-lock.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
beforeEach(() => { calls.on = false; calls.log.length = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_41";
const BO = "Bo keeps the spare key ERASURE_CANARY_42";
const VICTIM_TEXT = "VICTIM_FILE_ERASURE_CANARY_43: this file lives outside the store and must stay as it is\n";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

async function root(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r4-i4-")));
  dirs.push(dir);
  return dir;
}
/** A store directory, an outside directory holding a victim file, and a symlink to the store directory. */
async function layout() {
  const top = await root();
  const dir = path.join(top, "store");
  const outside = path.join(top, "outside");
  await mkdir(dir);
  await mkdir(outside);
  const victim = path.join(outside, "victim.txt");
  await writeFile(victim, VICTIM_TEXT, { mode: 0o600 });
  const linkDir = path.join(top, "link");
  await symlink(dir, linkDir);
  const file = path.join(dir, "memory.json");
  return { top, dir, outside, victim, linkDir, file, viaLink: path.join(linkDir, "memory.json") };
}
const clearStore = (file: string) => new FileMemoryStore(file, CLEAR as never);
const sealedStore = (file: string) => new FileMemoryStore(file, { embedder: null, selector: null } as never);
const victimText = (victim: string): string => readFileSync(victim, "utf8");
/** Every entry under `dir` with its type and bytes, so "nothing changed" is one equality. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const info = lstatSync(full);
      const rel = path.relative(dir, full);
      if (info.isDirectory()) { out[rel] = "dir"; walk(full); }
      else if (info.isSymbolicLink()) out[rel] = "link";
      else out[rel] = `file:${readFileSync(full).toString("hex")}`;
    }
  };
  walk(dir);
  return out;
}
const modeOf = (file: string): number => lstatSync(file).mode & 0o777;
/** Names in `dir` that are neither the given final names nor lock files: a temp file left behind shows up here. */
const strays = (dir: string, final: readonly string[]): string[] => readdirSync(dir).filter((name) => !final.includes(name) && !name.endsWith(".lock"));
const attempt = async (run: () => unknown): Promise<"ok" | "refused"> => {
  try { await run(); return "ok"; } catch { return "refused"; }
};

/**
 * The problems found in how `target` was published during the recorded calls (empty when the discipline holds): the temp file is
 * opened with numeric O_CREAT|O_EXCL|O_NOFOLLOW flags, its name carries random hex that a second writer cannot guess from the pid or the
 * target, and the directory is opened (flushed) after the publish.
 */
function publishProblems(dir: string, target: string, expectDirectoryFlush = true): string[] {
  const problems: string[] = [];
  const publishes = calls.log.filter((call) => call.fn === "publish" && call.to === target);
  if (publishes.length === 0) return [`no rename or link onto ${path.basename(target)} was observed`];
  for (const publish of publishes) {
    const temp = path.basename(publish.path);
    const opens = calls.log.filter(
      (call) =>
        call.fn === "open" &&
        (call.path === publish.path ||
          (/^\/proc\/self\/fd\/\d+\//.test(call.path) && path.basename(call.path) === temp))
    );
    const flagged = opens.some((open) => typeof open.flags === "number" && (open.flags & constants.O_CREAT) !== 0 && (open.flags & constants.O_EXCL) !== 0 && (open.flags & constants.O_NOFOLLOW) !== 0);
    if (!flagged) problems.push(`temp ${temp} was opened with flags ${JSON.stringify(opens.map((open) => open.flags))}, not numeric O_CREAT|O_EXCL|O_NOFOLLOW`);
    const suffix = temp.startsWith(path.basename(target)) ? temp.slice(path.basename(target).length) : temp;
    if (!/[0-9a-f]{8,}/.test(suffix)) problems.push(`temp name suffix "${suffix}" carries no random hex run`);
    if (path.dirname(publish.path) !== dir) problems.push(`temp ${temp} is not inside the store dir`);
    if (expectDirectoryFlush) {
      const at = calls.log.indexOf(publish);
      const flushed = calls.log.slice(at + 1).some(
        (call) => call.fn === "open" && (call.path === dir || /^\/proc\/self\/fd\/\d+\/\.$/.test(call.path))
      );
      if (!flushed) problems.push(`the store dir was not opened for a flush after the publish of ${temp}`);
    }
  }
  return [...new Set(problems)];
}
const record = (): void => { calls.log.length = 0; calls.on = true; };

describe("I4 tombstone sidecar writer", () => {
  async function parked() {
    const at = await layout();
    const store = clearStore(at.file);
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    return { at, store, ana, sidecar: `${at.file}.tombstones.json` };
  }

  it("publishes the sidecar through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW, then flushes the directory", async () => {
    const { at, store, ana, sidecar } = await parked();
    record();
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    calls.on = false;
    expect(publishProblems(at.dir, sidecar), "sidecar publish discipline").toEqual([]);
  });

  it("a store dir reached through a symlink is written at its real path (the documented realpath contract), and the link stays a link", async () => {
    const { at, ana } = await parked();
    const outcome = await attempt(() => clearStore(at.viaLink).tombstone(ana.id, { reason: "decay-eviction" }));
    expect(outcome, "the symlinked directory resolves to the real store dir").toBe("ok");
    expect(lstatSync(at.linkDir).isSymbolicLink(), "the link itself is not replaced").toBe(true);
    expect(lstatSync(`${at.file}.tombstones.json`).isFile(), "the sidecar sits at the real path").toBe(true);
    expect(strays(at.dir, ["memory.json", "memory.json.tombstones.json"]), "entries other than the document and the sidecar").toEqual([]);
  });

  it("leaves a symlink planted at the sidecar name pointing at an outside file untouched", async () => {
    const { at, store, ana, sidecar } = await parked();
    await symlink(at.victim, sidecar);
    const outsideBefore = snapshot(at.outside);
    await attempt(() => store.tombstone(ana.id, { reason: "decay-eviction" }));
    expect(victimText(at.victim), "the file behind the sidecar symlink is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
  });

  it("writes a 0600 sidecar and leaves no temp file", async () => {
    const { at, store, ana, sidecar } = await parked();
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    expect(lstatSync(sidecar).isFile(), "the sidecar is a regular file").toBe(true);
    expect(modeOf(sidecar).toString(8), "sidecar mode").toBe("600");
    expect(strays(at.dir, ["memory.json", "memory.json.tombstones.json"]), "entries other than the document and the sidecar").toEqual([]);
  });
});

describe("I4 document writer", () => {
  it("publishes the document through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW, then flushes the directory", async () => {
    const at = await layout();
    record();
    await clearStore(at.file).put({ ...base, content: ANA });
    calls.on = false;
    expect(publishProblems(at.dir, at.file), "document publish discipline").toEqual([]);
  });

  it("a document name that is a symlink is refused and is not followed to its real file", async () => {
    const at = await layout();
    const seed = await root();
    const seedFile = path.join(seed, "seed.json");
    await clearStore(seedFile).put({ ...base, content: BO }); // a valid document, so a refusal is not just a failed load
    const document = readFileSync(seedFile, "utf8");
    await writeFile(at.victim, document, { mode: 0o600 });
    await symlink(at.victim, at.file);
    const outsideBefore = snapshot(at.outside);
    const outcome = await attempt(() => clearStore(at.file).put({ ...base, content: ANA }));
    expect(outcome, "a put onto a document name that is a symlink is refused").toBe("refused");
    expect(lstatSync(at.file).isSymbolicLink(), "the link at the document name is still a link").toBe(true);
    expect(victimText(at.victim), "the file behind the document link is byte-identical").toBe(document);
    expect(snapshot(at.outside), "nothing was created or changed outside the store dir").toEqual(outsideBefore);
    expect(readdirSync(at.dir).filter((name) => name !== "memory.json"), "no temp file or other entry beside the link").toEqual([]);
  });

  it("a put through a symlinked store dir lands in the real dir, and the link stays a link", async () => {
    const at = await layout();
    const outcome = await attempt(() => clearStore(at.viaLink).put({ ...base, content: ANA }));
    expect(outcome, "the symlinked directory resolves to the real store dir").toBe("ok");
    expect(lstatSync(at.linkDir).isSymbolicLink(), "the link itself is not replaced").toBe(true);
    expect(strays(at.dir, ["memory.json"]), "entries other than the document").toEqual([]);
  });

  it("writes a 0600 document and leaves no temp file", async () => {
    const at = await layout();
    await clearStore(at.file).put({ ...base, content: ANA });
    expect(modeOf(at.file).toString(8), "document mode").toBe("600");
    expect(strays(at.dir, ["memory.json"]), "entries other than the document").toEqual([]);
  });
});

describe("I4 read log writers (rewrite and append)", () => {
  async function withReads() {
    const at = await layout();
    const store = clearStore(at.file);
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
    await store.get(ana.id);
    await store.get(bo.id);
    await (store as unknown as { readAccessLog(): Promise<unknown> }).readAccessLog(); // the appends are queued: this returns after they ran
    return { at, store, ana, bo, log: `${at.file}.reads.jsonl` };
  }
  const erase = (store: FileMemoryStore, id: string) => (store as unknown as { delete(id: string): Promise<unknown> }).delete(id);

  it("N-10: a symlink planted at <readlog>.<pid>.tmp is not written through, and the read log is a regular file in the store dir afterwards", async () => {
    const { at, store, ana, log } = await withReads();
    await symlink(at.victim, `${log}.${process.pid}.tmp`);
    const outsideBefore = snapshot(at.outside);
    await attempt(() => erase(store, ana.id));
    expect(victimText(at.victim), "the file behind the planted temp symlink is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(lstatSync(log).isFile(), "the read log is a regular file").toBe(true);
    expect(path.dirname(path.resolve(log)), "the read log lives in the store dir").toBe(at.dir);
  });

  it("the erase of a read id still removes the id from the read log when a temp symlink is planted", async () => {
    const { at, store, ana, log } = await withReads();
    await symlink(at.victim, `${log}.${process.pid}.tmp`);
    await attempt(() => erase(store, ana.id));
    expect(await readFile(log, "utf8"), "the read log no longer names Ana's id").not.toContain(ana.id);
  });

  it("rewrites the read log through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW, then flushes the directory", async () => {
    const { at, store, ana, log } = await withReads();
    record();
    await erase(store, ana.id);
    calls.on = false;
    expect(publishProblems(at.dir, log), "read log rewrite discipline").toEqual([]);
  });

  it("does not append through a symlinked read log name", async () => {
    const at = await layout();
    const store = clearStore(at.file);
    const ana = await store.put({ ...base, content: ANA });
    await symlink(at.victim, `${at.file}.reads.jsonl`);
    await store.get(ana.id);
    await (store as unknown as { readAccessLog(): Promise<unknown> }).readAccessLog();
    expect(victimText(at.victim), "the file behind the read log symlink is byte-identical").toBe(VICTIM_TEXT);
  });

  it("a store dir reached through a symlink keeps its read log at the real path, like the document, and the link stays a link", async () => {
    const at = await layout();
    const ana = await clearStore(at.file).put({ ...base, content: ANA });
    const viaLink = clearStore(at.viaLink);
    await viaLink.get(ana.id);
    expect(lstatSync(at.linkDir).isSymbolicLink(), "the link itself is not replaced").toBe(true);
    expect(readdirSync(at.dir).filter((name) => name.endsWith(".reads.jsonl")), "one read log in the real dir").toEqual(["memory.json.reads.jsonl"]);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl"]), "no temp or other entry").toEqual([]);
  });

  it("writes 0600 read log files and leaves no temp file after a rewrite", async () => {
    const { at, store, ana, log } = await withReads();
    expect(modeOf(log).toString(8), "read log mode after appends").toBe("600");
    await erase(store, ana.id);
    expect(modeOf(log).toString(8), "read log mode after rewrite").toBe("600");
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "entries other than document, read log, sidecar").toEqual([]);
  });
});

describe("I4 event log writers (erase, anchor, repair, vector cache, append)", () => {
  const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
  const producer = { id: "w", source: "learning" as const };
  const add = (log: ReturnType<typeof createMemoryEventLog>, text: string) => log.append({ kind: "claim", scope, producer, content: { text }, tags: ["t"], metadata: { note: text } });

  it("erase: a symlink planted at <log>.erase-<pid>.tmp is not written through", async () => {
    const at = await layout();
    const file = path.join(at.dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "first");
    const target = add(log, ANA);
    await symlink(at.victim, `${file}.erase-${process.pid}.tmp`);
    await attempt(() => log.erase!(target.id, { reason: "request", producer: { id: "dpo", source: "user" as const } }));
    expect(victimText(at.victim), "the file behind the planted erase temp symlink is byte-identical").toBe(VICTIM_TEXT);
  });

  it("erase: the log is rewritten through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW, then flushes the directory", async () => {
    const at = await layout();
    const file = path.join(at.dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "first");
    const target = add(log, ANA);
    record();
    log.erase!(target.id, { reason: "request", producer: { id: "dpo", source: "user" as const } });
    calls.on = false;
    expect(publishProblems(at.dir, file), "event log erase discipline").toEqual([]);
  });

  it("anchor: a symlink planted at <log>.anchor.json.tmp is not written through by an append", async () => {
    const at = await layout();
    const file = path.join(at.dir, "events.jsonl");
    await symlink(at.victim, `${file}.anchor.json.tmp`);
    const log = createMemoryEventLog({ filePath: file });
    await attempt(() => add(log, ANA));
    expect(victimText(at.victim), "the file behind the planted anchor temp symlink is byte-identical").toBe(VICTIM_TEXT);
  });

  it("anchor: the anchor is published through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW, then flushes the directory", async () => {
    const at = await layout();
    const file = path.join(at.dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    record();
    add(log, ANA);
    calls.on = false;
    expect(publishProblems(at.dir, `${file}.anchor.json`), "anchor publish discipline").toEqual([]);
  });

  describe("repair", () => {
    async function damagedLog() {
      const at = await layout();
      const file = path.join(at.dir, "events.jsonl");
      const log = createMemoryEventLog({ filePath: file });
      for (let i = 0; i < 4; i += 1) add(log, `event ${i}`);
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      lines[1] = lines[1]!.replace("event 1", "TAMPERED 1");
      await writeFile(file, `${lines.join("\n")}\n`);
      return { at, file };
    }

    it("a symlink planted at <log>.repair.tmp is not written through", async () => {
      const { at, file } = await damagedLog();
      await symlink(at.victim, `${file}.repair.tmp`);
      await attempt(() => repairMemoryEventLog({ filePath: file, now: () => "2026-11-20T00:00:00.000Z" }));
      expect(victimText(at.victim), "the file behind the planted repair temp symlink is byte-identical").toBe(VICTIM_TEXT);
    });

    it("the cut log is published through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW, then flushes the directory", async () => {
      const { at, file } = await damagedLog();
      record();
      repairMemoryEventLog({ filePath: file, now: () => "2026-11-20T00:00:00.000Z" });
      calls.on = false;
      expect(publishProblems(at.dir, file), "repair publish discipline").toEqual([]);
    });
  });

  it("vector cache: a compaction publishes through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW", async () => {
    const at = await layout();
    const file = path.join(at.dir, "vectors.jsonl");
    const store = createMemoryVectorJsonlStore({ filePath: file, maxEntries: 2, fsync: true });
    record();
    for (let i = 0; i < 40; i += 1) store.put(`key-${i}`, [i, i + 1]);
    calls.on = false;
    expect(publishProblems(at.dir, file), "vector cache compaction discipline").toEqual([]);
  });

  it("appending through a symlinked parent directory writes nothing into the real dir", async () => {
    const at = await layout();
    const log = createMemoryEventLog({ filePath: path.join(at.linkDir, "events.jsonl") });
    await attempt(() => add(log, ANA));
    expect(snapshot(at.dir), "the real dir behind the symlink stays empty").toEqual({});
  });

  it("erasing through a symlinked parent directory leaves the real dir byte-identical", async () => {
    const at = await layout();
    const real = createMemoryEventLog({ filePath: path.join(at.dir, "events.jsonl") });
    add(real, "first");
    const target = add(real, ANA);
    const before = snapshot(at.dir);
    await attempt(() => createMemoryEventLog({ filePath: path.join(at.linkDir, "events.jsonl") }).erase!(target.id, { reason: "request", producer: { id: "dpo", source: "user" as const } }));
    expect(snapshot(at.dir), "the real dir behind the symlink is unchanged").toEqual(before);
  });
});

describe("I4 file lock token writer", () => {
  it("creates the lock token file with mode 0600", async () => {
    const at = await layout();
    let seen = "(lock file not found)";
    await writeFileExclusively(at.file, async () => {
      seen = existsSync(`${at.file}.lock`) ? (modeOf(`${at.file}.lock`) & 0o777).toString(8) : seen;
      return "{}\n";
    });
    expect(seen, "lock file mode while the lock is held").toBe("600");
  });

  it("a locked write through a symlinked parent directory is taken at the real path, and the link stays a link", async () => {
    const at = await layout();
    const outcome = await attempt(() => writeFileExclusively(path.join(at.linkDir, "locked.json"), async () => "{}\n", { timeoutMs: 500 }));
    expect(outcome, "the symlinked directory resolves to the real store dir").toBe("ok");
    expect(lstatSync(at.linkDir).isSymbolicLink(), "the link itself is not replaced").toBe(true);
    expect(readdirSync(at.dir), "the document sits in the real dir and no lock or temp stays").toEqual(["locked.json"]);
  });

  it("does not write through a symlink planted at the lock name (the file it points at stays as it was)", async () => {
    const at = await layout();
    await symlink(at.victim, `${at.file}.lock`);
    const outcome = await attempt(() => writeFileExclusively(at.file, async () => "{}\n", { timeoutMs: 300 }));
    expect(outcome, "a lock name that is a symlink is not taken").toBe("refused");
    expect(victimText(at.victim), "the file behind the lock symlink is byte-identical").toBe(VICTIM_TEXT);
  });
});

describe("I4 keyfile writer (sealed store, first write)", () => {
  it("publishes the keyfile through a random temp opened O_CREAT|O_EXCL|O_NOFOLLOW, then flushes the directory", async () => {
    const at = await layout();
    record();
    await sealedStore(at.file).put({ ...base, content: ANA });
    calls.on = false;
    expect(publishProblems(at.dir, `${at.file}.key`), "keyfile publish discipline").toEqual([]);
  });

  it("a sealed first write through a symlinked store dir puts the key and the document in the real dir", async () => {
    const at = await layout();
    const outcome = await attempt(() => sealedStore(at.viaLink).put({ ...base, content: ANA }));
    expect(outcome, "the symlinked directory resolves to the real store dir").toBe("ok");
    expect(lstatSync(at.linkDir).isSymbolicLink(), "the link itself is not replaced").toBe(true);
    expect(modeOf(`${at.file}.key`).toString(8), "keyfile mode").toBe("600");
  });

  it("does not write through a symlink planted at the keyfile name", async () => {
    const at = await layout();
    await symlink(at.victim, `${at.file}.key`);
    const outsideBefore = snapshot(at.outside);
    await attempt(() => sealedStore(at.file).put({ ...base, content: ANA }));
    expect(victimText(at.victim), "the file behind the keyfile symlink is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
  });

  it("writes a 0600 keyfile and leaves no temp file", async () => {
    const at = await layout();
    await sealedStore(at.file).put({ ...base, content: ANA });
    expect(modeOf(`${at.file}.key`).toString(8), "keyfile mode").toBe("600");
    expect(strays(at.dir, ["memory.json", "memory.json.key"]), "entries other than document and keyfile").toEqual([]);
  });
});

describe("I4 source guard", () => {
  const read = (relative: string): string => readFileSync(path.join(import.meta.dirname, relative), "utf8");

  it("stores/memory-read-log.ts no longer names its temp file after the pid", () => {
    expect(read("stores/memory-read-log.ts"), "the read log rewrite temp name pattern").not.toContain("`${file}.${process.pid}.tmp`");
    expect(read("stores/memory-read-log.ts"), "any pid-derived temp name in the read log").not.toMatch(/\.\$\{process\.pid\}\.tmp/);
  });

  it("the event-log writers no longer use fixed or pid-derived temp names", () => {
    expect(read("event-log/erase.ts"), "erase temp name").not.toMatch(/erase-\$\{process\.pid\}/);
    expect(read("event-log/anchor.ts"), "anchor temp name").not.toMatch(/`\$\{target\}\.tmp`/);
    expect(read("event-log/repair.ts"), "repair temp name").not.toContain(".repair.tmp");
  });
});
