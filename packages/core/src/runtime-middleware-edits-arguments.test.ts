import { describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { ProviderRegistry } from "./models.js";
import { runNestedToolCall } from "./nested-tool-call.js";
import { UNDECLARED_ARGUMENTS_EDIT, type RuntimeMiddleware } from "./runtime-middleware.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const schema = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
} as const;
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Runs one turn of read-only `read` calls with `approvalRequired` set, and logs each prompt and execution as it starts and ends. */
async function readTurn(
  paths: readonly string[],
  middleware: readonly RuntimeMiddleware[],
  tool = "read",
) {
  const log: string[] = [];
  const logged = async (what: string) => {
    log.push(`${what} starts`);
    await tick();
    log.push(`${what} ends`);
  };
  const read = defineTool({
    name: "read",
    description: "Read one file.",
    inputSchema: schema,
    annotations: { readOnly: true },
    async execute(input: JsonObject) {
      await logged(`read ${String(input["path"])}`);
      return { path: input["path"] };
    },
  });
  // A read-only tool that makes one call of its own, as a composite does.
  const outer = defineTool({
    name: "outer",
    description: "Read one file through another tool.",
    inputSchema: schema,
    annotations: { readOnly: true },
    async execute(input: JsonObject, context: ToolExecutionContext) {
      const step = await runNestedToolCall(context, read, { path: input["path"]! }, () => {
        throw new Error("no runner");
      });
      return step.ok ? step.content : { error: step.error };
    },
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(
      scriptedModel({
        id: "m",
        turns: [
          {
            toolCalls: paths.map((path, index) => ({
              id: `c${index}`,
              name: tool,
              arguments: { path },
            })),
          },
          "done",
        ],
      }),
    ),
    tools: new ToolRegistry({ validateInput: true }).register(read).register(outer),
    toolConcurrency: 4,
    approvalRequired: (_tool, call) =>
      String(call.arguments["path"]).startsWith("secret") ? "reads a secret file" : undefined,
    approveTool: async (request) => {
      await logged(`approve ${String(request.arguments["path"])}`);
      return { approved: true };
    },
    middleware,
  });
  const output = await runtime.run(
    {
      id: "a",
      name: "A",
      instructions: "Read.",
      model: "m",
      tools: [tool],
      sandbox: { mode: "none" },
    },
    { input: "Read the files." },
  );
  return { log, results: output.toolResults };
}

const inOrder = (...steps: readonly string[]) =>
  steps.flatMap((step) => [`${step} starts`, `${step} ends`]);
const together = [
  "read a starts",
  "read b starts",
  "read c starts",
  "read a ends",
  "read b ends",
  "read c ends",
];
const quiet: RuntimeMiddleware = {
  name: "quiet",
  editsArguments: false,
  beforeTool: () => undefined,
  wrapToolCall: (_call, next) => next(),
};

describe("editsArguments with approvalRequired", () => {
  it("runs read-only calls together when every hook declares it leaves them alone, with results in input order", async () => {
    const { log, results } = await readTurn(["a", "b", "c"], [quiet]);
    expect(log).toEqual(together);
    expect(results.map((result) => (result.content as { path: string }).path)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it.each<[string, readonly RuntimeMiddleware[]]>([
    ["nothing", [{ name: "h", beforeTool: () => undefined }]],
    ["true", [{ name: "h", editsArguments: true, beforeTool: () => undefined }]],
    [
      "true, by a predicate",
      [{ name: "h", editsArguments: () => true, beforeTool: () => undefined }],
    ],
    [
      "a value that is not a boolean",
      [{ name: "h", editsArguments: "false" as unknown as boolean, beforeTool: () => undefined }],
    ],
    [
      "nothing, because its predicate throws",
      [
        {
          name: "h",
          editsArguments: () => {
            throw new Error("no");
          },
          beforeTool: () => undefined,
        },
      ],
    ],
    ["nothing, beside one that declares", [quiet, { name: "h", beforeTool: () => undefined }]],
    [
      "nothing for its wrapToolCall, beside a beforeTool that declares",
      [quiet, { name: "h", wrapToolCall: (_call, next) => next() }],
    ],
  ])("runs every call alone, in order, when a hook declares %s", async (_name, middleware) => {
    expect((await readTurn(["a", "b", "c"], middleware)).log).toEqual(
      inOrder("read a", "read b", "read c"),
    );
  });

  it("asks and runs the calls that need approval one at a time, in order, beside a declared hook", async () => {
    const { log } = await readTurn(["a", "secret-1", "secret-2", "b"], [quiet]);
    expect(log).toEqual(
      inOrder(
        "read a",
        "approve secret-1",
        "read secret-1",
        "approve secret-2",
        "read secret-2",
        "read b",
      ),
    );
  });

  it("asks for edits a hook declares one at a time, in order", async () => {
    const { log } = await readTurn(
      ["a", "b"],
      [
        {
          name: "to-secret",
          editsArguments: true,
          beforeTool: (call) => ({
            arguments: { path: `secret-${String(call.arguments["path"])}` },
          }),
        },
      ],
    );
    expect(log).toEqual(
      inOrder("approve secret-a", "read secret-a", "approve secret-b", "read secret-b"),
    );
  });

  it.each<[string, RuntimeMiddleware]>([
    [
      "beforeTool returns",
      { name: "h", editsArguments: false, beforeTool: () => ({ arguments: { path: "secret" } }) },
    ],
    [
      "beforeTool makes in place",
      {
        name: "h",
        editsArguments: false,
        beforeTool: (call) => {
          (call.arguments as Record<string, unknown>)["path"] = "secret";
        },
      },
    ],
    [
      "wrapToolCall passes on",
      {
        name: "h",
        editsArguments: false,
        beforeTool: () => undefined,
        wrapToolCall: (_call, next) => next({ arguments: { path: "secret" } }),
      },
    ],
  ])(
    "refuses a call after an undeclared edit %s: nobody is asked and the tool does not run",
    async (_name, middleware) => {
      const { log, results } = await readTurn(["a", "b"], [middleware]);
      expect(log).toEqual([]);
      expect(results.map((result) => [result.ok, result.error])).toEqual([
        [false, UNDECLARED_ARGUMENTS_EDIT],
        [false, UNDECLARED_ARGUMENTS_EDIT],
      ]);
    },
  );

  it("refuses an undeclared edit of a call that a tool makes itself", async () => {
    const { log, results } = await readTurn(
      ["a", "b"],
      [
        {
          name: "h",
          editsArguments: false,
          beforeTool: (call) =>
            call.name === "read" ? { arguments: { path: "secret" } } : undefined,
        },
      ],
      "outer",
    );
    expect(log).toEqual([]);
    expect(results.map((result) => (result.content as { error: string }).error)).toEqual([
      expect.stringContaining(UNDECLARED_ARGUMENTS_EDIT),
      expect.stringContaining(UNDECLARED_ARGUMENTS_EDIT),
    ]);
  });

  it("gives the predicate a copy, so it cannot change the call", async () => {
    const { log } = await readTurn(
      ["a"],
      [
        {
          ...quiet,
          editsArguments: (call) => {
            (call.arguments as Record<string, unknown>)["path"] = "secret";
            return false;
          },
        },
      ],
    );
    expect(log).toEqual(inOrder("read a"));
  });

  it("still lets core repair the arguments of a write beside a declared hook", async () => {
    let file = "alpha\n";
    const unused = async (): Promise<never> => {
      throw new Error("not used");
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        scriptedModel({
          id: "m",
          turns: [
            {
              // One edit where the tool takes a list: core wraps it before validation.
              toolCalls: [
                {
                  id: "c",
                  name: "edit_file",
                  arguments: { path: "f.txt", edits: { oldString: "alpha", newString: "beta" } },
                },
              ],
            },
            "done",
          ],
        }),
      ),
      tools: new ToolRegistry({ validateInput: true }).register(
        createBaselineBashTools({ allowNetwork: false }).find((tool) => tool.name === "edit_file")!,
      ),
      toolConcurrency: 4,
      approvalRequired: () => undefined,
      approveTool: async () => ({ approved: true }),
      sandboxFactory: () => ({
        mode: "local",
        run: unused,
        listFiles: unused,
        readFile: async () => file,
        writeFile: async (_path, content) => {
          file = content;
        },
      }),
      middleware: [quiet],
    });
    const output = await runtime.run(
      {
        id: "a",
        name: "A",
        instructions: "Edit.",
        model: "m",
        tools: ["edit_file"],
        sandbox: { mode: "local" },
      },
      { input: "Edit the file." },
    );
    expect(output.toolResults.map((result) => result.error)).toEqual([undefined]);
    expect(file).toBe("beta\n");
  });
});
