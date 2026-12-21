import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AnthropicMessagesProvider } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";

type Body = { system?: unknown; tools?: { name: string }[]; messages: unknown[] };
// Cache markers move by design; every other byte of the earlier prefix, including content shape, must repeat.
const json = (value: unknown): string => JSON.stringify(value, (key, item: unknown) => key === "cache_control" ? undefined : item) ?? "<missing>";
function field(a: unknown, b: unknown, path: string): string {
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (json(left[key]) !== json(right[key])) return field(left[key], right[key], `${path}.${key}`);
    }
    return `${path} (key order/container type)`;
  }
  return path;
}
function compare(a: unknown, b: unknown, segment: string, problems: string[]): void {
  const before = Buffer.from(json(a)), after = Buffer.from(json(b));
  if (before.equals(after)) return;
  let offset = 0;
  while (offset < Math.min(before.length, after.length) && before[offset] === after[offset]) offset += 1;
  problems.push(`${field(a, b, segment)}: first differing UTF-8 byte ${offset}; before(hex)=${before.subarray(offset, offset + 24).toString("hex") || "<EOF>"}; after(hex)=${after.subarray(offset, offset + 24).toString("hex") || "<EOF>"}`);
}

it("keeps every serialized system/tools/earlier-message shape across three default harness turns, cache markers aside", async () => {
  const root = mkdtempSync(join(tmpdir(), "serializer-prefix-"));
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("Unexpected network access"); });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  try {
    const wire: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const raw = String(init?.body), body = JSON.parse(raw) as Body;
      const main = body.tools?.some((tool) => tool.name === "file_read") === true;
      if (main) wire.push(raw); // Immutable JSON at the real adapter's HTTP boundary, not ModelRequest.
      const turn = wire.length;
      const content = main && turn <= 2 ? [
        { type: "thinking", thinking: `Read note ${turn}.`, signature: `signature-${turn}` },
        { type: "tool_use", id: `call_${turn}`, name: "file_read", input: { path: `note-${turn}.txt` } }
      ] : [{ type: "text", text: main ? "Read both notes." : "VERDICT: CORRECT" }];
      return new Response(JSON.stringify({ id: `reply_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5",
        content, stop_reason: main && turn <= 2 ? "tool_use" : "end_turn", usage: { input_tokens: 100, output_tokens: 20 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const inner = new AnthropicMessagesProvider({
      id: "anthropic:claude-opus-5-5", model: "claude-opus-5-5", authMode: "apiKey",
      token: () => "offline-test-token", thinkingEffort: "high", fetch: fetchImpl
    });
    const provider = new Proxy(inner, { // Hide streaming only; retain own keepsTurnHints and other route capabilities.
      get(target, key) { const value = Reflect.get(target, key, target); return key === "stream" ? undefined : typeof value === "function" ? value.bind(target) : value; },
      has(target, key) { return key !== "stream" && Reflect.has(target, key); }
    });
    const result = await createHarnessAgent({ provider, env: {}, sandboxKind: "local" }).runTask({
      taskId: "serializer-prefix", goal: "Read note-1.txt and note-2.txt, then confirm both were read.", workdir: root,
      seedFiles: [1, 2].map((turn) => ({ path: `note-${turn}.txt`, contents: `note ${turn}` }))
    });
    expect(network).not.toHaveBeenCalled();
    expect(result, result.error).toMatchObject({ status: "completed", turns: 3, toolCalls: 2, toolFailures: 0 });
    expect(wire).toHaveLength(3);
    const requests = wire.map((raw) => JSON.parse(raw) as Body), problems: string[] = [];
    for (let i = 1; i < requests.length; i += 1) {
      const before = requests[i - 1]!, after = requests[i]!, pair = `turn ${i} -> ${i + 1}`;
      expect(json(after.messages)).toContain(`"tool_use_id":"call_${i}"`);
      compare(before.system, after.system, `${pair} system`, problems);
      compare(before.tools, after.tools, `${pair} tools`, problems);
      before.messages.forEach((message, k) => compare(message, after.messages[k], `${pair} message index ${k}`, problems));
    }
    // Only cache_control is ignored: no string/block equivalence, first-pair skip, or system-growth exemption.
    expect(problems, problems.join("\n")).toEqual([]);
  } finally {
    network.mockRestore();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
