/**
 * `omega society run` on the fixed and tree routes without `--member-copies`: members read and search the workspace
 * with read-only tools under the chat's path rules, so an answer about a file rests on what the file holds. They get no tool that
 * writes or runs a command. A passed execution check says that it ran the answer's own code, not the project's files.
 * Every model is scripted; no network, no Docker.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ToolExecutionContext } from "@omega/core";
import {
  runSocietyRunSubcommand,
  type SocietyRunIo,
  type SocietyRunReport,
} from "./society-run-command.js";
import { createSocietyRunReadTools } from "./society/run-read-tools.js";

const HEADER = "date,region,price,qty";
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

let home: string;
let workspace: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-reads-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-reads-ws-"));
  await mkdir(path.join(workspace, "data"));
  await writeFile(
    path.join(workspace, "data", "sales.csv"),
    `${HEADER}\n2026-01-02,west,4.5,3\n`,
    "utf8",
  );
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string"
    ? content
    : content.map((part) => ("text" in part ? String(part.text) : "")).join("");

/** A member that can read the named file reads it and reports its columns; one that cannot guesses them. */
function readingModel(finish: (columns: string) => string) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-reader",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const hasRead = request.messages.some((message) => message.role === "tool");
      const seen = request.messages.map((message) => textOf(message.content)).join("\n"); // the merge call sees the members' answers
      if (!hasRead && request.tools.some((tool) => tool.name === "file_read")) {
        return {
          content: "",
          toolCalls: [
            {
              id: `read-${requests.length}`,
              name: "file_read",
              arguments: { path: "data/sales.csv" },
            },
          ],
          usage,
        };
      }
      return {
        content: finish(seen.includes(HEADER) ? HEADER : "product,quantity,unit_price"),
        usage,
      };
    },
  };
  return { provider, requests };
}

async function run(args: readonly string[], provider: ModelProvider, env: NodeJS.ProcessEnv = {}) {
  let out = "";
  let err = "";
  const io: SocietyRunIo = {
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
    env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home, ...env },
    resolveModel: async () => ({ ok: true, provider }),
    workspaceRoot: workspace,
    isTty: false,
  };
  const code = await runSocietyRunSubcommand(args, io);
  return { code, out, err };
}

// The first run loads the society stack, which alone takes several seconds.
describe("omega society run: members read the workspace", { timeout: 90_000 }, () => {
  const goal = "Name the columns of data/sales.csv";

  it.each(["fixed", "tree"])(
    "on --route %s the answer rests on the file the goal names, and members get no tool that changes anything",
    async (route) => {
      const model = readingModel((columns) => `The columns are ${columns}.`);
      const result = await run(
        ["--goal", goal, "--route", route, "--model", "x:y", "--json"],
        model.provider,
      );
      expect(result.code, result.err).toBe(0);
      const report = JSON.parse(result.out) as SocietyRunReport;
      expect(report.result).toContain(HEADER);
      const offered = new Set(
        model.requests.flatMap((request) => request.tools.map((tool) => tool.name)),
      );
      expect([...offered]).toEqual(
        expect.arrayContaining(["file_list", "file_read", "grep", "find_files"]),
      );
      for (const name of [
        "file_write",
        "edit_file",
        "file_delete",
        "file_move",
        "shell",
        "terminal_exec",
      ])
        expect(offered.has(name), name).toBe(false);
      expect((await readdir(workspace)).sort()).toEqual(["data"]);
      // The members' own calls are in the run's usage: every call the model answered reported 10 and 5.
      expect(report.usage).toEqual({
        inputTokens: model.requests.length * 10,
        outputTokens: model.requests.length * 5,
      });
    },
  );

  it("a member reads a workspace file, and a path the chat never reads is refused", async () => {
    await writeFile(path.join(workspace, ".env"), "PLACEHOLDER=value-in-env\n", "utf8");
    const read = createSocietyRunReadTools(workspace).find((tool) => tool.name === "file_read")!;
    const call = async (file: string) => {
      const context = { runId: "r", agent: { id: "a" } } as unknown as ToolExecutionContext;
      return await Promise.resolve(read.execute({ path: file }, context)).then(
        (result) => JSON.stringify(result),
        (error: unknown) => String(error),
      );
    };
    expect(await call("data/sales.csv")).toContain(HEADER);
    expect(await call(".env")).not.toContain("value-in-env");
    expect(await call("../outside.txt")).toMatch(/outside|escape|denied|not allowed|refus/iu);
  });

  it("a passed execution check says it ran the answer's own code without the project's files", async () => {
    const block = "```bash\nexit 0\n```";
    const optIn = { OMEGA_SOCIETY_VERIFY_UNCONFINED: "1" };
    const args = ["--goal", goal, "--route", "tree", "--model", "x:y", "--sandbox", "local"];
    const json = await run([...args, "--json"], readingModel(() => block).provider, optIn);
    const report = JSON.parse(json.out) as SocietyRunReport;
    expect(report).toMatchObject({ verified: true, verification: { status: "passed" } });
    expect(report.verification?.note).toContain("not against this project's files");
    const text = await run(args, readingModel(() => block).provider, optIn);
    expect(text.out).toContain("not against this project's files");
  });
});
