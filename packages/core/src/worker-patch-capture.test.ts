import { describe, expect, it } from "vitest";
import {
  OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL,
  OMEGA_WORKER_PATCH_COMPARISON_PROTOCOL,
  OMEGA_WORKER_PATCH_POLICY_EVAL_PROTOCOL,
  compareOmegaWorkerPatchCaptures,
  createOmegaWorkerPatchCapture,
  createOmegaWorkerPatchCaptureFromGit,
  evaluateOmegaWorkerPatchPolicy,
  isOmegaWorkerPatchCapture,
  isOmegaWorkerPatchComparison,
  isOmegaWorkerPatchPolicyEval,
  omegaWorkerPatchCaptureToJson,
  parseGitNumstat,
  parseGitStatusPorcelain,
  parseOmegaWorkerPatchCapture,
  parseOmegaWorkerPatchComparison,
  parseOmegaWorkerPatchPolicyEval,
  summarizeOmegaWorkerPatchComparison,
  summarizeOmegaWorkerPatchCapture,
  summarizeOmegaWorkerPatchPolicyEval
} from "./worker-patch-capture.js";

describe("omega-worker-patch-capture/v0", () => {
  it("captures supplied file changes with computed stats, fingerprint, and summary", () => {
    const capture = createOmegaWorkerPatchCapture({
      method: "git-working-tree",
      sessionId: "delegated-work-abc",
      baseRef: "deadbeef",
      headRef: "cafef00d",
      workspaceRef: "omega://worktree/lane-impl",
      files: [
        { path: "src/a.ts", changeKind: "modified", insertions: 10, deletions: 3 },
        { path: "src/b.ts", changeKind: "added", insertions: 40, deletions: 0 },
        { path: "src/c.ts", changeKind: "deleted", insertions: 0, deletions: 12 },
        { path: "assets/logo.png", changeKind: "modified", binary: true }
      ],
      diff: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n"
    });

    expect(isOmegaWorkerPatchCapture(capture)).toBe(true);
    expect(capture.protocol).toBe("omega-worker-patch-capture/v0");
    expect(capture.protocol).toBe(OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL);
    expect(capture.captureId).toMatch(/^worker-patch-/);
    expect(capture.status).toBe("captured");
    expect(capture.stats).toMatchObject({
      filesChanged: 4,
      insertions: 50,
      deletions: 15,
      added: 1,
      modified: 2,
      deleted: 1,
      binaryFiles: 1
    });
    expect(capture.diffTruncated).toBe(false);
    expect(capture.summary).toContain("4 files changed");
    expect(capture.summary).toContain("+50");
    expect(capture.summary).toContain("-15");
  });

  it("treats an empty change set as an empty capture", () => {
    const capture = createOmegaWorkerPatchCapture({ method: "git-working-tree", files: [] });
    expect(capture.status).toBe("empty");
    expect(capture.stats.filesChanged).toBe(0);
    expect(capture.summary).toContain("No changes captured");
  });

  it("is deterministic by content and changes fingerprint when content changes", () => {
    const base = {
      method: "supplied" as const,
      createdAt: "2026-06-02T00:00:00.000Z",
      files: [{ path: "x.ts", changeKind: "modified" as const, insertions: 1, deletions: 1 }]
    };
    const a = createOmegaWorkerPatchCapture(base);
    const b = createOmegaWorkerPatchCapture(base);
    const c = createOmegaWorkerPatchCapture({
      ...base,
      files: [{ path: "x.ts", changeKind: "modified", insertions: 2, deletions: 1 }]
    });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.captureId).toBe(b.captureId);
    expect(a.fingerprint).not.toBe(c.fingerprint);
  });

  it("round-trips through toJson / type guard / parse", () => {
    const capture = createOmegaWorkerPatchCapture({
      files: [{ path: "x.ts", insertions: 1, deletions: 0, changeKind: "added" }]
    });
    const json = omegaWorkerPatchCaptureToJson(capture);
    expect(isOmegaWorkerPatchCapture(json)).toBe(true);
    expect(parseOmegaWorkerPatchCapture(json)).toEqual(capture);
    expect(summarizeOmegaWorkerPatchCapture(capture)).toMatchObject({
      protocol: OMEGA_WORKER_PATCH_CAPTURE_PROTOCOL,
      filesChanged: 1,
      insertions: 1,
      hasDiff: false
    });
  });

  it("rejects non-capture values from parse", () => {
    expect(() => parseOmegaWorkerPatchCapture({ protocol: "nope" })).toThrow(/omega-worker-patch-capture/);
    expect(isOmegaWorkerPatchCapture({ protocol: "omega-worktree-lease/v0" })).toBe(false);
  });

  // OMEGA-QA-056: matching statistics are NOT equality. Without stored diff
  // bodies the comparison may not claim "identical"; it says compatible and
  // names the unverified file.
  it("compares captures with matching statistics but no stored diff as compatible, not identical", () => {
    const base = createOmegaWorkerPatchCapture({
      createdAt: "2026-06-03T10:00:00.000Z",
      files: [{ path: "src/a.ts", changeKind: "modified", insertions: 2, deletions: 1 }],
      evidenceRefs: ["proof:base"]
    });
    const candidate = createOmegaWorkerPatchCapture({
      createdAt: "2026-06-03T10:00:00.000Z",
      files: [{ path: "src/a.ts", changeKind: "modified", insertions: 2, deletions: 1 }],
      evidenceRefs: ["proof:candidate"]
    });

    const comparison = compareOmegaWorkerPatchCaptures(base, candidate, {
      createdAt: "2026-06-03T10:01:00.000Z"
    });

    expect(isOmegaWorkerPatchComparison(comparison)).toBe(true);
    expect(parseOmegaWorkerPatchComparison(comparison)).toEqual(comparison);
    expect(comparison.protocol).toBe(OMEGA_WORKER_PATCH_COMPARISON_PROTOCOL);
    expect(comparison.status).toBe("compatible");
    expect(comparison.metrics).toMatchObject({
      commonFiles: 1,
      identicalFiles: 1,
      divergentFiles: 0,
      contentUnverifiedFiles: 1,
      contentVerifiedFiles: 0,
      overlapRate: 1
    });
    expect(comparison.files[0]).toMatchObject({ path: "src/a.ts", content: "unverified" });
    expect(comparison.summary).toContain("content unverified");
    expect(comparison.evidenceRefs).toEqual(expect.arrayContaining(["proof:base", "proof:candidate"]));
    expect(summarizeOmegaWorkerPatchComparison(comparison)).toMatchObject({
      status: "compatible",
      divergentFiles: 0,
      contentUnverifiedFiles: 1
    });
  });

  it("compares captures carrying the same diff body as identical", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " keep",
      "-old",
      "+new one",
      "+new two"
    ].join("\n");
    const build = (evidence: string, body: string) => createOmegaWorkerPatchCapture({
      createdAt: "2026-06-03T10:00:00.000Z",
      files: [{ path: "src/a.ts", changeKind: "modified", insertions: 2, deletions: 1 }],
      diff: body,
      evidenceRefs: [evidence]
    });

    const identical = compareOmegaWorkerPatchCaptures(build("proof:base", diff), build("proof:candidate", diff));
    expect(identical.status).toBe("identical");
    expect(identical.metrics).toMatchObject({ contentVerifiedFiles: 1, contentUnverifiedFiles: 0, contentDivergentFiles: 0 });
    expect(identical.files[0]).toMatchObject({ content: "same" });

    // Same path, same +2/-1 counts, DIFFERENT added text: diverged.
    const divergentBody = diff.replace("+new two", "+something else entirely");
    const diverged = compareOmegaWorkerPatchCaptures(build("proof:base", diff), build("proof:candidate", divergentBody));
    expect(diverged.status).toBe("diverged");
    expect(diverged.metrics).toMatchObject({
      identicalFiles: 0,
      divergentFiles: 1,
      contentDivergentFiles: 1,
      insertionDelta: 0,
      deletionDelta: 0
    });
    expect(diverged.files[0]).toMatchObject({ status: "changed", content: "different" });
    expect(diverged.files[0]!.baseContentDigest).not.toBe(diverged.files[0]!.candidateContentDigest);
    expect(diverged.summary).toContain("differ in patch content");
  });

  it("marks disjoint patch captures compatible with explicit base/candidate-only counts", () => {
    const base = createOmegaWorkerPatchCapture({
      files: [{ path: "src/a.ts", changeKind: "modified", insertions: 4, deletions: 0 }]
    });
    const candidate = createOmegaWorkerPatchCapture({
      files: [{ path: "src/b.ts", changeKind: "added", insertions: 9, deletions: 0 }]
    });

    const comparison = compareOmegaWorkerPatchCaptures(base, candidate);

    expect(comparison.status).toBe("compatible");
    expect(comparison.metrics).toMatchObject({
      commonFiles: 0,
      baseOnlyFiles: 1,
      candidateOnlyFiles: 1,
      divergentFiles: 0,
      insertionDelta: 5
    });
    expect(comparison.files.map((file) => file.status)).toEqual(["base_only", "candidate_only"]);
  });

  it("marks overlapping file changes divergent for rollback review", () => {
    const base = createOmegaWorkerPatchCapture({
      files: [
        { path: "src/a.ts", changeKind: "modified", insertions: 4, deletions: 1 },
        { path: "src/shared.ts", changeKind: "modified", insertions: 2, deletions: 0 }
      ]
    });
    const candidate = createOmegaWorkerPatchCapture({
      files: [
        { path: "src/shared.ts", changeKind: "modified", insertions: 5, deletions: 3 },
        { path: "src/z.ts", changeKind: "added", insertions: 1, deletions: 0 }
      ]
    });

    const comparison = compareOmegaWorkerPatchCaptures(base, candidate);

    expect(comparison.status).toBe("diverged");
    expect(comparison.metrics).toMatchObject({
      commonFiles: 1,
      baseOnlyFiles: 1,
      candidateOnlyFiles: 1,
      divergentFiles: 1,
      overlapRate: 0.333
    });
    expect(comparison.files.find((file) => file.path === "src/shared.ts")).toMatchObject({
      status: "changed",
      baseInsertions: 2,
      candidateInsertions: 5
    });
  });

  it("passes small worker patches through the default patch policy", () => {
    const capture = createOmegaWorkerPatchCapture({
      captureId: "safe-worker-patch",
      createdAt: "2026-06-03T10:02:00.000Z",
      files: [{ path: "src/a.ts", changeKind: "modified", insertions: 8, deletions: 2 }]
    });

    const evalResult = evaluateOmegaWorkerPatchPolicy(capture, {
      evalId: "safe-worker-patch-policy",
      evaluatedAt: "2026-06-03T10:03:00.000Z"
    });

    expect(isOmegaWorkerPatchPolicyEval(evalResult)).toBe(true);
    expect(parseOmegaWorkerPatchPolicyEval(evalResult)).toEqual(evalResult);
    expect(evalResult.protocol).toBe(OMEGA_WORKER_PATCH_POLICY_EVAL_PROTOCOL);
    expect(evalResult.status).toBe("passed");
    expect(evalResult.riskLevel).toBe("low");
    expect(evalResult.findings).toHaveLength(0);
    expect(evalResult.evidenceRefs).toContain("omega://worker-patch-captures/safe-worker-patch");
    expect(summarizeOmegaWorkerPatchPolicyEval(evalResult)).toMatchObject({
      status: "passed",
      riskLevel: "low",
      filesChanged: 1
    });
  });

  it("blocks oversized, incomplete, and protected-path worker patches", () => {
    const capture = createOmegaWorkerPatchCapture({
      captureId: "risky-worker-patch",
      files: [
        { path: "src/a.ts", changeKind: "modified", insertions: 30, deletions: 1 },
        { path: ".env.production", changeKind: "modified", insertions: 1, deletions: 1 },
        { path: "src/generated.ts", changeKind: "modified", insertions: 0, deletions: 0, diffOmitted: true }
      ],
      diff: "+".repeat(100),
      maxDiffBytes: 12
    });

    const evalResult = evaluateOmegaWorkerPatchPolicy(capture, {
      policy: {
        maxFilesChanged: 2,
        maxInsertions: 10,
        maxDeletions: 10,
        protectedPathPatterns: [".env*"],
        warningPathPatterns: ["package.json"]
      }
    });

    expect(evalResult.status).toBe("blocked");
    expect(evalResult.riskLevel).toBe("critical");
    expect(evalResult.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "files_changed_threshold",
      "insertions_threshold",
      "diff_truncated",
      "diff_omitted",
      "protected_path_changed",
      "risk_level_threshold"
    ]));
    expect(evalResult.findings.find((finding) => finding.kind === "protected_path_changed")).toMatchObject({
      severity: "blocking",
      paths: [".env.production"]
    });
  });

  it("a ** in a protected path pattern covers a file name that holds a line break", () => {
    const files = ["\n", "\r", "\u2028", "\u2029"].map((lineBreak) => ({ path: `secrets/a${lineBreak}b.txt`, changeKind: "added" as const, insertions: 1, deletions: 0 }));
    const evalResult = evaluateOmegaWorkerPatchPolicy(createOmegaWorkerPatchCapture({ files }), { policy: { protectedPathPatterns: ["secrets/**"] } });
    expect(evalResult.status).toBe("blocked");
    expect(evalResult.metrics.protectedPathHits).toBe(files.length);
  });

  it("warns on review-sensitive paths without blocking by default", () => {
    const capture = createOmegaWorkerPatchCapture({
      captureId: "warning-worker-patch",
      files: [{ path: "package.json", changeKind: "modified", insertions: 1, deletions: 1 }]
    });

    const evalResult = evaluateOmegaWorkerPatchPolicy(capture);

    expect(evalResult.status).toBe("warning");
    expect(evalResult.riskLevel).toBe("medium");
    expect(evalResult.findings).toEqual([
      expect.objectContaining({ kind: "warning_path_changed", severity: "warning", paths: ["package.json"] })
    ]);
  });

  it("truncates oversized diffs and records the truncation", () => {
    const bigDiff = "+".repeat(5_000);
    const capture = createOmegaWorkerPatchCapture({
      files: [{ path: "big.ts", insertions: 5000, deletions: 0, changeKind: "modified" }],
      diff: bigDiff,
      maxDiffBytes: 1_000
    });
    expect(capture.diffTruncated).toBe(true);
    expect(capture.diffByteLength).toBeLessThanOrEqual(1_000);
    expect(capture.diff).toContain("diff truncated");
    expect(capture.summary).toContain("Diff truncated");
  });

  it("caps the number of retained file records and reports omitted count", () => {
    const files = Array.from({ length: 12 }, (_unused, index) => ({
      path: `src/file-${index}.ts`,
      changeKind: "modified" as const,
      insertions: 1,
      deletions: 0
    }));
    const capture = createOmegaWorkerPatchCapture({ files, maxFiles: 5 });
    expect(capture.files).toHaveLength(5);
    expect(capture.omittedFiles).toBe(7);
    // Stats still reflect the full change set, not just retained records.
    expect(capture.stats.filesChanged).toBe(12);
    expect(capture.summary).toContain("omitted by cap");
  });

  describe("parseGitNumstat", () => {
    it("parses tracked, binary, and rename entries", () => {
      const numstat = [
        "10\t3\tsrc/a.ts",
        "-\t-\tassets/logo.png",
        "2\t0\told/path.ts => new/path.ts",
        "5\t1\tsrc/{old => new}/file.ts",
        ""
      ].join("\n");
      const entries = parseGitNumstat(numstat);
      expect(entries).toHaveLength(4);
      expect(entries[0]).toMatchObject({ path: "src/a.ts", insertions: 10, deletions: 3, binary: false });
      expect(entries[1]).toMatchObject({ path: "assets/logo.png", binary: true, insertions: 0, deletions: 0 });
      expect(entries[2]).toMatchObject({ path: "new/path.ts", previousPath: "old/path.ts" });
      expect(entries[3]).toMatchObject({ path: "src/new/file.ts", previousPath: "src/old/file.ts" });
    });
  });

  describe("parseGitStatusPorcelain", () => {
    it("classifies untracked, modified, added, deleted, and renamed entries", () => {
      const status = [
        "?? src/new-file.ts",
        " M src/modified.ts",
        "A  src/staged-add.ts",
        " D src/removed.ts",
        "R  src/old-name.ts -> src/new-name.ts"
      ].join("\n");
      const entries = parseGitStatusPorcelain(status);
      const byPath = new Map(entries.map((entry) => [entry.path, entry]));
      expect(byPath.get("src/new-file.ts")?.changeKind).toBe("added");
      expect(byPath.get("src/modified.ts")?.changeKind).toBe("modified");
      expect(byPath.get("src/staged-add.ts")?.changeKind).toBe("added");
      expect(byPath.get("src/removed.ts")?.changeKind).toBe("deleted");
      expect(byPath.get("src/new-name.ts")).toMatchObject({
        changeKind: "renamed",
        previousPath: "src/old-name.ts"
      });
    });
  });

  describe("createOmegaWorkerPatchCaptureFromGit", () => {
    it("merges git status change kinds with numstat line counts by path", () => {
      const capture = createOmegaWorkerPatchCaptureFromGit({
        baseRef: "HEAD",
        workspaceRef: "omega://worktree/impl",
        statusPorcelain: [
          "?? src/added.ts",
          " M src/changed.ts",
          " D src/gone.ts"
        ].join("\n"),
        numstat: [
          "40\t0\tsrc/added.ts",
          "7\t2\tsrc/changed.ts",
          "0\t9\tsrc/gone.ts"
        ].join("\n"),
        diffText: "diff --git a/src/changed.ts b/src/changed.ts\n"
      });

      expect(capture.method).toBe("git-working-tree");
      expect(capture.status).toBe("captured");
      const byPath = new Map(capture.files.map((file) => [file.path, file]));
      expect(byPath.get("src/added.ts")).toMatchObject({ changeKind: "added", insertions: 40, deletions: 0 });
      expect(byPath.get("src/changed.ts")).toMatchObject({ changeKind: "modified", insertions: 7, deletions: 2 });
      expect(byPath.get("src/gone.ts")).toMatchObject({ changeKind: "deleted", insertions: 0, deletions: 9 });
      expect(capture.stats).toMatchObject({ filesChanged: 3, insertions: 47, deletions: 11, added: 1, deleted: 1, modified: 1 });
    });

    it("captures changes from numstat alone when status is unavailable", () => {
      const capture = createOmegaWorkerPatchCaptureFromGit({
        numstat: "3\t1\tsrc/only.ts"
      });
      expect(capture.files).toHaveLength(1);
      expect(capture.files[0]).toMatchObject({ path: "src/only.ts", changeKind: "modified", insertions: 3, deletions: 1 });
    });

    it("decodes octal-escaped unicode paths so a file is not double-counted (status quoted, numstat raw)", () => {
      // git status with core.quotepath on emits octal-escaped UTF-8; numstat (quotepath=false) emits raw.
      const capture = createOmegaWorkerPatchCaptureFromGit({
        statusPorcelain: " M \"caf\\303\\251.ts\"\n?? \"\\346\\227\\245\\346\\234\\254.ts\"",
        numstat: "2\t1\tcafé.ts\n5\t0\t日本.ts"
      });
      const byPath = new Map(capture.files.map((file) => [file.path, file]));
      expect(byPath.has("café.ts")).toBe(true);
      expect(byPath.has("日本.ts")).toBe(true);
      // No mangled octal duplicates, no over-count.
      expect(capture.files).toHaveLength(2);
      expect(capture.stats.filesChanged).toBe(2);
      expect(byPath.get("café.ts")).toMatchObject({ changeKind: "modified", insertions: 2, deletions: 1 });
      expect(byPath.get("日本.ts")).toMatchObject({ changeKind: "added", insertions: 5 });
    });

    it("drops the bogus /dev/null previousPath for untracked --no-index captures", () => {
      const numstatEntry = parseGitNumstat("40\t0\t/dev/null => added.ts")[0];
      expect(numstatEntry).toMatchObject({ path: "added.ts", insertions: 40 });
      expect(numstatEntry?.previousPath).toBeUndefined();
    });
  });

  describe("redaction and truncation hardening", () => {
    it("redacts common secrets from the stored diff by default and flags diffRedacted", () => {
      const capture = createOmegaWorkerPatchCapture({
        files: [{ path: ".env", changeKind: "added", insertions: 2, deletions: 0 }],
        diff: "diff --git a/.env b/.env\n+API_KEY=sk-abcdef012345678901234567890\n+SAFE=hello\n" // gitleaks:allow -- realistic fixture syntax is required to verify secret detection
      });
      expect(capture.diffRedacted).toBe(true);
      expect(capture.diff).not.toContain("sk-abcdef012345678901234567890");
      expect(capture.diff).toContain("[redacted]");
      expect(capture.diff).toContain("SAFE=hello");
    });

    it("does not flag clean code diffs as redacted", () => {
      const capture = createOmegaWorkerPatchCapture({
        files: [{ path: "a.ts", changeKind: "modified", insertions: 1, deletions: 0 }],
        diff: "diff --git a/a.ts b/a.ts\n+export const token: string = name;\n"
      });
      expect(capture.diffRedacted).toBe(false);
      expect(capture.diff).toContain("token: string");
    });

    it("honors --no redaction when redactSecrets is false", () => {
      const capture = createOmegaWorkerPatchCapture({
        files: [{ path: ".env", changeKind: "added", insertions: 1, deletions: 0 }],
        diff: "+API_KEY=sk-abcdef012345678901234567890\n", // gitleaks:allow -- realistic fixture syntax is required to verify secret detection
        redactSecrets: false
      });
      expect(capture.diffRedacted).toBe(false);
      expect(capture.diff).toContain("sk-abcdef012345678901234567890");
    });

    it("truncates multibyte diffs within the byte cap without emitting a replacement char", () => {
      const bigDiff = "🚀".repeat(2000); // 4 bytes each
      const capture = createOmegaWorkerPatchCapture({
        files: [{ path: "emoji.ts", changeKind: "modified", insertions: 1, deletions: 0 }],
        diff: bigDiff,
        maxDiffBytes: 101
      });
      expect(capture.diffTruncated).toBe(true);
      expect(capture.diffByteLength).toBeLessThanOrEqual(101);
      expect(capture.diff).not.toContain("�");
    });

    it("keeps diff text and a marker under a tiny cap instead of only the marker (SURF-10)", () => {
      const diff = "diff --git a/f.ts b/f.ts\n+" + "x".repeat(500);
      const capture = createOmegaWorkerPatchCapture({
        files: [{ path: "f.ts", changeKind: "modified", insertions: 1, deletions: 0 }],
        diff,
        maxDiffBytes: 40
      });
      expect(capture.diffTruncated).toBe(true);
      expect(capture.diffByteLength).toBe(Buffer.byteLength(capture.diff ?? "", "utf8"));
      expect(capture.diffByteLength).toBeLessThanOrEqual(40);
      expect(capture.diff?.startsWith("diff --git a/f.ts")).toBe(true);
      expect(capture.diff).toContain("[truncated]");
    });

    it("keeps raw diff text when the cap is below every marker", () => {
      const capture = createOmegaWorkerPatchCapture({
        files: [{ path: "f.ts", changeKind: "modified", insertions: 1, deletions: 0 }],
        diff: "diff --git a/f.ts b/f.ts\n+" + "x".repeat(100),
        maxDiffBytes: 10
      });
      expect(capture.diff).toBe("diff --git");
      expect(capture.diffByteLength).toBe(10);
      expect(capture.diffTruncated).toBe(true);
    });
  });
});
