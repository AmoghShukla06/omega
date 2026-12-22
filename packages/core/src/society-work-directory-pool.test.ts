/**
 * A member's copy of the work directory, and every walk of one, work on a few files at once.
 *
 * The copy makes its directories first, in snapshot order, then puts its links and files in, a bounded number at a
 * time; a walk lists the whole tree first (so `maxFiles` and `maxBytes` stop it before any file is read), then hashes
 * its files, a bounded number at a time. What a copy holds, the order a snapshot lists its entries in, the bytes a
 * copy reports, and what a merge brings back are what they were when one file was done at a time. When one file
 * fails, no more are started, and the error comes out only once every file already started has settled, so a
 * failed copy is removed with nothing still writing into it.
 *
 * Real temporary directories (and the `git` command). `copyFile` and `createReadStream` are wrapped to count the
 * files in flight and, in one test, to hold them open.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSocietyWorkDirectoryCopy,
  mergeSocietyWorkDirectoryCopies,
  removeSocietyWorkDirectoryCopy,
  resolveSocietyMemberWorkDirectoryOptions,
  sameSocietyWorkDirectoryEntry,
  snapshotSocietyWorkDirectory,
  type SocietyWorkDirectoryCopy,
} from "./society-work-directory.js";

/** The most files one copy or one walk works on at once (`FILE_WORK_CONCURRENCY` in society-work-directory.ts). */
const MOST_AT_ONCE = 8;

type CopyFileHook = (real: () => Promise<void>, source: string) => Promise<void>;
const state = vi.hoisted(() => ({
  copyFile: undefined as CopyFileHook | undefined,
  copies: { started: 0, inFlight: 0, mostInFlight: 0 },
  streams: { opened: 0, open: 0, mostOpen: 0 },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const copyFile = (async (source: string, destination: string, mode?: number): Promise<void> => {
    state.copies.started += 1;
    state.copies.inFlight += 1;
    state.copies.mostInFlight = Math.max(state.copies.mostInFlight, state.copies.inFlight);
    try {
      const real = (): Promise<void> => actual.copyFile(source, destination, mode);
      // A turn of the event loop first, so every copy the pool starts now is in flight at once.
      await new Promise<void>((done) => setImmediate(done));
      await (state.copyFile === undefined ? real() : state.copyFile(real, source));
    } finally {
      state.copies.inFlight -= 1;
    }
  }) as typeof actual.copyFile;
  return { ...actual, copyFile, default: { ...actual, copyFile } };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const createReadStream = ((...args: Parameters<typeof actual.createReadStream>) => {
    const stream = actual.createReadStream(...args);
    state.streams.opened += 1;
    state.streams.open += 1;
    state.streams.mostOpen = Math.max(state.streams.mostOpen, state.streams.open);
    // `end` comes before the hash's loop over the stream finishes, so before its worker opens the next file.
    let counted = true;
    const done = (): void => {
      if (counted) state.streams.open -= 1;
      counted = false;
    };
    stream.once("end", done);
    stream.once("error", done);
    return stream;
  }) as typeof actual.createReadStream;
  return { ...actual, createReadStream, default: { ...actual, createReadStream } };
});

const scratch: string[] = [];
afterEach(() => {
  state.copyFile = undefined;
  state.copies = { started: 0, inFlight: 0, mostInFlight: 0 };
  state.streams = { opened: 0, open: 0, mostOpen: 0 };
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-society-pool-")));
  scratch.push(dir);
  return dir;
}

/** `git` in `cwd`, with a fixed identity, no hooks and no signing, and none of the caller's repository variables. */
const GIT_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      ![
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
      ].includes(key),
  ),
);
function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Society Test",
      "-c",
      "user.email=society-test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

/** The path of the `index`th file of `fillTree`. */
const fileOf = (index: number): string =>
  `pkg${index % 6}/${index % 2 === 0 ? "a-c" : "a"}/m${index % 5}/f${index}.ts`;

/**
 * A work directory of `files` regular files over nested directories (names with `-` and `.`, which sort before `/`),
 * some executable and one empty, with a relative and an absolute symbolic link, an empty directory, a skipped
 * `node_modules` and ignored `__pycache__` folders.
 */
function fillTree(root: string, files: number): void {
  for (let index = 0; index < files; index++) {
    const path = join(root, ...fileOf(index).split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `export const value${index} = ${index};\n`.repeat((index % 40) + 1));
    chmodSync(path, index % 7 === 0 ? 0o755 : 0o644);
  }
  mkdirSync(join(root, "a.b"), { recursive: true });
  writeFileSync(join(root, "a.b", "empty.txt"), "");
  mkdirSync(join(root, "empty", "inner"), { recursive: true });
  symlinkSync("pkg0/a-c/m0/f0.ts", join(root, "link-relative"));
  symlinkSync(join(root, "pkg1"), join(root, "pkg1", "link-absolute"));
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(root, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(root, "__pycache__"), { recursive: true });
  writeFileSync(join(root, "__pycache__", "x.pyc"), "x");
  mkdirSync(join(root, "pkg2", "__pycache__"), { recursive: true });
  writeFileSync(join(root, "pkg2", "__pycache__", "y.pyc"), "y");
}

/** The relative paths a walk lists, in its order: each directory's names sorted, a directory before what it holds. */
function referenceOrder(root: string, prefix = ""): string[] {
  const order: string[] = [];
  const dir = prefix.length === 0 ? root : join(root, ...prefix.split("/"));
  for (const name of readdirSync(dir).sort()) {
    if (name === "__pycache__" || name === ".git" || name === "node_modules") continue;
    const relative = prefix.length === 0 ? name : `${prefix}/${name}`;
    order.push(relative);
    if (lstatSync(join(dir, name)).isDirectory()) order.push(...referenceOrder(root, relative));
  }
  return order;
}

/** A turn of the event loop, `count` times. */
async function turns(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await new Promise<void>((done) => setImmediate(done));
}

describe("a member's copy works on a few files at once", () => {
  it("holds what the snapshot holds, entry for entry and in the walk's order, with the bytes of its files", async () => {
    const root = join(scratchDir(), "work");
    mkdirSync(root);
    fillTree(root, 300);
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: scratchDir() });
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    expect([...snapshot.entries.keys()]).toEqual(referenceOrder(root));
    expect(snapshot.skipped).toEqual(["node_modules"]);
    // Hashed a bounded number at a time, and more than one at a time.
    expect(state.streams.opened).toBe(301);
    expect(state.streams.mostOpen).toBeGreaterThan(1);
    expect(state.streams.mostOpen).toBeLessThanOrEqual(MOST_AT_ONCE);

    const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
    try {
      expect(state.copies.started).toBe(301);
      expect(state.copies.mostInFlight).toBeGreaterThan(1);
      expect(state.copies.mostInFlight).toBeLessThanOrEqual(MOST_AT_ONCE);
      const again = await snapshotSocietyWorkDirectory(copy.path, options);
      expect([...again.entries.keys()]).toEqual([...snapshot.entries.keys()]);
      for (const [relative, entry] of snapshot.entries) {
        expect(sameSocietyWorkDirectoryEntry(again.entries.get(relative), entry), relative).toBe(
          true,
        );
      }
      expect(lstatSync(join(copy.path, "empty", "inner")).isDirectory()).toBe(true);
      expect(lstatSync(join(copy.path, "node_modules")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(copy.path, "__pycache__"))).toBe(false);
      let bytes = 0;
      for (const [relative, entry] of snapshot.entries) {
        if (entry.kind === "file") bytes += lstatSync(join(root, ...relative.split("/"))).size;
      }
      expect(copy.copyBytes).toBe(bytes);
    } finally {
      await removeSocietyWorkDirectoryCopy(copy);
    }
  });

  it("stops a walk at maxFiles or maxBytes, with the same messages, before reading any file", async () => {
    const root = join(scratchDir(), "work");
    mkdirSync(root);
    fillTree(root, 300);
    const parentDirectory = scratchDir();
    await expect(
      snapshotSocietyWorkDirectory(
        root,
        resolveSocietyMemberWorkDirectoryOptions({ parentDirectory, maxFiles: 300 }),
      ),
    ).rejects.toThrow(/^the work directory holds more than maxFiles \(300\) files$/);
    expect(state.streams.opened).toBe(0);
    let bytes = 0;
    for (let index = 0; index < 300; index++)
      bytes += lstatSync(join(root, ...fileOf(index).split("/"))).size;
    await expect(
      snapshotSocietyWorkDirectory(
        root,
        resolveSocietyMemberWorkDirectoryOptions({ parentDirectory, maxBytes: bytes - 1 }),
      ),
    ).rejects.toThrow(
      new RegExp(`^the work directory holds more than maxBytes \\(${bytes - 1}\\) bytes of files$`),
    );
    expect(state.streams.opened).toBe(0);
    await expect(
      snapshotSocietyWorkDirectory(
        root,
        resolveSocietyMemberWorkDirectoryOptions({
          parentDirectory,
          maxFiles: 301,
          maxBytes: bytes,
        }),
      ),
    ).resolves.toBeDefined();
  });

  it("removes a copy whose source file is gone since the snapshot, and nothing is written into it after", async () => {
    const root = join(scratchDir(), "work");
    mkdirSync(root);
    fillTree(root, 200);
    const parentDirectory = scratchDir();
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory });
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    unlinkSync(join(root, ...fileOf(57).split("/")));
    await expect(createSocietyWorkDirectoryCopy(snapshot, options)).rejects.toThrow(/ENOENT/);
    expect(state.copies.inFlight).toBe(0);
    expect(readdirSync(parentDirectory)).toEqual([]);
    await turns(5);
    expect(readdirSync(parentDirectory)).toEqual([]);
  });

  it("starts no file after one fails, and throws only once every file already started has settled", async () => {
    const root = join(scratchDir(), "work");
    mkdirSync(root);
    fillTree(root, 200);
    const parentDirectory = scratchDir();
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory });
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    let release = (): void => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    let calls = 0;
    let waiting = 0;
    state.copyFile = async (real) => {
      calls += 1;
      if (calls === 3) throw new Error("injected copy failure");
      waiting += 1;
      await held;
      await real();
    };
    let settled = false;
    const making = createSocietyWorkDirectoryCopy(snapshot, options).finally(() => {
      settled = true;
    });
    making.catch(() => undefined);
    // Until the third file has failed and every other file in flight is held.
    const deadline = Date.now() + 10_000;
    while (
      !(calls >= 3 && waiting === state.copies.inFlight && waiting > 0) &&
      Date.now() < deadline
    )
      await turns(1);
    // A second, long enough for a copy that did not wait for the held files to be removed and to throw.
    await Promise.race([
      making.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((done) => setTimeout(done, 1_000)),
    ]);
    const startedAtFailure = state.copies.started;
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(waiting).toBe(state.copies.inFlight);
    expect(settled).toBe(false);
    // The partial copy is still there: it is removed only after the files still being written have settled.
    expect(readdirSync(parentDirectory)).toHaveLength(1);
    expect(state.copies.inFlight).toBe(startedAtFailure - 1);
    release();
    await expect(making).rejects.toThrow("injected copy failure");
    expect(state.copies.started).toBe(startedAtFailure);
    expect(state.copies.inFlight).toBe(0);
    expect(readdirSync(parentDirectory)).toEqual([]);
  });
});

describe("the merge after a wave, with copies made a few files at a time", () => {
  it("brings back each member's own changes and holds back a path two members changed differently", async () => {
    const root = join(scratchDir(), "work");
    mkdirSync(root);
    fillTree(root, 240);
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: scratchDir() });
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    const copies: SocietyWorkDirectoryCopy[] = [];
    for (let member = 0; member < 2; member++)
      copies.push(await createSocietyWorkDirectoryCopy(snapshot, options));
    const [first, second] = copies as [SocietyWorkDirectoryCopy, SocietyWorkDirectoryCopy];
    const shared = fileOf(2);
    const sharedBefore = readFileSync(join(root, ...shared.split("/")), "utf8");
    try {
      writeFileSync(join(first.path, ...fileOf(0).split("/")), "first member\n");
      writeFileSync(join(first.path, ...shared.split("/")), "first member's version\n");
      writeFileSync(join(second.path, ...fileOf(1).split("/")), "second member\n");
      writeFileSync(join(second.path, ...shared.split("/")), "second member's version\n");
      writeFileSync(join(second.path, "new.txt"), "added by the second member\n");
      const result = await mergeSocietyWorkDirectoryCopies({
        snapshot,
        copies: [
          { subtaskId: "p0", memberId: "m0", copy: first },
          { subtaskId: "p1", memberId: "m1", copy: second },
        ],
        waveIndex: 0,
        options,
      });
      expect(
        result.merges.map(({ subtaskId, memberId, merged, conflicted, failed }) => ({
          subtaskId,
          memberId,
          merged,
          conflicted,
          failed,
        })),
      ).toEqual([
        {
          subtaskId: "p0",
          memberId: "m0",
          merged: [{ path: fileOf(0), change: "changed" }],
          conflicted: [shared],
          failed: undefined,
        },
        {
          subtaskId: "p1",
          memberId: "m1",
          merged: [
            { path: "new.txt", change: "added" },
            { path: fileOf(1), change: "changed" },
          ],
          conflicted: [shared],
          failed: undefined,
        },
      ]);
      expect(
        result.conflicts.map((conflict) => ({
          path: conflict.path,
          members: conflict.members.map((member) => member.memberId),
        })),
      ).toEqual([{ path: shared, members: ["m0", "m1"] }]);
      expect(readFileSync(join(root, ...fileOf(0).split("/")), "utf8")).toBe("first member\n");
      expect(readFileSync(join(root, ...fileOf(1).split("/")), "utf8")).toBe("second member\n");
      expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("added by the second member\n");
      expect(readFileSync(join(root, ...shared.split("/")), "utf8")).toBe(sharedBefore);
    } finally {
      for (const copy of copies) await removeSocietyWorkDirectoryCopy(copy);
    }
  });

  it("in a git repository, gives a worktree copy the work directory's own `git status`", async () => {
    const root = join(scratchDir(), "work");
    mkdirSync(root);
    fillTree(root, 220);
    // The copy links `node_modules` and leaves `__pycache__` out, so the repository ignores both, as a real one would.
    writeFileSync(join(root, ".gitignore"), "node_modules\n__pycache__\n");
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "tree");
    writeFileSync(join(root, ...fileOf(5).split("/")), "changed after the commit\n");
    writeFileSync(join(root, "untracked.md"), "not committed\n");
    const status = (dir: string): string[] =>
      git(dir, "status", "--porcelain")
        .split("\n")
        .filter((line) => line.length > 0)
        .sort();
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: scratchDir() });
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
    try {
      expect(copy.worktree?.repository).toBe(root);
      expect(state.copies.mostInFlight).toBeGreaterThan(1);
      expect(status(copy.path)).toEqual(status(root));
      expect(status(root)).toEqual([` M ${fileOf(5)}`, "?? untracked.md"]);
    } finally {
      await removeSocietyWorkDirectoryCopy(copy);
    }
    expect(
      git(root, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ")),
    ).toHaveLength(1);
  });
});
