// Which harness profiles offer background shell jobs: full, long-horizon-v1 and long-horizon-v2 do, lean does not.
// Scripted model; the harness builds its own tools and sandbox.
import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { buildHarnessToolkit } from "./toolkit.js";
import { resolveProfile } from "./profiles.js";

async function offeredTools(profileId: string): Promise<string[]> {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "background-jobs-profile", supports: ["text"],
    async generate(request): Promise<ModelResponse> { requests.push(request); return { content: "Done." }; }
  };
  const profile = { ...resolveProfile(profileId), webSearch: false };
  const result = await createHarnessAgent({ profile, provider, sandboxKind: "local" }).runTask({ taskId: `background-jobs-${profileId}`, goal: "Finish." });
  expect(result.status).toBe("completed");
  return (requests[0]?.tools ?? []).map((tool) => tool.name);
}

describe("16: harness profiles and background shell jobs", () => {
  it.each(["full", "long-horizon-v1", "long-horizon-v2"])("the %s profile offers shell_output and shell_kill", async (profileId) => {
    const names = await offeredTools(profileId);
    expect(names).toEqual(expect.arrayContaining(["shell", "shell_output", "shell_kill"]));
    const shell = buildHarnessToolkit({ webSearch: false, backgroundJobs: true }).tools.find((tool) => tool.name === "shell");
    expect(Object.keys((shell?.inputSchema.properties ?? {}) as object)).toEqual(expect.arrayContaining(["background", "wallClockMs"]));
  });

  it("the lean profile does not offer them", async () => {
    const names = await offeredTools("lean");
    expect(names).toContain("shell");
    expect(names).not.toContain("shell_output");
    expect(names).not.toContain("shell_kill");
  });
});
