// A profile's `toolOutputChars` is the inline budget of the commands the model runs. REAL OmegaRuntime loop, real
// shell, real sandbox; only the model is scripted.

import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { COMMAND_OUTPUT_SPILL_DIR, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";

/** `seq 1 <n>` as the shell prints it. */
const seq = (n: number): string => `${Array.from({ length: n }, (_, index) => String(index + 1)).join("\n")}\n`;

/** Calls `shell` once, then answers; keeps every request so the test can read what the model was sent. */
function shellOnceProvider(command: string, requests: ModelRequest[]): ModelProvider {
  const responses: ModelResponse[] = [
    { content: "Listing.", toolCalls: [{ id: "c1", name: "shell", arguments: { command } }] },
    { content: "Done." }
  ];
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      return responses[Math.min(requests.length - 1, responses.length - 1)]!;
    }
  };
}

async function runShellOnce(profile: HarnessProfile, command: string) {
  const workdir = mkdtempSync(join(tmpdir(), "harness-output-budget-"));
  const requests: ModelRequest[] = [];
  const handle = createHarnessAgent({ profile, provider: shellOnceProvider(command, requests), sandboxKind: "local" });
  const result = await handle.runTask({ taskId: "seq", goal: "Print the numbers", workdir });
  const toolMessage = JSON.stringify(requests[1]?.messages.filter((message) => message.role === "tool"));
  return { workdir, result, toolMessage };
}

describe("profile toolOutputChars", () => {
  it("decides how much of a command's output the model sees inline; unset keeps core's default", async () => {
    // `seq 1 2000` prints 8,893 characters: within core's 10,000 default, over a 2,000 budget.
    const unset = await runShellOnce(leanProfile(), "seq 1 2000");
    expect(unset.result.status).toBe("completed");
    expect(unset.toolMessage).toMatch(/1999\\+n2000\\+n\\*"/u);
    expect(unset.toolMessage).not.toContain("chars omitted");
    expect(existsSync(join(unset.workdir, COMMAND_OUTPUT_SPILL_DIR))).toBe(false);

    const small = await runShellOnce(leanProfile({ toolOutputChars: 2_000 }), "seq 1 2000");
    expect(small.result.status).toBe("completed");
    expect(small.toolMessage).toContain("chars omitted (lines");
    expect(small.toolMessage).toContain("Continue with file_read");
    const saved = readdirSync(join(small.workdir, COMMAND_OUTPUT_SPILL_DIR)).filter((name) => name.endsWith(".txt"));
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(small.workdir, COMMAND_OUTPUT_SPILL_DIR, saved[0]!), "utf8")).toBe(seq(2_000));
  });

  it("does not list the output the tools saved as the agent's artifacts", async () => {
    // 28,893 characters: over core's default, so the shell saves it.
    const { workdir, result } = await runShellOnce(leanProfile(), "seq 1 6000; echo done > answer.txt");
    expect(readdirSync(join(workdir, COMMAND_OUTPUT_SPILL_DIR)).some((name) => name.endsWith(".txt"))).toBe(true);
    expect(result.artifacts.map((artifact) => artifact.path)).toEqual(["answer.txt"]);
  });

  it("puts the saved file in the first view of a context manager that admits only a result's head and tail", async () => {
    // The chat surface's gate: results over 4,000 characters keep their first 1,600 and last 400 characters.
    const admitting = leanProfile({
      organs: {
        ...leanProfile().organs,
        contextManager: { metacognition: false, engageMinTokens: 8_000, windowMax: 180_000, admitToolResults: true }
      }
    });
    const { workdir, toolMessage } = await runShellOnce(admitting, "seq 1 6000");
    const saved = readdirSync(join(workdir, COMMAND_OUTPUT_SPILL_DIR)).filter((name) => name.endsWith(".txt"));
    expect(toolMessage).toContain("STORED OUTPUT");
    expect(saved).toHaveLength(1);
    expect(toolMessage).toContain(`Full output saved to ${COMMAND_OUTPUT_SPILL_DIR}/${saved[0]!}.`);
    expect(toolMessage).toContain("Continue with file_read");
  });

  it("is part of the composition fingerprint only when set", () => {
    const fingerprint = (profile: HarnessProfile) => createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint;
    expect(fingerprint(leanProfile({ toolOutputChars: 50_000 }))).not.toBe(fingerprint(leanProfile()));
    expect(fingerprint(leanProfile({ toolOutputChars: 50_000 }))).not.toBe(fingerprint(leanProfile({ toolOutputChars: 60_000 })));
  });
});
