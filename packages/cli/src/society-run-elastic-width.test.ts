/**
 * `omega society run --route elastic` uses the width it is given. Its planner was told to plan one primary executor
 * and at most two corroborators, so a goal listing many independent parts started 3 members whatever `--max-agents`
 * said. The planner is now told to give each independent part its own member, up to `--max-agents`, and the run
 * reports how many members the plan started, of how many allowed, and the planner's reason for that width.
 *
 * The model is scripted: it plans as its instructions ask, one member per listed file, or 3 when told to keep to a
 * primary and two corroborators.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
const FILES = Array.from({ length: 6 }, (_, i) => `src/part-${i + 1}.ts`);
const GOAL = `Review each of these files for bugs: ${FILES.join(", ")}.`;

let workspace: string;
beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-elastic-width-"));
  // The members' tool runtime is imported on the first elastic run; load it once, outside any test's time limit.
  await import("./society/member-copies-runtime.js");
}, 120_000);
afterAll(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function textOf(request: ModelRequest): string {
  return request.messages
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    )
    .join("\n");
}

function planningModel() {
  const memberPrompts: string[] = [];
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = textOf(request);
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (prompt.includes(DECOMPOSE_PROMPT)) {
        // A planner that follows its instructions: three lanes when held to a primary and two corroborators.
        if (prompt.includes("at most two narrowly scoped corroborators"))
          return { content: JSON.stringify(["review all files", "corroborate", "check"]), usage };
        return {
          content: JSON.stringify({
            subtasks: FILES.map((file) => `Review ${file}`),
            why: "one member per listed file",
          }),
          usage,
        };
      }
      if (prompt.includes("Integrate them into ONE final answer"))
        return { content: "No bugs found in the six files.", usage };
      memberPrompts.push(prompt);
      return { content: "Reviewed my file: no bugs found.", usage };
    },
  };
  return {
    provider,
    memberPrompts,
    resolveModel: async (): Promise<SocietyModelResolution> => ({ ok: true, provider }),
  };
}

async function run(args: readonly string[], resolveModel: SocietyCommandIo["resolveModel"]) {
  let out = "";
  let err = "";
  const io: SocietyCommandIo = {
    stdout: {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        err += chunk;
        return true;
      },
    },
    env: { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega-home") },
    workspaceRoot: workspace,
    isTty: false,
    ...(resolveModel !== undefined ? { resolveModel } : {}),
  };
  const code = await societyCommand(["run", ...args], io);
  return { code, out, err };
}

describe("omega society run --route elastic: the plan uses the width", () => {
  it("a goal listing 6 files starts 6 members at --max-agents 16, each owning its part, and says why", async () => {
    const model = planningModel();
    const result = await run(
      ["--goal", GOAL, "--route", "elastic", "--max-agents", "16", "--json"],
      model.resolveModel,
    );
    expect(result.code, result.err).toBe(0);
    const report = JSON.parse(result.out) as { members: unknown[]; plan?: unknown };
    expect(report.members).toHaveLength(6);
    expect(report.plan).toEqual({ members: 6, maxAgents: 16, why: "one member per listed file" });
    expect(model.memberPrompts).toHaveLength(6);
    for (const prompt of model.memberPrompts) {
      expect(prompt).toContain("You own this part of the request");
      expect(prompt).not.toContain("bounded corroborator");
    }
  });

  it("the text report prints the plan's width, and no limit with --max-agents unlimited", async () => {
    const limited = await run(
      ["--goal", GOAL, "--route", "elastic", "--max-agents", "16"],
      planningModel().resolveModel,
    );
    expect(limited.code, limited.err).toBe(0);
    expect(limited.out).toContain(
      "  Plan        : 6 members of 16 allowed: one member per listed file\n",
    );
    const unlimited = await run(
      ["--goal", GOAL, "--route", "elastic", "--max-agents", "unlimited", "--json"],
      planningModel().resolveModel,
    );
    expect(unlimited.code, unlimited.err).toBe(0);
    expect((JSON.parse(unlimited.out) as { plan?: unknown }).plan).toEqual({
      members: 6,
      maxAgents: null,
      why: "one member per listed file",
    });
  });
});
