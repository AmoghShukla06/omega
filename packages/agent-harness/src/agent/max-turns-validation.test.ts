import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

// Audit L01-F5: `AgentTaskInput.maxTurns` 0 and -3 ended `budget_exhausted` with no model
// call, and NaN or 1.5 ran as they came (l01-probe H4, V4). A turn limit that is not a positive safe
// integer now resolves `failed` with the reason, before any workspace or model call.

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function counting(): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "counting",
      supports: ["text"],
      async generate(request: ModelRequest) {
        requests.push(request);
        return { content: "Done." };
      }
    }
  };
}

function workdirRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omega-harness-max-turns-"));
  roots.push(root);
  return root;
}

describe("AgentTaskInput.maxTurns is validated (L01-F5)", () => {
  it.each([0, -3, Number.NaN, 1.5])("resolves maxTurns %s as failed with the reason and no model call", async (maxTurns) => {
    const { provider, requests } = counting();
    const result = await createHarnessAgent({ profile: leanProfile(), provider, workdirRoot: workdirRoot(), sandboxKind: "local" }).runTask({
      taskId: "t-invalid",
      goal: "Say done.",
      maxTurns
    });
    expect(result.status).toBe("failed");
    expect(result.error).toBe(`maxTurns must be a positive safe integer, got ${String(maxTurns)}.`);
    expect(requests).toHaveLength(0);
  });

  it("runs a valid limit (control)", async () => {
    const { provider, requests } = counting();
    const result = await createHarnessAgent({ profile: leanProfile(), provider, workdirRoot: workdirRoot(), sandboxKind: "local" }).runTask({
      taskId: "t-valid",
      goal: "Say done.",
      maxTurns: 3
    });
    expect(result.status).toBe("completed");
    expect(requests.length).toBeGreaterThan(0);
  });
});
