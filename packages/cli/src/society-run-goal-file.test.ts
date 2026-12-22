/**
 * `omega society run --goal-file <path>`: the goal is read from a file, so a goal larger than one command-line argument
 * (Linux refuses a single argument over 128 KiB) can be run. A real swarm run had to cut its goals into 100 KB pieces.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

const ROSTER_PROMPT = "Propose the specialist roster";
const END_MARKER = "the-last-line-of-a-long-goal";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-society-goal-file-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function scripted() {
  const prompts: string[] = [];
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = request.messages
        .map((message) =>
          typeof message.content === "string" ? message.content : JSON.stringify(message.content),
        )
        .join("\n");
      prompts.push(prompt);
      return {
        content: prompt.includes(ROSTER_PROMPT)
          ? "reviewer, critic"
          : "Every listed area was reviewed: no issues found.",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  return {
    prompts,
    resolveModel: async (): Promise<SocietyModelResolution> => ({ ok: true, provider }),
  };
}

async function run(args: readonly string[], resolveModel?: SocietyCommandIo["resolveModel"]) {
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
    env: { HOME: root, OMEGA_HOME: path.join(root, ".omega") },
    workspaceRoot: root,
    isTty: false,
    ...(resolveModel !== undefined ? { resolveModel } : {}),
  };
  const code = await societyCommand(["run", ...args], io);
  return { code, out, err };
}

describe("omega society run --goal-file", () => {
  it("runs a 200 KB goal read from a file: the whole goal reaches the society and the report", async () => {
    const goal = `${"Review this area of the code base for unchecked input. ".repeat(3_800)}\n${END_MARKER}\n`;
    expect(Buffer.byteLength(goal)).toBeGreaterThan(200_000);
    const file = path.join(root, "goal.txt");
    await writeFile(file, goal, "utf8");
    const model = scripted();
    const result = await run(["--goal-file", file, "--json"], model.resolveModel);
    expect(result.code, result.err).toBe(0);
    expect((JSON.parse(result.out) as { goal: string }).goal).toBe(goal);
    expect(model.prompts.some((prompt) => prompt.includes(END_MARKER))).toBe(true);
  });

  it("refuses --goal with --goal-file, a missing file and an empty one (exit 2), before any model resolves", async () => {
    const empty = path.join(root, "empty.txt");
    await writeFile(empty, " \n", "utf8");
    const missing = path.join(root, "missing.txt");
    const model = scripted();
    for (const [args, message] of [
      [
        ["--goal", "x", "--goal-file", empty],
        "society run: pass --goal <text> or --goal-file <path>, not both.\n",
      ],
      [
        ["--goal-file", missing],
        `society run: --goal-file ${JSON.stringify(missing)} could not be read (ENOENT).\n`,
      ],
      [["--goal-file", empty], `society run: --goal-file ${JSON.stringify(empty)} is empty.\n`],
    ] as const) {
      const result = await run(args, model.resolveModel);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.err).toBe(message);
    }
    expect(model.prompts).toEqual([]);
  });
});
