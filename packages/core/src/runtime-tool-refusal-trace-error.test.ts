import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "./index.js";

// A refused call (a misnamed tool, a misnamed argument) is answered without running a tool body. The model reads
// the refusal; the `tool.finished` event must carry the same text, or every trace, `--events` stream and ATIF
// trajectory shows the call as a failure with an empty observation.

class OneCallProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(
    readonly id: string,
    private readonly call: { name: string; arguments: Record<string, unknown> },
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    if (this.requests.length === 1)
      return { content: "Working.", toolCalls: [{ id: "call-1", ...this.call }] };
    return { content: "Done." };
  }
}

const shellTool = defineTool({
  name: "shell",
  description: "Runs a command.",
  inputSchema: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
    additionalProperties: false,
  },
  execute() {
    throw new Error("the body must not run");
  },
});

async function refusedCall(
  call: { name: string; arguments: Record<string, unknown> },
  tools?: string[],
) {
  const provider = new OneCallProvider("refusal-probe", call);
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(shellTool),
    trace,
  });
  const agent: AgentSpec = {
    id: "agent_refusal",
    name: "Refusal",
    instructions: "Probe.",
    model: "refusal-probe",
    sandbox: { mode: "none" },
    ...(tools ? { tools } : {}),
  };
  await runtime.run(agent, { input: "go" });
  const finished = trace.events.filter((event) => event.kind === "tool.finished");
  const toolMessage = (provider.requests[1]?.messages ?? []).find(
    (message: Message) => message.role === "tool",
  );
  return { finished, modelRead: String(toolMessage?.content ?? "") };
}

describe("a refused tool call keeps its error on the trace", () => {
  it("records the unknown-tool error the model reads", async () => {
    const { finished, modelRead } = await refusedCall({
      name: "flee_edit_file",
      arguments: { path: "a.ts" },
    });
    expect(modelRead).toContain("Unknown tool: flee_edit_file");
    expect(finished).toHaveLength(1);
    expect(finished[0]!.data).toMatchObject({ ok: false, error: "Unknown tool: flee_edit_file" });
  });

  it("records the argument error, naming the expected and the stray field", async () => {
    const { finished, modelRead } = await refusedCall({
      name: "shell",
      arguments: { command_utf8: "ls" },
    });
    const error = String(finished[0]!.data.error ?? "");
    expect(error).toContain("Invalid input for shell");
    expect(error).toContain("command");
    expect(error).toContain("command_utf8");
    expect(modelRead).toContain(JSON.stringify(error).slice(1, -1));
  });

  it("records the refusal for a name outside the agent's tool list", async () => {
    const { finished, modelRead } = await refusedCall({ name: "flee_edit_file", arguments: {} }, [
      "shell",
    ]);
    expect(finished[0]!.data).toMatchObject({ ok: false, runtimeToolDenied: true });
    expect(String(finished[0]!.data.error)).toContain("tool 'flee_edit_file' is not permitted");
    expect(modelRead).toContain("tool 'flee_edit_file' is not permitted");
  });
});
