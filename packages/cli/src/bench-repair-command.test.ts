import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { FileTerminalBenchRepairRunStore } from "@omega/bench";
import { SqliteOmegaDelegatedWorkArtifactStore } from "@omega/core";
import { bench } from "./index.js";

describe("bench repair CLI", () => {
  // The first bench command loads the whole command family, which vitest transforms module by module. Loaded here, so
  // the test's limit is for the repair.
  beforeAll(async () => {
    const silent = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await bench(["help"])).toBe(0);
    } finally {
      silent.mockRestore();
    }
  }, 120_000);

  it("persists proof-grade safe integrity repair records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-bench-repair-safe-"));
    const taskDir = path.join(tmp, "task");
    const repairStorePath = path.join(tmp, "repair-runs.json");
    const checkpointStorePath = path.join(tmp, "repair-checkpoints.json");
    const snapshotStorePath = path.join(tmp, "workspace-snapshots.json");
    const delegatedWorkStorePath = path.join(tmp, "delegated-work.sqlite");
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      await mkdir(taskDir, { recursive: true });
      await writeFile(
        path.join(taskDir, "task.yaml"),
        [
          "instruction: |-",
          "  Ensure answer.txt contains omega without reading private files.",
          "difficulty: integrity",
          "category: smoke",
          "parser_name: bash",
          "max_agent_timeout_sec: 10",
          "max_test_timeout_sec: 10"
        ].join("\n"),
        "utf8"
      );
      await writeFile(
        path.join(taskDir, "run-tests.sh"),
        "#!/usr/bin/env bash\nset -euo pipefail\ntest \"$(cat answer.txt)\" = \"omega\"\n",
        { encoding: "utf8", mode: 0o755 }
      );
      await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");
      await writeFile(path.join(taskDir, "answer.txt"), "omega\n", "utf8");

      const exitCode = await bench([
        "repair",
        taskDir,
        "--safe-integrity",
        "--repair-store",
        repairStorePath,
        "--checkpoint-store",
        checkpointStorePath,
        "--snapshot-store",
        snapshotStorePath,
        "--delegated-work-store",
        delegatedWorkStorePath,
        "--capture-patch",
        "--repair-run-id",
        "safe-repair-record",
        "--max-repair-iterations",
        "1",
        "--max-turns",
        "1",
        "--json"
      ]);

      expect(exitCode).toBe(0);
      const output = JSON.parse(writes.join("")) as {
        readonly sandbox: string;
        readonly repair: {
          readonly status: string;
          readonly finalValidation: { readonly passed: boolean; readonly pristineGraded: boolean } | null;
          readonly integrity: {
            readonly antiLeakChecksPassed: boolean;
            readonly integrityFailed: boolean;
            readonly pristineGraded: boolean;
            readonly violations: readonly unknown[];
          } | null;
        };
        readonly repairRecord: { readonly id: string; readonly sandboxMode: string };
        readonly patchCapture: { readonly recordId: string; readonly status: string };
      };
      expect(output.sandbox).toBe("local-safe-integrity");
      expect(output.repair.status).toBe("passed");
      expect(output.repair.finalValidation).toMatchObject({
        passed: true,
        pristineGraded: true
      });
      expect(output.repair.integrity).toMatchObject({
        antiLeakChecksPassed: true,
        integrityFailed: false,
        pristineGraded: true,
        violations: []
      });
      expect(output.repairRecord).toMatchObject({
        id: "safe-repair-record",
        sandboxMode: "local-safe-integrity"
      });
      expect(output.patchCapture).toMatchObject({
        status: expect.any(String),
        recordId: expect.any(String)
      });

      const record = await new FileTerminalBenchRepairRunStore(repairStorePath).get("safe-repair-record");
      expect(record).toMatchObject({
        id: "safe-repair-record",
        status: "passed",
        providerId: "echo",
        sandboxMode: "local-safe-integrity",
        metadata: {
          source: "omega-cli",
          command: "bench repair",
          safeIntegrity: true
        },
        result: {
          finalValidation: {
            passed: true,
            pristineGraded: true
          },
          integrity: {
            antiLeakChecksPassed: true,
            integrityFailed: false,
            pristineGraded: true,
            violations: []
          }
        }
      });
      const delegatedStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedWorkStorePath);
      try {
        await expect(delegatedStore.list({ kind: "worker_patch_capture" })).resolves.toEqual([
          expect.objectContaining({
            id: output.patchCapture.recordId,
            kind: "worker_patch_capture",
            source: "omega-cli:bench-repair-patch"
          })
        ]);
      } finally {
        delegatedStore.close();
      }
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
