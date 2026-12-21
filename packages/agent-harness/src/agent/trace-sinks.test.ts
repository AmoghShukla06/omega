// Real harness composition, runtime and sandbox; only the model provider is scripted.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as core from "@omega/core";
import type { ModelProvider, ModelResponse, TraceEvent, TraceEventDetail, TraceSink } from "@omega/core";
import { createHarnessAgent, type CreateHarnessAgentOptions } from "./create-harness-agent.js";
import type { AgentTaskResult } from "./contract.js";
import { leanProfile } from "./profiles.js";

const TOOL_CONTENT = "Inspecting the trace-sink fixture directory.";
const ANSWER = "The trace-sink fixture directory is empty.";

function scriptedProvider(): ModelProvider {
  const responses: readonly ModelResponse[] = [
    {
      content: TOOL_CONTENT,
      toolCalls: [{ id: "list-once", name: "file_list", arguments: { path: "." } }]
    },
    { content: ANSWER }
  ];
  let call = 0;
  return {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      return responses[Math.min(call++, responses.length - 1)]!;
    }
  };
}

function expectCompleted(result: AgentTaskResult): void {
  expect(result).toMatchObject({
    status: "completed",
    output: ANSWER,
    turns: 2,
    toolCalls: 1,
    toolsUsed: ["file_list"],
    toolFailures: 0,
    artifacts: []
  });
  expect(result.error).toBeUndefined();
}

function expectRunEvents(events: readonly TraceEvent[]): void {
  const lifecycle = new Set([
    "run.started", "model.requested", "model.responded", "tool.started", "tool.finished", "run.finished"
  ]);
  expect(events.filter((event) => lifecycle.has(event.kind)).map((event) => event.kind)).toEqual([
    "run.started",
    "model.requested",
    "model.responded",
    "tool.started",
    "tool.finished",
    "model.requested",
    "model.responded",
    "run.finished"
  ]);
}

describe("createHarnessAgent trace sinks", () => {
  let root: string;
  let workdir: string;
  let traceFile: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "harness-trace-sinks-"));
    workdir = mkdtempSync(join(root, "work-"));
    traceFile = join(root, ".omega", "trace.jsonl");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(options: Pick<CreateHarnessAgentOptions, "traceSinks"> = {}, withTraceFile = false) {
    return createHarnessAgent({ profile: leanProfile(), provider: scriptedProvider(), ...options, sandboxKind: "local" }).runTask({
      taskId: "trace-sinks",
      goal: "List the directory, then report that it is empty.",
      workdir,
      ...(withTraceFile ? { metadata: { traceFile } } : {})
    });
  }

  it("sends every event to each extra sink alongside the JSONL file", async () => {
    const events: TraceEvent[] = [];
    const asyncEvents: TraceEvent[] = [];
    const traceSinks: readonly TraceSink[] = Object.freeze([
      { record(event: TraceEvent): void { events.push(event); } },
      {
        async record(event: TraceEvent): Promise<void> {
          await new Promise<void>((resolve) => setImmediate(resolve));
          asyncEvents.push(event);
        }
      }
    ]);

    expectCompleted(await run({ traceSinks }, true));
    expectRunEvents(events);
    expect(readFileSync(traceFile, "utf8")).toBe(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    expect(asyncEvents).toEqual(events);
    events.forEach((event, index) => expect(asyncEvents[index]).toBe(event));
    expect(traceSinks).toHaveLength(2);
  });

  it("sends every event to an extra sink without a traceFile", async () => {
    const events: TraceEvent[] = [];
    const sink: TraceSink = {
      async record(event) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        events.push(event);
      }
    };

    expectCompleted(await run({ traceSinks: [sink] }));
    expectRunEvents(events);
    expect(existsSync(traceFile)).toBe(false);
  });

  it.each([
    { label: "with a traceFile", withTraceFile: true },
    { label: "without a traceFile", withTraceFile: false }
  ])("exposes assistant response details $label through the public core API", async ({ withTraceFile }) => {
    // Namespace access keeps the missing public exports a named RED test, not a collection error.
    const unregister = core.registerTraceEventDetailConsumer();
    try {
      const details: (TraceEventDetail | undefined)[] = [];
      const sink: TraceSink = {
        record(event) {
          if (event.kind === "model.responded") details.push(core.traceEventDetail(event));
        }
      };

      expectCompleted(await run({ traceSinks: [sink] }, withTraceFile));
      expect(details.map((detail) => detail?.response?.content)).toEqual([TOOL_CONTENT, ANSWER]);
      expect(details[0]?.response?.toolCalls).toEqual([
        { id: "list-once", name: "file_list", arguments: { path: "." } }
      ]);
      if (withTraceFile) {
        const serialized = readFileSync(traceFile, "utf8");
        expect(serialized).not.toContain(TOOL_CONTENT);
        expect(serialized).not.toContain(ANSWER);
      }
    } finally {
      unregister();
    }
  });

  it.each([
    { label: "omitted traceSinks and no traceFile", options: {}, withTraceFile: false },
    { label: "omitted traceSinks and a traceFile", options: {}, withTraceFile: true },
    { label: "empty traceSinks and no traceFile", options: { traceSinks: [] }, withTraceFile: false },
    { label: "empty traceSinks and a traceFile", options: { traceSinks: [] }, withTraceFile: true }
  ])("preserves the run with $label", async ({ options, withTraceFile }) => {
    expectCompleted(await run(options, withTraceFile));
    expect(existsSync(traceFile)).toBe(withTraceFile);
    if (withTraceFile) {
      const events = readFileSync(traceFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as TraceEvent);
      expectRunEvents(events);
    }
  });
});
