/**
 * `omega society run --json` on the elastic route lists each member once and fills `roles`. A real swarm run printed
 * `roles: []` on every elastic run, and a member that was run again appeared twice, so the member count could pass
 * `--max-agents`.
 *
 * - `roles` holds each member's part of the goal.
 * - A member whose part is run again after a failure keeps one row: its latest outcome, with `attempts`.
 * - A plan made again after a round where every member failed seats the same members, so the run never lists more
 *   members than `--max-agents`.
 *
 * The model is scripted; it never calls a tool.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
const MEMBER_PROMPT = "Assigned independent sub-task:";
const PARTS = ["Review alpha.ts", "Review beta.ts", "Review gamma.ts"];

let workspace: string;
beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-json-members-"));
  // The members' tool runtime is imported on the first elastic run; load it once, outside any test's time limit.
  await import("./society/member-copies-runtime.js");
}, 120_000);
afterAll(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** Splits the goal into PARTS; the member on beta.ts fails once with a transient error, then answers. */
function flakyOnce() {
  let failed = false;
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = request.messages
        .map((message) =>
          typeof message.content === "string" ? message.content : JSON.stringify(message.content),
        )
        .join("\n");
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (prompt.includes(DECOMPOSE_PROMPT)) return { content: JSON.stringify(PARTS), usage };
      if (prompt.includes(`${MEMBER_PROMPT}\nReview beta.ts`) && !failed) {
        failed = true;
        throw new Error("503 the model is overloaded, try again");
      }
      return {
        content: prompt.includes(MEMBER_PROMPT)
          ? "Reviewed: no bugs found."
          : "No bugs found in the three files.",
        usage,
      };
    },
  };
  return { resolveModel: async (): Promise<SocietyModelResolution> => ({ ok: true, provider }) };
}

/** Splits the goal into PARTS; every member fails with a transient error, every round. */
function alwaysFailing() {
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = request.messages
        .map((message) =>
          typeof message.content === "string" ? message.content : JSON.stringify(message.content),
        )
        .join("\n");
      if (prompt.includes(MEMBER_PROMPT)) throw new Error("503 the model is overloaded, try again");
      return {
        content: JSON.stringify(PARTS),
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  return { resolveModel: async (): Promise<SocietyModelResolution> => ({ ok: true, provider }) };
}

describe("omega society run --route elastic --json: members and roles", () => {
  it("lists no more members than --max-agents when every round fails and the goal is planned again", async () => {
    let out = "";
    const io: SocietyCommandIo = {
      stdout: {
        write: (chunk: string) => {
          out += chunk;
          return true;
        },
      },
      stderr: { write: () => true },
      env: { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega-home") },
      workspaceRoot: workspace,
      isTty: false,
      resolveModel: alwaysFailing().resolveModel,
    };
    const code = await societyCommand(
      [
        "run",
        "--goal",
        "Review alpha.ts, beta.ts and gamma.ts",
        "--route",
        "elastic",
        "--max-agents",
        "3",
        "--json",
      ],
      io,
    );
    expect(code).toBe(1);
    const report = JSON.parse(out) as {
      deliverable: boolean;
      members: Array<{ id: string; status: string; attempts?: number }>;
    };
    expect(report.deliverable).toBe(false);
    expect(report.members).toHaveLength(3);
    expect(
      report.members.every((member) => member.status === "failed" && (member.attempts ?? 1) > 1),
    ).toBe(true);
  });

  it("fills roles with the parts, and a member run again keeps one row with its latest outcome and attempts", async () => {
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
      resolveModel: flakyOnce().resolveModel,
    };
    const code = await societyCommand(
      [
        "run",
        "--goal",
        "Review alpha.ts, beta.ts and gamma.ts",
        "--route",
        "elastic",
        "--max-agents",
        "3",
        "--json",
      ],
      io,
    );
    expect(code, err).toBe(0);
    const report = JSON.parse(out) as {
      deliverable: boolean;
      roles: string[];
      members: Array<{ id: string; status: string; attempts?: number }>;
    };
    expect(report.deliverable).toBe(true);
    expect(report.roles).toEqual(PARTS);
    expect(report.members).toHaveLength(3);
    expect(new Set(report.members.map((member) => member.id)).size).toBe(3);
    expect(report.members.every((member) => member.status === "ok")).toBe(true);
    expect(report.members.filter((member) => member.attempts === 2)).toHaveLength(1);
  });
});
