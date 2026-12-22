/**
 * How a merge replaces one path in the work directory: the new version is written under a temporary name in the same
 * folder, checked, and renamed into place. Whatever fails before the rename, the work directory keeps what it had, the
 * failure gives the true reason, and no temporary name is left. Real temporary directories; a wrapped `copyFile` and
 * `symlink` stand for a full disk and for a copy or a work directory that changes meanwhile.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  copyFile: undefined as ((from: string, to: string) => void) | undefined,
  symlink: undefined as (() => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      hooks.copyFile?.(String(args[0]), String(args[1]));
      return actual.copyFile(...args);
    },
    symlink: async (...args: Parameters<typeof actual.symlink>) => {
      hooks.symlink?.();
      return actual.symlink(...args);
    },
  };
});
const {
  createSocietyWorkDirectoryCopy,
  removeSocietyWorkDirectoryCopy,
  mergeSocietyWorkDirectoryCopies,
  resolveSocietyMemberWorkDirectoryOptions,
  snapshotSocietyWorkDirectory,
} = await import("./society-work-directory.js");

const diskFull = (): never => {
  throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
    code: "ENOSPC",
    errno: -28,
  });
};
let base: string;
let work: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "omega-apply-"));
  work = join(base, "work");
  mkdirSync(work);
  writeFileSync(join(work, "a.txt"), "the original\n");
});
afterEach(() => {
  hooks.copyFile = undefined;
  hooks.symlink = undefined;
  rmSync(base, { recursive: true, force: true });
});
/** Copies the work directory, lets `change` edit the copy, and merges it; `during` is set for the merge only. */
async function merge(
  change: (copy: string) => void,
  during: Partial<typeof hooks> = {},
  afterShown?: (copy: string) => void,
) {
  const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
  const snapshot = await snapshotSocietyWorkDirectory(work, options);
  const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
  change(copy.path);
  const expected = afterShown && (await snapshotSocietyWorkDirectory(copy.path, options));
  afterShown?.(copy.path);
  Object.assign(hooks, during);
  const outcome = await mergeSocietyWorkDirectoryCopies({
    snapshot,
    copies: [{ subtaskId: "part", memberId: "member", copy, ...(expected && { expected }) }],
    waveIndex: 0,
    options,
  });
  return { ...outcome.merges[0]!, conflicts: outcome.conflicts };
}
const read = (name: string): string => readFileSync(join(work, name), "utf8");

describe("a path is replaced only once its new version is whole", () => {
  it("a full disk keeps the original file and says so", async () => {
    const outcome = await merge((copy) => writeFileSync(join(copy, "a.txt"), "the new version\n"), {
      copyFile: (_from, to) => {
        writeFileSync(to, "the n");
        diskFull();
      },
    });
    expect(read("a.txt")).toBe("the original\n");
    expect(outcome.merged).toEqual([]);
    expect(outcome.conflicts).toEqual([]);
    expect(outcome.failed).toEqual([
      {
        path: "a.txt",
        reason: "the new version could not be written to its folder: no space left on device",
      },
    ]);
    expect(readdirSync(work)).toEqual(["a.txt"]);
  });
  it("a file that could not become a link is kept", async () => {
    const outcome = await merge(
      (copy) => {
        unlinkSync(join(copy, "a.txt"));
        symlinkSync("elsewhere", join(copy, "a.txt"));
      },
      { symlink: diskFull },
    );
    expect(read("a.txt")).toBe("the original\n");
    expect(outcome.failed).toHaveLength(1);
  });
  it.each([
    ["other bytes", (from: string) => writeFileSync(from, "written later\n")],
    [
      "a link to another file",
      (from: string) => {
        writeFileSync(join(base, "outside.txt"), "from outside\n");
        unlinkSync(from);
        symlinkSync(join(base, "outside.txt"), from);
      },
    ],
  ])("a copy that holds %s by the time it is brought in is not", async (_what, swap) => {
    const outcome = await merge((copy) => writeFileSync(join(copy, "a.txt"), "the new version\n"), {
      copyFile: swap,
    });
    expect(read("a.txt")).toBe("the original\n");
    expect(outcome.failed).toEqual([
      {
        path: "a.txt",
        reason: "the copy changed while its changes were brought in, so this version was not",
      },
    ]);
    expect(readdirSync(work)).toEqual(["a.txt"]);
  });
  it("a file edited in the work directory while its new version is written keeps the edit", async () => {
    const outcome = await merge((copy) => writeFileSync(join(copy, "a.txt"), "the new version\n"), {
      copyFile: () => writeFileSync(join(work, "a.txt"), "my edit\n"),
    });
    expect(read("a.txt")).toBe("my edit\n");
    expect(outcome.failed).toEqual([
      {
        path: "a.txt",
        reason: "it changed in the work directory while the new version was written",
      },
    ]);
  });
});

describe("a copy whose changes were shown for approval", () => {
  it.each([
    [
      "other bytes in a listed file",
      (copy: string) => writeFileSync(join(copy, "a.txt"), "not shown\n"),
    ],
    [
      "a file that was not listed",
      (copy: string) => writeFileSync(join(copy, "late.txt"), "not shown\n"),
    ],
    ["one file less", (copy: string) => unlinkSync(join(copy, "b.txt"))],
    [
      "another link target",
      (copy: string) => {
        unlinkSync(join(copy, "link"));
        symlinkSync("b.txt", join(copy, "link"));
      },
    ],
  ])("is not merged once it holds %s", async (_what, later) => {
    const change = (copy: string): void => {
      writeFileSync(join(copy, "a.txt"), "shown\n");
      writeFileSync(join(copy, "b.txt"), "shown too\n");
      symlinkSync("a.txt", join(copy, "link"));
    };
    const outcome = await merge(change, {}, later);
    expect(outcome.notMerged).toBe(
      "its copy changed after its changes were shown, so nothing from it was merged",
    );
    expect(outcome.merged).toEqual([]);
    expect(read("a.txt")).toBe("the original\n");
    expect(readdirSync(work)).toEqual(["a.txt"]);
    const unchanged = await merge(change, {}, () => undefined);
    expect(unchanged.merged.map((merged) => merged.path)).toEqual(["a.txt", "b.txt", "link"]);
  });
});

describe("what a replaced path keeps", () => {
  it("file modes and the executable bit are the member's; links stay links; a kind can change", async () => {
    mkdirSync(join(work, "folder"));
    writeFileSync(join(work, "to-folder"), "x");
    symlinkSync("a.txt", join(work, "to-file"));
    const outcome = await merge((copy) => {
      writeFileSync(join(copy, "a.txt"), "run me\n");
      chmodSync(join(copy, "a.txt"), 0o750);
      writeFileSync(join(copy, "private.txt"), "p");
      chmodSync(join(copy, "private.txt"), 0o600);
      unlinkSync(join(copy, "to-file"));
      writeFileSync(join(copy, "to-file"), "a file now\n");
      unlinkSync(join(copy, "to-folder"));
      mkdirSync(join(copy, "to-folder"));
      writeFileSync(join(copy, "to-folder", "inner.txt"), "inner\n");
      rmSync(join(copy, "folder"), { recursive: true });
      symlinkSync("a.txt", join(copy, "folder"));
    });
    expect(outcome.failed).toBeUndefined();
    expect(read("a.txt")).toBe("run me\n");
    expect(lstatSync(join(work, "a.txt")).mode & 0o777).toBe(0o750);
    expect(lstatSync(join(work, "private.txt")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(work, "to-file")).isFile()).toBe(true);
    expect(read("to-folder/inner.txt")).toBe("inner\n");
    expect(readlinkSync(join(work, "folder"))).toBe("a.txt");
    expect(readdirSync(work).sort()).toEqual([
      "a.txt",
      "folder",
      "private.txt",
      "to-file",
      "to-folder",
    ]);
  });
  it.skipIf(process.getuid?.() === 0)(
    "a read-only file is not replaced, and the reason says it cannot be written",
    async () => {
      chmodSync(join(work, "a.txt"), 0o444);
      const outcome = await merge((copy) => {
        unlinkSync(join(copy, "a.txt"));
        writeFileSync(join(copy, "a.txt"), "the new version\n");
      });
      expect(read("a.txt")).toBe("the original\n");
      expect(outcome.failed).toEqual([
        {
          path: "a.txt",
          reason: "the file in the work directory cannot be written: permission denied",
        },
      ]);
    },
  );
});

describe.skipIf(process.getuid?.() === 0)("a dry run", () => {
  it("names what the merge would not bring in, and changes nothing", async () => {
    mkdirSync(join(work, "locked"));
    writeFileSync(join(work, "read-only.txt"), "original\n", { mode: 0o444 });
    writeFileSync(join(work, "mine.txt"), "start\n");
    symlinkSync("a.txt", join(work, "becomes-folder"));
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
    const snapshot = await snapshotSocietyWorkDirectory(work, options);
    const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
    for (const name of ["a.txt", "mine.txt", "locked/new.txt", "read-only.txt"]) {
      rmSync(join(copy.path, name), { force: true });
      writeFileSync(join(copy.path, name), "the new version\n");
    }
    writeFileSync(join(copy.path, "path.txt"), copy.path);
    unlinkSync(join(copy.path, "becomes-folder"));
    mkdirSync(join(copy.path, "becomes-folder"));
    writeFileSync(join(copy.path, "becomes-folder", "inner.txt"), "inner\n");
    chmodSync(join(copy.path, "read-only.txt"), 0o444);
    chmodSync(join(work, "locked"), 0o555);
    writeFileSync(join(work, "mine.txt"), "my edit\n");
    const before = readdirSync(base).sort();
    const merge = async (dryRun?: boolean) => {
      const outcome = await mergeSocietyWorkDirectoryCopies({
        snapshot,
        copies: [{ subtaskId: "part", memberId: "member", copy }],
        waveIndex: 0,
        options,
        ...(dryRun === undefined ? {} : { dryRun }),
      });
      const { merged, failed } = outcome.merges[0]!;
      return { merged, failed, conflicts: outcome.conflicts.map((conflict) => conflict.path) };
    };
    const said = await merge(true);
    expect(read("a.txt")).toBe("the original\n");
    expect(lstatSync(join(work, "becomes-folder")).isSymbolicLink()).toBe(true);
    expect(readdirSync(base).sort()).toEqual(before);
    expect(said.failed).toEqual([
      {
        path: "locked/new.txt",
        reason: "its folder in the work directory cannot be written: permission denied",
      },
      {
        path: "path.txt",
        reason: expect.stringContaining("it holds the path of the member's copy"),
      },
      {
        path: "read-only.txt",
        reason: "the file in the work directory cannot be written: permission denied",
      },
    ]);
    expect(said.conflicts).toEqual(["mine.txt"]);
    // An option the caller did not give, but that every object inherits, does not make it a dry run.
    Object.defineProperty(Object.prototype, "dryRun", { value: true, configurable: true });
    const did = await merge().finally(() => {
      Reflect.deleteProperty(Object.prototype, "dryRun");
    });
    expect(did).toEqual(said);
    expect(read("a.txt")).toBe("the new version\n");
    chmodSync(join(work, "locked"), 0o755);
  });
});

describe("removing a copy", () => {
  it.skipIf(process.getuid?.() === 0)(
    "removes its read-only folders and never touches what a link in it names",
    async () => {
      const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
      const copy = await createSocietyWorkDirectoryCopy(
        await snapshotSocietyWorkDirectory(work, options),
        options,
      );
      const outside = join(base, "outside");
      mkdirSync(outside, { mode: 0o555 });
      mkdirSync(join(copy.path, "cache", "deep"), { recursive: true });
      writeFileSync(join(copy.path, "cache", "deep", "x"), "x");
      symlinkSync(outside, join(copy.path, "cache", "deep", "outside"));
      chmodSync(join(copy.path, "cache", "deep"), 0o500);
      chmodSync(join(copy.path, "cache"), 0o555);
      await removeSocietyWorkDirectoryCopy(copy);
      expect(existsSync(copy.path)).toBe(false);
      expect(lstatSync(outside).mode & 0o777).toBe(0o555);
    },
  );
});
