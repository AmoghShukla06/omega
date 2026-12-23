import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRunSummarySlashCommand } from "./run-summary-surface.js";

function capture(): {
  readonly stdout: { write(value: string): boolean };
  readonly text: () => string;
} {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

function command(workspaceRoot: string, out: ReturnType<typeof capture>) {
  return createRunSummarySlashCommand({
    io: { stdout: out.stdout },
    json: false,
    workspaceRoot,
    getDeltas: () => [
      { path: "src/changed.ts", before: "old", after: "new" },
      { path: ".tool-output/trace.json", before: null, after: "{}" },
    ],
    getBackgroundTasks: () =>
      [{ id: "lane-1", target: "researcher", status: "done", task: "inspect" }] as never,
    getSessionStartedAt: () => "2026-12-20T00:00:00.000Z",
  });
}

describe("/run-summary", () => {
  it("keeps edits, lane state, git extras, and safe follow-up actions together", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-run-summary-"));
    try {
      const out = capture();
      await command(workspaceRoot, out).run("/run-summary --json", undefined as never);
      const receipt = JSON.parse(out.text()) as {
        runSummary: {
          files: { edited: string[]; git: unknown[]; extras: unknown[] };
          lanes: { id: string; status: string }[];
          actions: { keep: string[]; discard: string[]; export: string };
          boundary: { modelTurn: boolean; writes: boolean };
        };
      };
      expect(receipt.runSummary.files.edited).toEqual([
        "src/changed.ts",
        ".tool-output/trace.json",
      ]);
      expect(receipt.runSummary.files.git).toEqual([]);
      expect(receipt.runSummary.files.extras).toEqual([]);
      expect(receipt.runSummary.lanes).toEqual([
        { id: "lane-1", target: "researcher", status: "done", task: "inspect" },
      ]);
      expect(receipt.runSummary.actions).toEqual({
        keep: ["nothing to stage"],
        discard: ["review /diff, then /run git restore -- <path>"],
        export: "/run-summary --export .omega/run-summary.json",
      });
      expect(receipt.runSummary.boundary).toEqual({
        modelTurn: false,
        writes: false,
        readsSecrets: false,
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("keeps renamed and oddly named paths as single literal words in the suggested /run line", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-run-summary-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=f@example.invalid", "-c", "user.name=F", ...args], {
          cwd: workspaceRoot,
          stdio: "pipe",
        });
      git("init", "-q");
      await writeFile(path.join(workspaceRoot, "old.ts"), "one\n");
      git("add", "old.ts");
      git("commit", "-qm", "init");
      git("mv", "old.ts", "new.ts");
      await writeFile(path.join(workspaceRoot, "a $(x) b.ts"), "two\n");
      const out = capture();
      await command(workspaceRoot, out).run("/run-summary --json", undefined as never);
      const receipt = JSON.parse(out.text()) as {
        runSummary: {
          files: { git: { status: string; path: string }[] };
          actions: { keep: string[] };
        };
      };
      expect(receipt.runSummary.files.git).toEqual([
        { status: "R ", path: "new.ts" },
        { status: "??", path: "a $(x) b.ts" },
      ]);
      expect(receipt.runSummary.actions.keep).toEqual(["/run git add -- new.ts 'a $(x) b.ts'"]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("exports an explicit JSON report inside the workspace", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-run-summary-"));
    try {
      const out = capture();
      await command(workspaceRoot, out).run(
        "/run-summary --export .omega/report.json",
        undefined as never,
      );
      const exported = JSON.parse(
        await readFile(path.join(workspaceRoot, ".omega/report.json"), "utf8"),
      ) as { runSummary: { protocol: string } };
      expect(exported.runSummary.protocol).toBe("omega-chat-run-summary/v0");
      expect(out.text()).toContain("exported     : .omega/report.json");
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("rejects an export path outside the workspace", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-run-summary-"));
    try {
      const out = capture();
      await command(workspaceRoot, out).run(
        "/run-summary --export ../outside.json",
        undefined as never,
      );
      expect(out.text()).toContain("Could not export run summary");
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
