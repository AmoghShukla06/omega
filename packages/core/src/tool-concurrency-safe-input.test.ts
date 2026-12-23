import { describe, expect, it } from "vitest";
import {
  agent,
  createBaselineBashTools,
  createCorePersonalTools,
  createOmega,
  OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY,
  tool,
  type JsonObject,
  type ModelProvider,
  type ToolAnnotations,
  type ToolCall,
  type ToolDefinition,
} from "./index.js";

// `isConcurrencySafe(input)` decides, per call, whether a call may join a parallel batch. Each tool below logs when a
// call starts and ends; a gate holds every started call until the batch the test expects is full, then releases it,
// and releases anyway after a short wait so a wrong plan fails an assertion instead of hanging the test.

type Plan = readonly (readonly number[])[];

function scheduler(expected: Plan) {
  const log: string[] = [];
  const sizes = expected.map((batch) => batch.length);
  let batch = 0;
  let waiting: Array<() => void> = [];
  const release = (): void => {
    const window = waiting;
    waiting = [];
    batch += 1;
    for (const resolve of window) resolve();
  };
  const run = async (index: number): Promise<void> => {
    log.push(`start:${index}`);
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (waiting.length >= (sizes[batch] ?? 1)) release();
      else
        setTimeout(() => {
          if (waiting.includes(resolve)) release();
        }, 300);
    });
    log.push(`end:${index}`);
  };
  return { log, run };
}

/** The batches the calls ran in, read off the log: a batch ends when no call is running. */
function batchesOf(log: readonly string[]): number[][] {
  const batches: number[][] = [];
  let current: number[] = [];
  let active = 0;
  for (const entry of log) {
    const [kind, index] = entry.split(":") as [string, string];
    if (kind === "start") {
      current.push(Number(index));
      active += 1;
    } else {
      active -= 1;
      if (active === 0) {
        batches.push(current);
        current = [];
      }
    }
  }
  return batches;
}

function scripted(calls: readonly ToolCall[]): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      return request.messages.some((message) => message.role === "tool")
        ? { content: "done" }
        : { content: "", toolCalls: [...calls] };
    },
  };
}

interface ProbeOptions {
  readonly name?: string;
  readonly annotations?: ToolAnnotations;
  readonly isConcurrencySafe?: unknown;
}

function probe(run: (index: number) => Promise<void>, options: ProbeOptions = {}): ToolDefinition {
  const definition = tool({
    name: options.name ?? "lookup",
    description: "Read one item.",
    inputSchema: {
      type: "object",
      properties: { index: { type: "number" }, cursor: { type: "string" } },
      required: ["index"],
    },
    annotations: options.annotations ?? { readOnly: true },
    async execute(input: JsonObject) {
      const index = input.index as number;
      await run(index);
      return { index };
    },
  });
  return options.isConcurrencySafe === undefined
    ? definition
    : ({ ...definition, isConcurrencySafe: options.isConcurrencySafe } as ToolDefinition);
}

function calls(name: string, inputs: readonly JsonObject[]): ToolCall[] {
  return inputs.map((input, index) => ({
    id: `call-${index}`,
    name,
    arguments: { index, ...input },
  }));
}

async function plan(
  expected: Plan,
  make: (run: (index: number) => Promise<void>) => ToolDefinition,
  inputs: readonly JsonObject[],
  extra: {
    readonly toolConcurrency?: number;
    readonly approveTool?: () => { approved: boolean };
  } = {},
) {
  const { log, run } = scheduler(expected);
  const lookup = make(run);
  const app = createOmega({
    autoTracing: false,
    providers: [scripted(calls(lookup.name, inputs))],
    agents: [
      agent({
        id: "reader",
        name: "Reader",
        instructions: "Read.",
        model: "scripted",
        tools: [lookup],
      }),
    ],
    toolConcurrency: extra.toolConcurrency ?? 4,
    ...(extra.approveTool !== undefined ? { approveTool: extra.approveTool } : {}),
  });
  const output = await app.run("go");
  return { output, log, batches: batchesOf(log) };
}

const five = [{}, {}, { cursor: "c1" }, {}, {}];

describe("isConcurrencySafe(input) in the batch planner", () => {
  it("leaves the plan as it was when the tool has no check", async () => {
    const readOnly = await plan([[0, 1, 2, 3]], (run) => probe(run), [{}, {}, {}, {}]);
    expect(readOnly.batches).toEqual([[0, 1, 2, 3]]);
    const writes = await plan([[0], [1], [2]], (run) => probe(run, { annotations: {} }), [
      {},
      {},
      {},
    ]);
    expect(writes.batches).toEqual([[0], [1], [2]]);
  });

  it("makes a call whose input it refuses a barrier, in order, and returns results in input order", async () => {
    const seen: JsonObject[] = [];
    const { output, batches } = await plan(
      [[0, 1], [2], [3, 4]],
      (run) =>
        probe(run, {
          isConcurrencySafe: (input: JsonObject) => {
            seen.push(input);
            return input.cursor === undefined;
          },
        }),
      five,
    );
    expect(batches).toEqual([[0, 1], [2], [3, 4]]);
    expect(seen.map((input) => input.index)).toEqual([0, 1, 2, 3, 4]); // asked once per call, with the model's arguments
    expect(output.toolResults.map((result) => [result.id, result.ok, result.content])).toEqual(
      [0, 1, 2, 3, 4].map((index) => [`call-${index}`, true, { index }]),
    );
  });

  it("serializes a read-only tool that answers false", async () => {
    const { batches } = await plan(
      [[0], [1], [2]],
      (run) => probe(run, { isConcurrencySafe: () => false }),
      [{}, {}, {}],
    );
    expect(batches).toEqual([[0], [1], [2]]);
  });

  it("lets a tool that is not read-only fan out when it answers true", async () => {
    const { batches } = await plan(
      [[0, 1, 2]],
      (run) => probe(run, { annotations: {}, isConcurrencySafe: () => true }),
      [{}, {}, {}],
    );
    expect(batches).toEqual([[0, 1, 2]]);
  });

  describe("fails closed to a barrier", () => {
    const cases: Array<[string, unknown]> = [
      [
        "a throw",
        () => {
          throw new Error("cannot tell");
        },
      ],
      ["a truthy value that is not true", () => "yes"],
      ["a promise", () => Promise.resolve(true)],
      ["a rejected promise", () => Promise.reject(new Error("later"))],
      ["a check that is not a function", true],
    ];
    it.each(cases)("on %s", async (_label, check) => {
      const { batches, output } = await plan(
        [[0], [1], [2]],
        (run) => probe(run, { isConcurrencySafe: check }),
        [{}, {}, {}],
      );
      expect(batches).toEqual([[0], [1], [2]]);
      expect(output.toolResults.every((result) => result.ok)).toBe(true);
    });

    it("on arguments that did not parse, without asking the check", async () => {
      let asked = 0;
      const { log, run } = scheduler([[1, 2]]);
      const lookup = probe(run, {
        isConcurrencySafe: () => {
          asked += 1;
          return true;
        },
      });
      const toolCalls: ToolCall[] = [
        { id: "call-0", name: "lookup", arguments: {}, argumentsError: "not a JSON object" },
        { id: "call-1", name: "lookup", arguments: { index: 1 } },
        { id: "call-2", name: "lookup", arguments: { index: 2 } },
      ];
      const app = createOmega({
        autoTracing: false,
        toolConcurrency: 4,
        providers: [scripted(toolCalls)],
        agents: [
          agent({
            id: "reader",
            name: "Reader",
            instructions: "Read.",
            model: "scripted",
            tools: [lookup],
          }),
        ],
      });
      const output = await app.run("go");
      expect(asked).toBe(2);
      expect(output.toolResults.map((result) => result.ok)).toEqual([false, true, true]);
      expect(batchesOf(log)).toEqual([[1, 2]]);
    });
  });

  describe("an answer of true lifts readOnly and nothing else", () => {
    it("keeps a call that needs approval a barrier", async () => {
      const { batches } = await plan(
        [[0], [1]],
        (run) =>
          probe(run, {
            annotations: { readOnly: true, approval: { mode: "always", reason: "check" } },
            isConcurrencySafe: () => true,
          }),
        [{}, {}],
        { approveTool: () => ({ approved: true }) },
      );
      expect(batches).toEqual([[0], [1]]);
    });

    it("keeps a repeatPolicy tool a barrier", async () => {
      const { batches } = await plan(
        [[0], [1]],
        (run) =>
          probe(run, {
            annotations: { readOnly: true, repeatPolicy: "reuse-until-mutation" },
            isConcurrencySafe: () => true,
          }),
        [{}, {}],
      );
      expect(batches).toEqual([[0], [1]]);
    });

    it("keeps a tool marked serial a barrier", async () => {
      const { batches } = await plan(
        [[0], [1]],
        (run) =>
          probe(run, {
            annotations: {
              readOnly: true,
              metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: "serial" },
            },
            isConcurrencySafe: () => true,
          }),
        [{}, {}],
      );
      expect(batches).toEqual([[0], [1]]);
    });
  });

  it("is not asked at concurrency 1, where every call runs alone", async () => {
    let asked = 0;
    const { batches } = await plan(
      [[0], [1], [2]],
      (run) =>
        probe(run, {
          isConcurrencySafe: () => {
            asked += 1;
            return true;
          },
        }),
      [{}, {}, {}],
      { toolConcurrency: 1 },
    );
    expect(batches).toEqual([[0], [1], [2]]);
    expect(asked).toBe(0);
  });

  it("is asked once per call however often the dispatcher plans it", async () => {
    const answers = [true, false, true, true];
    let asked = 0;
    // An unstable check: it would flip if asked twice. The plan follows its first answer for each call.
    const { batches } = await plan(
      [[0], [1], [2, 3]],
      (run) =>
        probe(run, {
          isConcurrencySafe: (input: JsonObject) => {
            asked += 1;
            const answer = answers[input.index as number]!;
            answers[input.index as number] = !answer;
            return answer;
          },
        }),
      [{}, {}, {}, {}],
    );
    expect(batches).toEqual([[0], [1], [2, 3]]);
    expect(asked).toBe(4);
  });
});

describe("built-in tools' isConcurrencySafe", () => {
  it("never lets shell run beside a sibling, as before", () => {
    const shell = createBaselineBashTools().find((candidate) => candidate.name === "shell")!;
    expect(shell.annotations?.readOnly).not.toBe(true); // serial before the check, too
    expect(shell.isConcurrencySafe?.({ command: "ls" })).toBe(false);
    expect(shell.isConcurrencySafe?.({ command: "rm -rf build" })).toBe(false);
  });

  it("keeps the check on shell under a permission controller", () => {
    const controller = { check: () => ({ allowed: true }) } as unknown as NonNullable<
      Parameters<typeof createBaselineBashTools>[0]
    >["permissionController"];
    const shell = createBaselineBashTools({ permissionController: controller }).find(
      (candidate) => candidate.name === "shell",
    )!;
    expect(shell.isConcurrencySafe?.({ command: "ls" })).toBe(false);
  });

  it("lets file_read calls run together, as before", () => {
    const fileRead = createCorePersonalTools().find((candidate) => candidate.name === "file_read")!;
    expect(fileRead.annotations?.readOnly).toBe(true); // parallel before the check, too
    expect(fileRead.isConcurrencySafe?.({ path: "a.txt" })).toBe(true);
  });
});
