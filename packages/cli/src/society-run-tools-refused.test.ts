/**
 * `omega society run` on a model that takes no tools: the provider refuses each request that offers some, so the
 * members work without them, are told so, and the report says they could not read the directory. Scripted; no network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "@omega/core";
import { runSocietyRunSubcommand, type SocietyRunReport } from "./society-run-command.js";
import { withoutRefusedTools } from "./society/tools-refused.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-no-tools-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const OLLAMA =
  'Model provider m1 failed: 400 {"error":{"message":"registry.ollama.ai/library/m1 does not support tools","type":"api_error"}}';
const response: ModelResponse = {
  content: "Hi there, this is the full answer.",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
};

function refusing(message = OLLAMA) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "m1",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      if (request.tools.length > 0) throw new Error(message);
      return response;
    },
  };
  return { provider, requests };
}

async function run(provider: ModelProvider, args: readonly string[]) {
  let out = "";
  let err = "";
  const sink = (add: (chunk: string) => void) => ({
    write: (chunk: string) => {
      add(chunk);
      return true;
    },
  });
  const code = await runSocietyRunSubcommand(
    ["--goal", "say hi", "--model", "ollama:m1", ...args],
    {
      stdout: sink((chunk) => {
        out += chunk;
      }),
      stderr: sink((chunk) => {
        err += chunk;
      }),
      env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home },
      resolveModel: async () => ({ ok: true, provider, model: "m1" }),
      workspaceRoot: home,
      isTty: false,
    },
  );
  return { code, out, err };
}

// The first run loads the society stack, which alone takes several seconds.
describe("omega society run on a model that takes no tools", { timeout: 90_000 }, () => {
  it.each([
    ["fixed", ["--max-agents", "1"]],
    ["tree", ["--max-agents", "1"]],
    ["elastic", ["--max-agents", "1"]],
    ["fixed", []],
    ["tree", []],
  ])("--route %s %j answers without tools, and says so", async (route, more) => {
    const { provider, requests } = refusing();
    const { code, out, err } = await run(provider, ["--route", route, "--json", ...more]);
    expect(code, `${out}${err}`).toBe(0);
    const report = JSON.parse(out) as SocietyRunReport;
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(report).not.toHaveProperty("error");
    expect(report.result).toContain("this is the full answer");
    expect(report.members.every((member) => member.status !== "failed")).toBe(true);
    expect(report.note).toContain("could not read this directory");
    const member = requests.find((request) =>
      String(request.messages[0]?.content).includes("you have none in this run"),
    );
    expect(member?.tools).toEqual([]);
  });

  it("prints the note without --json, and prints none when the model takes tools", async () => {
    const refused = await run(refusing().provider, ["--route", "tree", "--max-agents", "1"]);
    expect(refused.out).toMatch(/^ {2}Note {8}: the model takes no tools/mu);
    const taking: ModelProvider = { ...refusing().provider, generate: async () => response };
    const { out } = await run(taking, ["--route", "tree", "--max-agents", "1", "--json"]);
    expect(JSON.parse(out)).not.toHaveProperty("note");
  });

  it("with --member-copies the members need their tools, so the refusal fails the run", async () => {
    const { code, out } = await run(refusing().provider, [
      "--route",
      "fixed",
      "--member-copies",
      "--json",
    ]);
    expect(code).toBe(1);
    const report = JSON.parse(out) as SocietyRunReport;
    expect(report.error).toContain("does not support tools");
    expect(report).not.toHaveProperty("note");
  });
});

describe("withoutRefusedTools", () => {
  const request = {
    messages: [{ role: "system", content: "You are a member." }],
    tools: [{ name: "file_read" }],
    toolChoice: "auto",
  } as unknown as ModelRequest;

  it.each([
    OLLAMA,
    'Model provider m failed: 404 {"error":{"message":"No endpoints found that support tool use."}}',
    'Model provider m failed: 400 {"error":{"message":"`tool calling` is not supported with this model"}}',
    'Model provider m failed: 400 {"message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set"}',
    'Model provider m failed: 500 {"error":{"message":"tools param requires --jinja flag"}}',
  ])("calls the model again without tools, and from then on only without: %s", async (message) => {
    const { provider, requests } = refusing(message);
    const model = withoutRefusedTools(provider);
    expect(model.refused()).toBe(false);
    expect(await model.provider.generate(request)).toBe(response);
    expect(await model.provider.generate(request)).toBe(response);
    expect(model.refused()).toBe(true);
    expect(requests.map((sent) => sent.tools.length)).toEqual([1, 0, 0]);
    expect(requests[1]).not.toHaveProperty("toolChoice");
  });

  it.each([
    "Model provider m failed: 400 tools.0.custom.input_schema: Field required",
    "Model provider m failed: 400 this model does not support tool_choice required",
    "Model provider m does not support required modalities: image",
    "Model provider m failed: 429 rate limited",
  ])("control: another error is thrown as it was: %s", async (message) => {
    const { provider, requests } = refusing(message);
    const model = withoutRefusedTools(provider);
    await expect(model.provider.generate(request)).rejects.toThrow(message);
    expect(requests).toHaveLength(1);
    expect(model.refused()).toBe(false);
  });

  it("does the same for a stream the model refuses before its first event", async () => {
    const sent: number[] = [];
    const model = withoutRefusedTools({
      ...refusing().provider,
      stream: async function* (offer): AsyncIterable<ModelStreamEvent> {
        sent.push(offer.tools.length);
        if (offer.tools.length > 0) throw new Error(OLLAMA);
        yield { kind: "model.stream.completed", response } as ModelStreamEvent;
      },
    });
    const kinds: string[] = [];
    for await (const event of model.provider.stream!(request)) kinds.push(event.kind);
    expect(kinds).toEqual(["model.stream.completed"]);
    expect(sent).toEqual([1, 0]);
  });
});
