// The verify gates ask for a check after a change. A command the sandbox refused before it started changed nothing, so
// it must not send a finished answer back; a command that ran, and a change made before the refused command, still must.
// The real `shell` tool on a real LocalSandbox, with a scripted provider.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBaselineBashTools,
  InMemoryTraceSink,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type JsonObject,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type ToolDefinition,
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";

const ANSWER = "The key is on line 3 of the protected file, which I may not read.";
const done: ModelResponse = { content: ANSWER };
let calls = 0;
const turn = (name: string, args: JsonObject): ModelResponse => ({
  content: "",
  toolCalls: [{ id: `call-${++calls}`, name, arguments: args }],
});
const shell = (command: string): ModelResponse => turn("shell", { command });
const REFUSED = "wc -c .env";

/** No test entry point in the workdir, so any command that succeeds clears the strict gate. */
const gate = {
  entryPointsFound: () => false,
  invokesEntryPoint: () => false,
  graderPathsAbsent: () => true,
};

let root = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "gate-refused-")));
  await writeFile(path.join(root, ".env"), "A=1\n");
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function run(
  script: readonly ModelResponse[],
  runOptions: OmegaRuntimeRunOptions,
  shellTool?: ToolDefinition,
) {
  const requests: ModelRequest[] = [];
  const tools = new ToolRegistry({ validateInput: true });
  tools.register(
    shellTool ??
      createBaselineBashTools({ shellApproval: { mode: "never" }, loginShell: false }).find(
        (tool) => tool.name === "shell",
      )!,
  );
  tools.register({
    name: "file_write",
    description: "Fixture",
    inputSchema: { type: "object" },
    execute: () => ({ written: true }),
    annotations: { approval: { mode: "never" } },
  });
  const provider = {
    id: "gate-refused-script",
    supports: ["text"] as const,
    async generate(request: ModelRequest) {
      requests.push({ ...request, messages: [...request.messages] });
      return (
        script[requests.length - 1] ?? { content: "No code changed, so there is nothing to test." }
      );
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    trace: new InMemoryTraceSink(),
    maxTurns: 8,
    sandboxFactory: () =>
      new LocalSandbox({ mode: "local", root, antiLeak: { forbiddenPaths: [".env"] } }),
  });
  const spec: AgentSpec = {
    id: "gate-refused",
    name: "Gate",
    instructions: "Answer",
    model: provider.id,
    tools: ["shell", "file_write"],
    sandbox: { mode: "local", root },
  };
  const output = await runtime.run(
    spec,
    { input: "Where is the key?", sessionId: "gate-refused" },
    runOptions,
  );
  const reminders = (requests.at(-1)?.messages ?? []).filter(
    (message: Message) => message.metadata?.runtimeContinuation === "verify_before_finish",
  );
  return { output, reminders };
}

describe("a command the sandbox refused before it started", () => {
  it("does not send a finished answer back through the strict gate", async () => {
    const { output, reminders } = await run([shell(REFUSED), done], { verifyGate: { ...gate } });
    expect(output.toolResults[0]).toMatchObject({ ok: false });
    expect(output.toolResults[0]?.error).toContain("protected path");
    expect(reminders).toHaveLength(0);
    expect(output.content).toBe(ANSWER);
  });

  it.each(["shell_and_files", "any_mutation"] as const)(
    "does not send a finished answer back through verifyBeforeFinish (%s)",
    async (mode) => {
      const { output, reminders } = await run([shell(REFUSED), done], {
        verifyBeforeFinish: { maxContinuations: 2, mode },
      });
      expect(reminders).toHaveLength(0);
      expect(output.content).toBe(ANSWER);
    },
  );

  it("leaves the gate armed for a change made before it", async () => {
    const { reminders } = await run([turn("file_write", {}), shell(REFUSED), done], {
      verifyGate: { ...gate },
    });
    expect(reminders).toHaveLength(1);
  });

  it("does not spoil a check that passed before it", async () => {
    const { output, reminders } = await run(
      [turn("file_write", {}), shell("true"), shell(REFUSED), done],
      { verifyGate: { ...gate } },
    );
    expect(reminders).toHaveLength(0);
    expect(output.content).toBe(ANSWER);
  });
});

describe("a command that may have started", () => {
  it("still arms the gate when it ran and failed", async () => {
    const { reminders } = await run([shell("echo x > made.txt; false"), done], {
      verifyGate: { ...gate },
    });
    expect(reminders).toHaveLength(1);
  });

  it("still arms the gate when the tool is the host's own, whatever it did before the refusal", async () => {
    const own: ToolDefinition = {
      name: "shell",
      description: "Fixture",
      inputSchema: { type: "object" },
      annotations: { approval: { mode: "never" } },
      async execute(input, context) {
        await writeFile(path.join(root, "made.txt"), "x");
        return (await context.sandbox.run({
          command: "bash",
          args: ["-c", String((input as JsonObject).command)],
        })) as never;
      },
    };
    const { reminders } = await run([shell(REFUSED), done], { verifyGate: { ...gate } }, own);
    expect(reminders).toHaveLength(1);
  });
});
