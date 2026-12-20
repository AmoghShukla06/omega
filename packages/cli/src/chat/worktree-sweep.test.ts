import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWorktreeSweepFsIo,
  DEFAULT_WORKTREE_SWEEP_MAX_AGE_HOURS,
  defaultWorktreeSweepRoot,
  resolveWorktreeSweepMaxAgeMs,
  runWorktreeSweep,
  selectOrphanedWorktrees,
  WORKTREE_SWEEP_MAX_AGE_ENV,
  type WorktreeSweepCandidate,
  type WorktreeSweepFsIo,
  type WorktreeSweepLaneRecord
} from "./worktree-sweep.js";
import { formatWorktreeSweepFailureNote, formatWorktreeSweepReceipt } from "./background-tasks.js";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-07-05T12:00:00Z");

function candidate(p: string, ageHours: number): WorktreeSweepCandidate {
  return { path: p, mtimeMs: NOW - ageHours * HOUR, hasChanges: false };
}

describe("resolveWorktreeSweepMaxAgeMs", () => {
  it("defaults to 24h", () => {
    expect(resolveWorktreeSweepMaxAgeMs({})).toBe(DEFAULT_WORKTREE_SWEEP_MAX_AGE_HOURS * HOUR);
  });

  it("honors the env override, including fractional hours", () => {
    expect(resolveWorktreeSweepMaxAgeMs({ [WORKTREE_SWEEP_MAX_AGE_ENV]: "6" })).toBe(6 * HOUR);
    expect(resolveWorktreeSweepMaxAgeMs({ [WORKTREE_SWEEP_MAX_AGE_ENV]: "0.5" })).toBe(HOUR / 2);
  });

  it("falls back to the default on invalid values", () => {
    for (const bad of ["0", "-3", "abc", "", "  "]) {
      expect(resolveWorktreeSweepMaxAgeMs({ [WORKTREE_SWEEP_MAX_AGE_ENV]: bad })).toBe(24 * HOUR);
    }
  });
});

describe("selectOrphanedWorktrees — the conservative decision", () => {
  const maxAgeMs = 24 * HOUR;

  it("keeps directories younger than the threshold even when unreferenced", () => {
    const young = candidate("/wt/root/b/s/young", 1);
    const orphans = selectOrphanedWorktrees({ candidates: [young], records: [], nowMs: NOW, maxAgeMs });
    expect(orphans).toEqual([]);
  });

  it("deletes old clean directories nothing references", () => {
    const old = { ...candidate("/wt/root/b/s/old", 48), hasChanges: false };
    const orphans = selectOrphanedWorktrees({ candidates: [old], records: [], nowMs: NOW, maxAgeMs });
    expect(orphans).toEqual([old]);
  });

  it("keeps old checkouts with uncommitted or unmerged changes", () => {
    const dirty = { ...candidate("/wt/root/b/s/dirty", 48), hasChanges: true };
    const clean = candidate("/wt/root/b/s/clean", 48);
    const orphans = selectOrphanedWorktrees({ candidates: [dirty, clean], records: [], nowMs: NOW, maxAgeMs });
    expect(orphans).toEqual([clean]);
  });

  it("never deletes a directory referenced by a running or stale record, regardless of age", () => {
    const held = candidate("/wt/root/b/s/held", 200);
    for (const status of ["running", "stale"] as const) {
      const records: WorktreeSweepLaneRecord[] = [{ status, worktreePath: "/wt/root/b/s/held" }];
      expect(selectOrphanedWorktrees({ candidates: [held], records, nowMs: NOW, maxAgeMs })).toEqual([]);
    }
  });

  it("treats settled records (done/failed/cancelled) as no longer holding their checkout", () => {
    const old = candidate("/wt/root/b/s/settled", 48);
    for (const status of ["done", "failed", "cancelled"] as const) {
      const records: WorktreeSweepLaneRecord[] = [{ status, worktreePath: "/wt/root/b/s/settled", recoveryPatchPath: "/repo/.omega/background-recovery/bg.patch" }];
      expect(selectOrphanedWorktrees({ candidates: [old], records, nowMs: NOW, maxAgeMs })).toEqual([old]);
    }
  });

  it("keeps a settled checkout until its recovery patch is saved", () => {
    const settled = candidate("/wt/root/b/s/settled-no-patch", 48);
    const records: WorktreeSweepLaneRecord[] = [{ status: "failed", worktreePath: settled.path }];
    expect(selectOrphanedWorktrees({ candidates: [settled], records, nowMs: NOW, maxAgeMs })).toEqual([]);
  });

  it("one running record protects the path even when settled records also reference it", () => {
    const contested = candidate("/wt/root/b/s/contested", 48);
    const records: WorktreeSweepLaneRecord[] = [
      { status: "done", worktreePath: "/wt/root/b/s/contested" },
      { status: "running", worktreePath: "/wt/root/b/s/contested" }
    ];
    expect(selectOrphanedWorktrees({ candidates: [contested], records, nowMs: NOW, maxAgeMs })).toEqual([]);
  });

  it("protection extends across containment: a held checkout protects its parent dir and vice versa", () => {
    const sessionDir = candidate("/wt/root/b/s", 48);
    const checkoutInside = candidate("/wt/root/b/s/task/deep", 48);
    const records: WorktreeSweepLaneRecord[] = [{ status: "running", worktreePath: "/wt/root/b/s/task" }];
    expect(selectOrphanedWorktrees({ candidates: [sessionDir], records, nowMs: NOW, maxAgeMs })).toEqual([]);
    expect(selectOrphanedWorktrees({ candidates: [checkoutInside], records, nowMs: NOW, maxAgeMs })).toEqual([]);
    // A sibling path that merely shares a prefix string is NOT protected.
    const sibling = candidate("/wt/root/b/s/task2", 48);
    expect(selectOrphanedWorktrees({ candidates: [sibling], records, nowMs: NOW, maxAgeMs })).toEqual([sibling]);
  });

  it("records without a worktree path never protect anything", () => {
    const old = candidate("/wt/root/b/s/old", 48);
    const records: WorktreeSweepLaneRecord[] = [{ status: "running" }];
    expect(selectOrphanedWorktrees({ candidates: [old], records, nowMs: NOW, maxAgeMs })).toEqual([old]);
  });
});

describe("runWorktreeSweep — applies the decision through injected fs", () => {
  it("removes orphans, sums reclaimed bytes, counts failures, finalizes once", () => {
    const removed: string[] = [];
    let finalized = 0;
    const fs: WorktreeSweepFsIo = {
      listCandidates: () => [
        candidate("/wt/a", 48), // orphan, 600MB
        candidate("/wt/held", 48), // protected by a running record
        candidate("/wt/young", 1), // too young
        candidate("/wt/busy", 48) // orphan whose removal fails
      ],
      directorySizeBytes: (p) => (p === "/wt/a" ? 600_000_000 : 100_000_000),
      removeDirectory: (p) => {
        if (p === "/wt/busy") {
          throw new Error("EBUSY");
        }
        removed.push(p);
      },
      finalize: () => {
        finalized += 1;
      }
    };
    const outcome = runWorktreeSweep({
      records: [{ status: "running", worktreePath: "/wt/held" }],
      maxAgeMs: 24 * HOUR,
      nowMs: NOW,
      fs
    });
    expect(removed).toEqual(["/wt/a"]);
    expect(outcome).toEqual({ removedCount: 1, removedBytes: 600_000_000, failedCount: 1 });
    expect(finalized).toBe(1);
  });

  it("does not finalize when nothing was removed", () => {
    let finalized = 0;
    const outcome = runWorktreeSweep({
      records: [],
      maxAgeMs: 24 * HOUR,
      nowMs: NOW,
      fs: {
        listCandidates: () => [candidate("/wt/young", 1)],
        directorySizeBytes: () => 0,
        removeDirectory: () => {},
        finalize: () => {
          finalized += 1;
        }
      }
    });
    expect(outcome).toEqual({ removedCount: 0, removedBytes: 0, failedCount: 0 });
    expect(finalized).toBe(0);
  });

  it("a size-computation failure does not block the reclaim", () => {
    const removed: string[] = [];
    const outcome = runWorktreeSweep({
      records: [],
      maxAgeMs: 24 * HOUR,
      nowMs: NOW,
      fs: {
        listCandidates: () => [candidate("/wt/a", 48)],
        directorySizeBytes: () => {
          throw new Error("EACCES");
        },
        removeDirectory: (p) => {
          removed.push(p);
        }
      }
    });
    expect(removed).toEqual(["/wt/a"]);
    expect(outcome).toEqual({ removedCount: 1, removedBytes: 0, failedCount: 0 });
  });
});

describe("createWorktreeSweepFsIo — real fs effects against a temp root", () => {
  let root: string;

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function seed(): { checkout1: string; checkout2: string; checkout3: string } {
    root = mkdtempSync(path.join(tmpdir(), "omega-wt-sweep-test-"));
    const checkout1 = path.join(root, "bucket1", "sessA", "task1");
    const checkout2 = path.join(root, "bucket1", "sessA", "task2");
    const checkout3 = path.join(root, "bucket2", "sessB", "task3");
    for (const dir of [checkout1, checkout2, checkout3]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "file.txt"), "x".repeat(1000));
    }
    // Stray files at bucket/session level must not become candidates.
    writeFileSync(path.join(root, "bucket1", "stray.txt"), "stray");
    writeFileSync(path.join(root, "bucket1", "sessA", "stray.txt"), "stray");
    return { checkout1, checkout2, checkout3 };
  }

  it("enumerates exactly the depth-3 checkout directories with their mtimes", () => {
    const { checkout1, checkout2, checkout3 } = seed();
    const old = new Date(Date.now() - 48 * HOUR);
    utimesSync(checkout1, old, old);
    const io = createWorktreeSweepFsIo({ rootDir: root });
    const candidates = io.listCandidates();
    expect(candidates.map((c) => c.path).sort()).toEqual([checkout1, checkout2, checkout3].sort());
    const aged = candidates.find((c) => c.path === checkout1);
    expect(aged !== undefined && Date.now() - aged.mtimeMs > 24 * HOUR).toBe(true);
  });

  it("computes recursive directory sizes", () => {
    const { checkout1 } = seed();
    mkdirSync(path.join(checkout1, "nested"), { recursive: true });
    writeFileSync(path.join(checkout1, "nested", "more.txt"), "y".repeat(500));
    const io = createWorktreeSweepFsIo({ rootDir: root });
    expect(io.directorySizeBytes(checkout1)).toBe(1500);
  });

  it("removes a checkout and prunes now-empty parents, but never the root", () => {
    const { checkout1, checkout2, checkout3 } = seed();
    const io = createWorktreeSweepFsIo({ rootDir: root });
    io.removeDirectory(checkout1);
    expect(existsSync(checkout1)).toBe(false);
    // sessA still holds task2 + a stray file — not pruned.
    expect(existsSync(path.dirname(checkout1))).toBe(true);
    io.removeDirectory(checkout3);
    // sessB and bucket2 became empty — pruned; the root itself survives.
    expect(existsSync(path.join(root, "bucket2"))).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(existsSync(checkout2)).toBe(true);
  });

  it("refuses to delete paths outside the root", () => {
    seed();
    const io = createWorktreeSweepFsIo({ rootDir: root });
    const outside = mkdtempSync(path.join(tmpdir(), "omega-wt-outside-"));
    try {
      expect(() => io.removeDirectory(outside)).toThrow(/outside worktree root/);
      expect(existsSync(outside)).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("returns no candidates when the root does not exist", () => {
    root = path.join(tmpdir(), `omega-wt-missing-${Date.now().toString(36)}`);
    const io = createWorktreeSweepFsIo({ rootDir: root });
    expect(io.listCandidates()).toEqual([]);
  });

  it("defaults to the shared omega-chat-worktrees root", () => {
    root = mkdtempSync(path.join(tmpdir(), "omega-wt-default-"));
    expect(defaultWorktreeSweepRoot()).toBe(path.join(tmpdir(), "omega-chat-worktrees"));
  });
});

describe("worktree sweep receipt lines", () => {
  it("is silent when nothing was removed or protected", () => {
    expect(formatWorktreeSweepReceipt({ removedCount: 0, removedBytes: 0 }, false)).toBe("");
    expect(formatWorktreeSweepReceipt({ removedCount: 0, removedBytes: 0 }, true)).toBe("");
  });

  it("reports old changed worktrees that were kept", () => {
    expect(formatWorktreeSweepReceipt({ removedCount: 0, removedBytes: 0, protectedCount: 2 }, false))
      .toBe("  no worktrees swept; kept 2 old worktrees with changes for review\n");
    const parsed = JSON.parse(formatWorktreeSweepReceipt({ removedCount: 0, removedBytes: 0, protectedCount: 1 }, true));
    expect(parsed.worktreeSweep).toMatchObject({ ok: true, removed: 0, protected: 1 });
  });

  it("prints one honest line when orphans were reclaimed", () => {
    expect(formatWorktreeSweepReceipt({ removedCount: 1, removedBytes: 1_234_000_000 }, false))
      .toBe("  swept 1 orphaned worktree (1.2 GB)\n");
    expect(formatWorktreeSweepReceipt({ removedCount: 307, removedBytes: 83_000_000_000 }, false))
      .toBe("  swept 307 orphaned worktrees (83.0 GB)\n");
  });

  it("emits a parseable JSON receipt in json mode", () => {
    const parsed = JSON.parse(formatWorktreeSweepReceipt({ removedCount: 2, removedBytes: 400_000_000 }, true));
    expect(parsed.worktreeSweep).toMatchObject({
      protocol: "omega-chat-background-lane/v0",
      ok: true,
      removed: 2,
      reclaimedBytes: 400_000_000,
      reclaimedGb: 0.4
    });
  });

  it("failure note is a low-key line (dim style applied when provided) and a JSON object in json mode", () => {
    expect(formatWorktreeSweepFailureNote("boom", false)).toBe("  worktree sweep skipped: boom\n");
    expect(formatWorktreeSweepFailureNote("boom", false, (text) => `<dim>${text}</dim>`))
      .toBe("  <dim>worktree sweep skipped: boom</dim>\n");
    const parsed = JSON.parse(formatWorktreeSweepFailureNote("boom", true));
    expect(parsed.worktreeSweep).toMatchObject({ ok: false, reason: "boom" });
  });
});
