/**
 * `omega chat --verify-tree deep "<task>"`: when the contract check still fails after its repair rounds, the user is told
 * what failed and the command exits 1. Drives the real chat command with a scripted model.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

const scratch = mkdtempSync(path.join(tmpdir(), "omega-contract-failure-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CHECKER_ID = "omega-contract-verifier";
const FAIL =
  "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: the tests must pass | EXPECTED: npm test exit 0 | OBSERVED: npm test exit code 1";

/** Writes out.txt, claims success, and on each repair prompt writes it again or only repeats the claim. */
class RepairProvider implements ModelProvider {
  readonly id = "fixture-contract";
  readonly supports = ["text"] as const;
  checks = 0;
  private writtenAfter = -1;

  constructor(
    private readonly repairs: "none" | "writes",
    private readonly passesAt = Number.POSITIVE_INFINITY,
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === CHECKER_ID) {
      const probed = request.messages.some((message) => message.role === "tool");
      if (!probed && this.checks + 1 >= this.passesAt) {
        // A pass counts only after the checker looked at the workspace.
        return {
          content: "",
          toolCalls: [{ id: "probe-1", name: "verify_read_file", arguments: { path: "out.txt" } }],
        };
      }
      this.checks += 1;
      return {
        content:
          this.checks >= this.passesAt ? "CONTRACT_VERDICT: PASS\nVERIFIED: npm test exit 0" : FAIL,
      };
    }
    if (!request.tools.some((tool) => tool.name === "file_write"))
      return { content: "Done, all tests pass." };
    if (this.writtenAfter < 0 || (this.repairs === "writes" && this.writtenAfter < this.checks)) {
      this.writtenAfter = this.checks;
      const args = { path: "out.txt", content: `check ${this.checks}\n` };
      return {
        content: "",
        toolCalls: [{ id: `write-${this.checks}`, name: "file_write", arguments: args }],
      };
    }
    return { content: "Done, all tests pass." };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "") yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function run(provider: ModelProvider, flags: readonly string[] = []) {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const chunks: string[] = [];
  const code = await chatCommand(
    [
      "--yolo",
      "--trust-directory",
      "trusted",
      "--verify-tree",
      "deep",
      ...flags,
      "write out.txt so that the tests pass",
    ],
    {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      isTty: false,
      color: false,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_NO_UPDATE_CHECK: "1",
      },
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider,
    },
  );
  expect(existsSync(path.join(workspace, "out.txt")), chunks.join("")).toBe(true);
  return {
    code,
    text: chunks.join(""),
    file: readFileSync(path.join(workspace, "out.txt"), "utf8"),
  };
}

describe("a one-shot whose deep verification fails", () => {
  it("prints what failed and exits 1", async () => {
    const provider = new RepairProvider("none");
    const result = await run(provider);
    expect(provider.checks).toBe(2);
    expect(result.text).toContain("Deep verification failed: the work does not meet the request.");
    expect(result.text).toContain("OBSERVED: npm test exit code 1");
    expect(result.text).not.toContain("not checked again");
    expect(result.code).toBe(1);
  }, 60_000);

  it("checks the last repair too, and exits 0 when it passes", async () => {
    const provider = new RepairProvider("writes", 3);
    const result = await run(provider);
    expect([provider.checks, result.file]).toEqual([3, "check 2\n"]);
    expect(result.text).not.toContain("Deep verification failed");
    expect(result.code, result.text).toBe(0);
  }, 60_000);

  it("exits 1 when the last repair fails its check", async () => {
    const provider = new RepairProvider("writes");
    const result = await run(provider);
    expect([provider.checks, result.code]).toEqual([3, 1]);
    expect(result.text).toContain("Deep verification failed");
  }, 60_000);

  it("carries the failure in the --json record and the event stream", async () => {
    const record = await run(new RepairProvider("none"), ["--json"]);
    expect(record.code).toBe(1);
    const turn = record.text
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .find((line) => line.turn === 1);
    expect(turn.contractVerification).toMatchObject({ verdict: "failed", workedSinceCheck: false });
    expect(turn.contractVerification.counterexamples[0]).toContain("npm test exit code 1");

    const events = await run(new RepairProvider("none"), ["--json", "--events"]);
    expect(events.code).toBe(1);
    const finished = events.text
      .split("\n")
      .filter((line) => line.includes("run.finished"))
      .map((line) => JSON.parse(line));
    expect(finished).toHaveLength(1);
    expect(JSON.stringify(finished[0])).toContain("Deep verification failed");
    expect(JSON.stringify(finished[0])).toContain('"status":"failed"');
  }, 60_000);
});
