// Deterministic runtime evidence for `VerifyGatePolicy.readOnlyCall`: a call the policy calls read-only (such as
// `git status` after the tests passed) neither arms the gate again nor interrupts a check running beside it, while a
// real change after the check still does. A fake policy, a scripted provider and fixture tools only.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type JsonObject,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
  type ToolDefinition,
  type VerifyGateReport,
} from "./index.js";

const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({
  id,
  name,
  arguments: args,
});
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name,
  description: "Fixture",
  inputSchema: { type: "object" },
  execute,
  annotations: { approval: { mode: "never" } },
});
const shell = (command: string, id = command): ToolCall => toolCall("shell", { command }, id);

async function run(
  script: readonly ModelResponse[],
  policy: Record<string, unknown>,
): Promise<VerifyGateReport | undefined> {
  const requests: ModelRequest[] = [];
  const tools = new ToolRegistry({ validateInput: true });
  tools.register(tool("file_write", () => ({ written: true })));
  tools.register(tool("shell", () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" })));
  const provider = {
    id: "gate-read-only-script",
    supports: ["text"] as const,
    async generate(request: ModelRequest) {
      requests.push({ ...request, messages: [...request.messages] });
      return script[Math.min(requests.length - 1, script.length - 1)]!;
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    trace: new InMemoryTraceSink(),
    maxTurns: 16,
  });
  const spec: AgentSpec = {
    id: "gate-read-only",
    name: "Gate",
    instructions: "Do the task",
    model: provider.id,
    tools: ["file_write", "shell"],
    sandbox: { mode: "none" },
  };
  const output = await runtime.run(
    spec,
    { input: "Do the task", sessionId: "gate-read-only" },
    { verifyGate: policy as never },
  );
  return output.verifyGate;
}

const command = (call: ToolCall): unknown => (call.arguments as JsonObject).command;
const base = {
  invokesEntryPoint: (call: ToolCall) => command(call) === "check",
  testsRan: () => true,
  entryPointsFound: () => true,
  graderPathsAbsent: () => true,
};
const readOnly = { ...base, readOnlyCall: (call: ToolCall) => command(call) === "git status" };
const done: ModelResponse = { content: "Done." };

describe("VerifyGatePolicy.readOnlyCall", () => {
  it("a read-only call after a passing check does not send the finish back", async () => {
    const script = [
      turn(toolCall("file_write")),
      turn(shell("check")),
      turn(shell("git status")),
      done,
    ];
    expect(await run(script, readOnly)).toMatchObject({
      nudges: 0,
      qualifyingChecks: 1,
      overridden: 0,
    });
  });

  it("without the hook the same read arms the gate again", async () => {
    const script = [
      turn(toolCall("file_write")),
      turn(shell("check")),
      turn(shell("git status")),
      done,
    ];
    expect(await run(script, base)).toMatchObject({ nudges: 1, qualifyingChecks: 1 });
  });

  it("a read-only call in the same turn as the check does not interrupt it", async () => {
    const script = [turn(toolCall("file_write")), turn(shell("check"), shell("git status")), done];
    expect(await run(script, readOnly)).toMatchObject({ nudges: 0, qualifyingChecks: 1 });
  });

  it("a change after the check still sends the finish back", async () => {
    const script = [
      turn(toolCall("file_write")),
      turn(shell("check")),
      turn(shell("git status")),
      turn(toolCall("file_write", {}, "w2")),
      done,
    ];
    expect(await run(script, readOnly)).toMatchObject({ nudges: 1 });
  });

  it("a hook that throws or answers anything but true keeps the call a possible change", async () => {
    const script = [
      turn(toolCall("file_write")),
      turn(shell("check")),
      turn(shell("git status")),
      done,
    ];
    expect(
      await run(script, {
        ...base,
        readOnlyCall: () => {
          throw new Error("hook failed");
        },
      }),
    ).toMatchObject({ nudges: 1 });
    expect(await run(script, { ...base, readOnlyCall: () => 1 })).toMatchObject({ nudges: 1 });
  });

  it("a hook that is not a function is a TypeError before any model call", async () => {
    await expect(run([done], { ...base, readOnlyCall: "yes" })).rejects.toThrow(TypeError);
  });
});
