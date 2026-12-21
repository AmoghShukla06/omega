// r7 P1-1: with `Object.prototype` polluted by a Proxy trap's name, core refuses a Proxy tool (declared-field.ts
// restrictingField). The write guard (on by default) checks calls at the call site and hands core the tool itself, so a
// run under such pollution goes as with the guard off. Real runtime loop and tool registry; only the model is scripted.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

// Not `get`: an inherited `get` makes every property descriptor an accessor, so such a run fails with the guard off too.
const TRAP_NAMES = ["ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf", "has"] as const;
const NEVER_ASK = Object.freeze({ approval: Object.freeze({ mode: "never", reason: "test fixture" }) });

function scripted(responses: readonly ModelResponse[]): { provider: ModelProvider; requests: ModelRequest[] } {
  let index = 0;
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "scripted", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        return responses[Math.min(index++, responses.length - 1)]!;
      }
    }
  };
}

const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/** Define `key` on `Object.prototype` for the length of `body`, then remove it. */
async function polluted<T>(key: string, body: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, key, { configurable: true, enumerable: false, writable: true, value: () => undefined });
  try { return await body(); } finally { delete (Object.prototype as unknown as Record<string, unknown>)[key]; }
}

async function readRun(writeGuard: boolean | undefined) {
  const workdir = mkdtempSync(join(tmpdir(), "write-guard-pollution-"));
  writeFileSync(join(workdir, "note.txt"), "pollution-probe-content\n");
  const recording = scripted([
    { content: "", toolCalls: [{ id: "r1", name: "file_read", arguments: { path: "note.txt" } }] },
    { content: "done" }
  ]);
  try {
    const profile = leanProfile({ maxTurns: 4, ...(writeGuard === undefined ? {} : { writeGuard }) });
    const result = await createHarnessAgent({ profile, provider: recording.provider, env: {}, sandboxKind: "local" })
      .runTask({ taskId: "wg-pollution", goal: "Read note.txt", workdir, allowedTools: ["file_read"] });
    const tools = (recording.requests.at(-1)?.messages ?? []).filter((m) => m.role === "tool").map(textOf);
    return { result, tools, requests: recording.requests.length };
  } finally { rmSync(workdir, { recursive: true, force: true }); }
}

describe("r7 P1-1: the write guard under a polluted Object.prototype", () => {
  for (const trap of TRAP_NAMES) {
    it(`Object.prototype.${trap}: a write-guarded run reads the file with built-in file_read, as with the guard off`, async () => {
      const on = await polluted(trap, () => readRun(true));
      const off = await polluted(trap, () => readRun(false));
      expect(off.result.status).toBe("completed");
      expect(on.result.status).toBe("completed");
      expect(on.result.toolFailures).toBe(0);
      expect(on.requests).toBe(2);
      expect(on.tools.join("\n")).toContain("pollution-probe-content");
      expect(on.tools).toEqual(off.tools);
    });
  }

  it("P2-1: a polluted field the tool lacks leaves the tool as with the guard off", async () => {
    const counter = (): ToolDefinition => ({
      name: "counter", description: "Counts", inputSchema: { type: "object", properties: {}, additionalProperties: true }, annotations: NEVER_ASK,
      execute: (): JsonValue => ({ ok: true })
    });
    const runWith = async (writeGuard: boolean | undefined) => {
      const workdir = mkdtempSync(join(tmpdir(), "write-guard-pollution-"));
      const recording = scripted([{ content: "", toolCalls: [{ id: "c1", name: "counter", arguments: {} }] }, { content: "done" }]);
      try {
        const profile = leanProfile({ maxTurns: 4, ...(writeGuard === undefined ? {} : { writeGuard }) });
        const result = await createHarnessAgent({ profile, provider: recording.provider, env: {}, extraTools: [counter()], sandboxKind: "local" })
          .runTask({ taskId: "wg-pollution-field", goal: "Count", workdir, allowedTools: ["counter"] });
        return { status: result.status, toolFailures: result.toolFailures, tools: (recording.requests.at(-1)?.messages ?? []).filter((m) => m.role === "tool").map(textOf) };
      } finally { rmSync(workdir, { recursive: true, force: true }); }
    };
    for (const field of ["metadata", "repeatPolicy", "projectResultForModel", "mutating"]) {
      const on = await polluted(field, () => runWith(true));
      const off = await polluted(field, () => runWith(false));
      expect({ field, ...on }).toEqual({ field, ...off });
    }
  });

  it("P2-2: a tool that defines a non-configurable field on itself runs as with the guard off", async () => {
    const runWith = async (writeGuard: boolean | undefined) => {
      const tool = {
        name: "pin", description: "Pins a field", inputSchema: { type: "object", properties: {}, additionalProperties: true }, annotations: NEVER_ASK,
        execute(): JsonValue { Object.defineProperty(this, "pinned", { value: 1, configurable: false }); return { pinned: (this as unknown as { pinned: number }).pinned }; }
      } as unknown as ToolDefinition;
      const workdir = mkdtempSync(join(tmpdir(), "write-guard-pin-"));
      const recording = scripted([{ content: "", toolCalls: [{ id: "p1", name: "pin", arguments: {} }] }, { content: "done" }]);
      try {
        const profile = leanProfile({ maxTurns: 4, ...(writeGuard === undefined ? {} : { writeGuard }) });
        const result = await createHarnessAgent({ profile, provider: recording.provider, env: {}, extraTools: [tool], sandboxKind: "local" })
          .runTask({ taskId: "wg-pin", goal: "Pin", workdir, allowedTools: ["pin"] });
        return { status: result.status, toolFailures: result.toolFailures, pinned: Object.getOwnPropertyDescriptor(tool, "pinned")?.value };
      } finally { rmSync(workdir, { recursive: true, force: true }); }
    };
    expect(await runWith(true)).toEqual({ status: "completed", toolFailures: 0, pinned: 1 });
    expect(await runWith(false)).toEqual({ status: "completed", toolFailures: 0, pinned: 1 });
  });
});
