import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateAgentWorkflow, type AgentWorkflow } from "@omega/core";
import { initCommand } from "./init-command.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("omega init starter workflow input schema", () => {
  it("writes a valid starter workflow declaring a required string request input schema", async () => {
    const targetDir = mkdtempSync(path.join(tmpdir(), "omega-init-wf-schema-"));
    dirs.push(targetDir);
    const out: string[] = [];
    const err: string[] = [];
    const code = await initCommand(
      [
        "starter-bot",
        "--dir",
        targetDir,
        "--model",
        "echo",
        "--sandbox",
        "none",
        "--force",
        "--json",
      ],
      {
        stdout: {
          write: (text: string) => {
            out.push(text);
          },
        },
        stderr: {
          write: (text: string) => {
            err.push(text);
          },
        },
      },
    );
    expect(code, err.join("")).toBe(0);

    const workflow = JSON.parse(
      readFileSync(path.join(targetDir, "omega.workflow.json"), "utf8"),
    ) as AgentWorkflow;
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual(
      [],
    );

    const expectedSchema = {
      type: "object",
      properties: {
        request: {
          type: "string",
          title: "Request",
          description: "The request or question for the starter workflow.",
        },
      },
      required: ["request"],
    };
    expect(workflow.metadata?.inputSchema).toEqual(expectedSchema);
    const inputNode = workflow.nodes.find((node) => node.kind === "input");
    expect(inputNode?.config?.inputSchema).toEqual(expectedSchema);
  });
});
