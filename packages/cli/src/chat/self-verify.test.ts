import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  DEFAULT_SELF_VERIFY_MAX_ROUNDS,
  DEFAULT_SELF_VERIFY_PROMPT,
  resolveChatSelfVerifyOptions,
} from "./self-verify.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-self-verify-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function isSideRequest(request: ModelRequest): string | undefined {
  if (request.agent.id === "chat-model-skeptic-verifier") {
    return "VERDICT: CORRECT";
  }
  const extractor = request.messages.some(
    (message) =>
      typeof message.content === "string" &&
      message.content.toLowerCase().includes("verification-contract extractor"),
  );
  return extractor
    ? JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [],
        sizeLimits: [],
        requiredMechanisms: [],
        mechanismGroundings: [],
        examples: [],
      })
    : undefined;
}

class SequenceProvider implements ModelProvider {
  readonly id = "fixture-self-verify";
  readonly supports = ["text"] as const;
  readonly mainRequests: ModelRequest[] = [];
  private index = 0;

  constructor(private readonly steps: readonly ModelResponse[]) {}

  private nextResponse(request: ModelRequest): ModelResponse {
    const side = isSideRequest(request);
    if (side !== undefined) return { content: side };
    this.mainRequests.push(request);
    const step = this.steps[Math.min(this.index, this.steps.length - 1)] ?? { content: "" };
    this.index += 1;
    return step;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.nextResponse(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.nextResponse(request);
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    yield { kind: "model.stream.completed", response };
  }
}

async function runOneShot(
  args: readonly string[],
  provider: SequenceProvider,
  extraEnv: Record<string, string> = {},
): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly workspace: string;
}> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const out: string[] = [];
  const err: string[] = [];
  const code = await chatCommand(
    [
      "--backend",
      "ollama",
      "--model",
      "qwen2.5:3b",
      "--trust-directory",
      "trusted",
      "--dangerously-allow-all-tools",
      "--no-tui",
      "--no-onboarding",
      "--no-learning",
      "--no-learned-skills",
      "--verify-gate",
      "off",
      ...args,
    ],
    {
      stdout: {
        write: (chunk: string) => {
          out.push(chunk);
          return true;
        },
      },
      stderr: {
        write: (chunk: string) => {
          err.push(chunk);
          return true;
        },
      },
      isTty: false,
      color: false,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_NO_UPDATE_CHECK: "1",
        ...extraEnv,
      },
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider,
    },
  );
  return { code, stdout: out.join(""), stderr: err.join(""), workspace };
}

describe("omega chat --self-verify / OMEGA_SELF_VERIFY", () => {
  it("is disabled by default and parses flag + env options cleanly", () => {
    expect(resolveChatSelfVerifyOptions([], {})).toEqual({
      enabled: false,
      maxRounds: DEFAULT_SELF_VERIFY_MAX_ROUNDS,
      prompt: DEFAULT_SELF_VERIFY_PROMPT,
    });
    expect(resolveChatSelfVerifyOptions(["--self-verify"], {})).toEqual({
      enabled: true,
      maxRounds: 2,
      prompt: DEFAULT_SELF_VERIFY_PROMPT,
    });
    expect(
      resolveChatSelfVerifyOptions([], {
        OMEGA_SELF_VERIFY: "1",
        OMEGA_SELF_VERIFY_MAX_ROUNDS: "3",
      }),
    ).toEqual({
      enabled: true,
      maxRounds: 3,
      prompt: DEFAULT_SELF_VERIFY_PROMPT,
    });
  });

  it("does not inject a verification turn when disabled (default behavior unchanged)", async () => {
    const provider = new SequenceProvider([
      {
        content: "Creating out.txt",
        toolCalls: [
          { id: "tc-1", name: "file_write", arguments: { path: "out.txt", content: "v1\n" } },
        ],
      },
      { content: "Created out.txt." },
    ]);

    const res = await runOneShot(["--json", "Create out.txt"], provider);
    expect(res.code, res.stderr).toBe(0);
    expect(provider.mainRequests).toHaveLength(2);
    expect(res.stdout).toContain("Created out.txt.");
  }, 60_000);

  it("injects verification turn when --self-verify is enabled after workspace work, stops early when no further tool calls are needed, and records all steps in ATIF", async () => {
    const atifPath = path.join(scratch, "atif-early-stop.json");
    const provider = new SequenceProvider([
      {
        content: "Writing out.txt",
        toolCalls: [
          { id: "tc-1", name: "file_write", arguments: { path: "out.txt", content: "hello\n" } },
        ],
      },
      { content: "Initial summary: wrote out.txt." },
      { content: "Verified out.txt thoroughly; everything passes." },
    ]);

    const res = await runOneShot(
      ["--self-verify", "--atif-path", atifPath, "--json", "Create out.txt"],
      provider,
    );
    expect(res.code, res.stderr).toBe(0);
    // 1) tool call, 2) first non-tool answer, 3) self-verify follow-up (no tool calls -> stops early!)
    expect(provider.mainRequests).toHaveLength(3);
    const verifyReq = provider.mainRequests[2];
    expect(verifyReq).toBeDefined();
    const lastUserMsg = [...(verifyReq?.messages ?? [])].reverse().find((m) => m.role === "user");
    expect(lastUserMsg?.content).toBe(DEFAULT_SELF_VERIFY_PROMPT);
    // Append-only KV-cache prefix check: all prior non-transient conversation messages from request 1 are preserved verbatim at the start of request 2.
    const priorConversationPrefix = (provider.mainRequests[1]?.messages ?? []).filter(
      (m) =>
        !(
          m.role === "system" &&
          typeof m.content === "string" &&
          m.content.startsWith("[MEMORY CONTEXT")
        ),
    );
    expect(verifyReq?.messages.slice(0, priorConversationPrefix.length)).toEqual(
      priorConversationPrefix,
    );

    const trajectory = JSON.parse(readFileSync(atifPath, "utf8")) as {
      schema_version: string;
      steps: Array<{ source: string; message: string }>;
    };
    expect(trajectory.schema_version).toBe("ATIF-v1.6");
    const agentSteps = trajectory.steps.filter((s) => s.source === "agent");
    expect(agentSteps.length).toBeGreaterThanOrEqual(3);
    expect(agentSteps.at(-1)?.message).toContain("Verified out.txt thoroughly");
  }, 60_000);

  it("respects OMEGA_SELF_VERIFY_MAX_ROUNDS when verification rounds make edits", async () => {
    const provider = new SequenceProvider([
      {
        content: "Initial write",
        toolCalls: [
          { id: "tc-1", name: "file_write", arguments: { path: "a.txt", content: "v1\n" } },
        ],
      },
      { content: "Draft summary 1." },
      {
        content: "Fixing edge case in round 1",
        toolCalls: [
          { id: "tc-2", name: "file_write", arguments: { path: "a.txt", content: "v2\n" } },
        ],
      },
      { content: "Draft summary 2." },
      {
        content: "Fixing edge case in round 2",
        toolCalls: [
          { id: "tc-3", name: "file_write", arguments: { path: "a.txt", content: "v3\n" } },
        ],
      },
      { content: "Final summary after 2 verification rounds." },
    ]);

    const res = await runOneShot(["--json", "Create a.txt"], provider, {
      OMEGA_SELF_VERIFY: "1",
      OMEGA_SELF_VERIFY_MAX_ROUNDS: "2",
    });
    expect(res.code, res.stderr).toBe(0);
    // Initial write + summary1 -> verify1 (edit + summary2) -> verify2 (edit + final summary) -> stops at maxRounds=2
    expect(provider.mainRequests).toHaveLength(6);
    expect(res.stdout).toContain("Final summary after 2 verification rounds.");
  }, 60_000);
});
