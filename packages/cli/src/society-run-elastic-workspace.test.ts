/**
 * `omega society run --route elastic` members read the workspace. They run on the tool-capable elastic member runner
 * omega chat uses, with the chat's read and search tools rooted at the workspace. Before, they ran with no tools at
 * all, so a goal naming files in the workspace could not be done: every member answered without reading anything.
 *
 * The model is scripted: the decomposition names one file per part, each member reads its file with `file_read`, and
 * the answer quotes what it read.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
const FILES = { "alpha.txt": "alpha-marker-17", "beta.txt": "beta-marker-42" } as const;

let workspace: string;
beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-elastic-workspace-"));
  for (const [name, text] of Object.entries(FILES))
    await writeFile(path.join(workspace, name), `${text}\n`, "utf8");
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

/** Splits the goal by file; a member with `file_read` reads the file its part names, then reports what it read. */
function fileReadingModel() {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const prompt = textOf(request);
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (prompt.includes(DECOMPOSE_PROMPT))
        return {
          content: JSON.stringify(Object.keys(FILES).map((name) => `Summarize ${name}`)),
          usage,
        };
      const read = request.messages
        .filter((message) => message.role === "tool")
        .map((message) => String(message.content))
        .join(" ");
      if (read.length > 0)
        return { content: `Read it: ${read.replace(/\s+/gu, " ").slice(0, 400)}`, usage };
      const file = /Assigned independent sub-task:\nSummarize (\S+)/u.exec(prompt)?.[1];
      if (file !== undefined && (request.tools ?? []).some((tool) => tool.name === "file_read")) {
        return {
          content: "",
          toolCalls: [{ id: `read-${file}`, name: "file_read", arguments: { path: file } }],
          usage,
        };
      }
      // The joiner quotes every part it was given; a member without tools can only say it read nothing.
      return {
        content: prompt.includes("Integrate them into ONE final answer")
          ? prompt.slice(prompt.indexOf("parallel parts"))
          : "I read no file.",
        usage,
      };
    },
  };
  return {
    provider,
    requests,
    resolveModel: async (): Promise<SocietyModelResolution> => ({ ok: true, provider }),
  };
}

async function run(args: readonly string[], extra: Partial<SocietyCommandIo>) {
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
    ...extra,
  };
  const code = await societyCommand(["run", ...args], io);
  return { code, out, err };
}

describe("omega society run --route elastic: members read the workspace", () => {
  it("each member reads the file its part names with file_read, and the result quotes what they read", async () => {
    const model = fileReadingModel();
    const result = await run(
      [
        "--goal",
        "Summarize alpha.txt and beta.txt",
        "--route",
        "elastic",
        "--max-agents",
        "4",
        "--json",
      ],
      { resolveModel: model.resolveModel },
    );
    expect(result.code, result.err).toBe(0);
    const report = JSON.parse(result.out) as {
      deliverable: boolean;
      result: string;
      members: unknown[];
    };
    expect(report.deliverable).toBe(true);
    expect(report.members).toHaveLength(2);
    for (const marker of Object.values(FILES)) expect(report.result).toContain(marker);
    // The members were offered the workspace read tools, and no write or shell tool.
    const offered = new Set(
      model.requests.flatMap((request) => (request.tools ?? []).map((tool) => tool.name)),
    );
    expect(offered.has("file_read")).toBe(true);
    for (const name of ["file_write", "edit_file", "file_delete", "shell", "terminal_exec"])
      expect(offered.has(name), name).toBe(false);
  });
});
