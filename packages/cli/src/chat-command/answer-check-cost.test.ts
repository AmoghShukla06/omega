/** What `/cost` and the spend cap count when the answer check asks a model. Drives the real chat command. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_HARD_BUDGET_EXIT_CODE } from "../chat/hard-budget.js";
import {
  gatewayCostRecordingFetch,
  gatewayTurnCost,
  withGatewayRunBilling,
} from "../chat/gateway-billed-cost.js";
import { createChatModelSkepticVerifier } from "../chat/omega-runtime.js";

vi.setConfig({ testTimeout: 60_000 });

const scratch = mkdtempSync(path.join(tmpdir(), "omega-check-cost-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const usage = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
  totalTokens: inputTokens + outputTokens,
});

/** Writes a file, then answers: 1000 in and 100 out a call. The answer check costs 3000 in and 200 out. */
class CheckedEditProvider implements ModelProvider {
  readonly id = "claude-sonnet-4-6";
  readonly supports = ["text"] as const;
  checks = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === "chat-model-skeptic-verifier") {
      this.checks += 1;
      return { content: "VERDICT: CORRECT", usage: usage(3000, 200) };
    }
    const written = request.messages.some((message) => message.role === "tool");
    if (written || !request.tools.some((tool) => tool.name === "file_write"))
      return { content: "Added it.", usage: usage(1000, 100) };
    return {
      content: "",
      toolCalls: [
        { id: "write-1", name: "file_write", arguments: { path: "notes.txt", content: "hello\n" } },
      ],
      usage: usage(1000, 100),
    };
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

async function chat(
  args: string[],
  stdin: string[],
): Promise<{ text: string; code: number | void; checks: number }> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const provider = new CheckedEditProvider();
  const chunks: string[] = [];
  const code = await chatCommand(
    ["--no-tui", "--yolo", "--trust-directory", "trusted", "--model", "claude-sonnet-4-6", ...args],
    {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      isTty: true,
      color: false,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_NO_UPDATE_CHECK: "1",
      },
      workspace: mkdtempSync(path.join(scratch, "ws-")),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider,
      stdin: lines(stdin),
    },
  );
  return { text: chunks.join(""), code, checks: provider.checks };
}

describe("the cost of the answer check", () => {
  it("is in /cost, tokens and dollars", async () => {
    const { text, checks } = await chat(
      [],
      ["add a hello line to notes.txt", "/cost --json", "/exit"],
    );
    expect(checks).toBe(1);
    const cost = (
      JSON.parse(text.split("\n").find((line) => line.startsWith('{"cost":'))!) as {
        cost: Record<string, unknown>;
      }
    ).cost;
    expect([cost.inputTokens, cost.outputTokens]).toEqual([5000, 400]);
    expect(cost.usd).toBeCloseTo(0.021, 6);
  });

  it("counts toward --max-budget-usd", async () => {
    // The two calls of the turn cost $0.009; only with the check's $0.012 is the cap passed.
    const { code, checks } = await chat(
      ["--max-budget-usd", "0.015"],
      ["add a hello line to notes.txt", "add a hello line again", "/exit"],
    );
    expect([checks, code]).toEqual([1, CHAT_HARD_BUDGET_EXIT_CODE]);
  });

  it("is billed once when the gateway names each call's cost", async () => {
    const costs = ["0.500000", "0.250000"];
    const send = gatewayCostRecordingFetch(
      async () => new Response("{}", { headers: { "x-agentcc-cost": costs.shift()! } }),
    );
    const provider: ModelProvider = {
      id: "gateway",
      supports: ["text"],
      async generate() {
        await send("https://gateway.invalid/v1");
        return { content: "VERDICT: CORRECT", usage: usage(30, 2) };
      },
    };
    const seen: object[] = [];
    const { verifier } = createChatModelSkepticVerifier({
      provider,
      getProvider: () => provider,
      getRunSignal: () => undefined,
      model: "gateway",
      onSkepticUsage: (value) => seen.push(value),
    }) as { verifier: { verify(input: unknown): Promise<unknown> } };
    const run = await withGatewayRunBilling(async () => {
      await send("https://gateway.invalid/v1");
      await verifier.verify({
        task: "Create notes.txt with a hello line",
        claimedSolution: "Created notes.txt.",
        toolCalls: [
          { id: "write-1", name: "file_write", arguments: { path: "notes.txt", content: "hello" } },
        ],
      });
      return { usage: usage(10, 1) };
    });
    expect(seen).toEqual([usage(30, 2)]);
    expect(gatewayTurnCost(run.usage)).toEqual({ usd: 0.5 });
    expect(gatewayTurnCost(seen[0]!)).toEqual({ usd: 0.25 });
  });
});
