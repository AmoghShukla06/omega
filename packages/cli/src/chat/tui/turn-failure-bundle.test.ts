import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatTurnFailureBugReport,
  formatTurnFailureBundleHint,
  formatTurnFailureDetails,
  readLatestTurnFailureBundle,
  readTurnFailureBundle,
  writeTurnFailureBundle,
} from "./turn-failure-bundle.js";

describe("turn failure bundles", () => {
  it("writes a bounded redacted bundle with route, timings, retries, and correlation ids", () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-failure-bundle-"));
    try {
      const ref = writeTurnFailureBundle({
        workspaceRoot,
        prompt: "send api_key=secret-value to the model",
        provider: "openai",
        model: "gpt-test",
        endpoint: "chat-completions",
        env: { OMEGA_BASE_URL: "https://provider.example.test/v1" },
        error: Object.assign(new Error("request failed"), {
          cause: new Error("401 api_key=another-secret"),
        }),
        httpStatus: 401,
        totalMs: 1234,
        firstByteMs: 321,
        retries: 2,
        runId: "run-123",
        traceId: "trace-456",
        sessionId: "session-789",
        now: () => new Date("2026-12-21T00:00:00.000Z"),
      });
      expect(ref).toBeDefined();
      expect(ref?.bundle).toMatchObject({
        protocol: "omega-failure-bundle/v1",
        promptExcerpt: expect.not.stringContaining("secret-value"),
        route: {
          provider: "openai",
          model: "gpt-test",
          endpoint: "chat-completions",
          baseUrlHost: "provider.example.test",
        },
        error: { httpStatus: 401 },
        timing: { queueMs: 0, firstByteMs: 321, totalMs: 1234 },
        retries: 2,
        ids: { runId: "run-123", traceId: "trace-456", sessionId: "session-789" },
      });
      const raw = readFileSync(path.join(workspaceRoot, ref!.relativePath), "utf8");
      expect(raw).not.toContain("secret-value");
      expect(raw).not.toContain("another-secret");
      expect(readTurnFailureBundle(workspaceRoot, ref!.id)?.bundle).toEqual(ref?.bundle);
      expect(readLatestTurnFailureBundle(workspaceRoot)?.id).toBe(ref?.id);
      expect(formatTurnFailureDetails(ref!)).toContain(`id          : ${ref!.id}`);
      expect(formatTurnFailureBugReport(ref!.bundle)).toContain(
        "Timing: queue=0ms first-byte=321ms total=1234ms retries=2",
      );
      expect(formatTurnFailureBundleHint(ref!)).toContain(`/failure ${ref!.id} --copy`);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("fails closed when a bundle id is not a generated id", () => {
    expect(readTurnFailureBundle("/tmp", "../../secrets")).toBeUndefined();
  });
});
