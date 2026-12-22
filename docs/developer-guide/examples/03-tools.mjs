import { createOmega, InMemoryMemoryStore } from "@omega/core";

const addTool = {
  name: "add",
  description: "Add two numbers.",
  inputSchema: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
    additionalProperties: false
  },
  async execute({ a, b }) { return { sum: a + b }; }
};

// 3 · Tools — capability, and the receipt it leaves.
//   node docs/developer-guide/examples/03-tools.mjs
// (Lines 3-13 above are included by docs/public-docs/components/tools.md; keep them where they are.)
import { strict as assert } from "node:assert";

class ScriptedProvider {
  id = "scripted";
  supports = ["text"];
  async generate(request) {
    // request.messages is the full transcript. A tool-role message means our tool already ran.
    const answered = request.messages.some((m) => m.role === "tool");
    if (!answered) {
      return { content: "", toolCalls: [{ id: "c1", name: "add", arguments: { a: 2, b: 3 } }] };
    }
    return { content: "2 + 3 = 5" };
  }
}

// The app holds the implementation; the agent's `tools` list is what this agent may call.
const agent = { id: "calc", name: "calc", instructions: "Do arithmetic.", model: "scripted", tools: ["add"] };
const app = createOmega({
  providers: [new ScriptedProvider()], memory: new InMemoryMemoryStore(),
  tools: [addTool], agents: [agent], defaultAgent: "calc"
});

const out = await app.runtime.run(agent, { input: "what is 2 + 3?" });
console.log("content:", out.content);
for (const r of out.toolResults) {
  console.log(`tool ${r.name} ok=${r.ok} ->`, JSON.stringify(r.content));
}
assert.deepEqual(out.toolResults.map((r) => [r.name, r.ok, r.content]), [["add", true, { sum: 5 }]]);

// A tool that throws: the run survives, the failure is a receipt.
const boom = {
  name: "boom", description: "Always fails.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute() { throw new Error("upstream is down"); }
};
class CallBoom extends ScriptedProvider {
  async generate(request) {
    const answered = request.messages.some((m) => m.role === "tool");
    return answered ? { content: "I could not do that." }
                    : { content: "", toolCalls: [{ id: "c2", name: "boom", arguments: {} }] };
  }
}
const agent2 = { id: "b", name: "b", instructions: "x", model: "scripted", tools: ["boom"] };
const app2 = createOmega({
  providers: [new CallBoom()], memory: new InMemoryMemoryStore(),
  tools: [boom], agents: [agent2], defaultAgent: "b"
});
const out2 = await app2.runtime.run(agent2, { input: "go" });
console.log("failing tool ->", JSON.stringify(out2.toolResults));
console.log("run still returned:", JSON.stringify(out2.content));
assert.equal(out2.toolResults[0].ok, false);
assert.equal(out2.toolResults[0].content, null);
assert.equal(out2.toolResults[0].error, "upstream is down");
assert.equal(typeof out2.toolResults[0].metadata.durationMs, "number");

// Registered is not permitted: a tool the app has but the agent does not list is refused at call time.
class CallUnlisted extends ScriptedProvider {
  async generate(request) {
    const answered = request.messages.some((m) => m.role === "tool");
    return answered ? { content: "done" } : { content: "", toolCalls: [{ id: "c3", name: "boom", arguments: {} }] };
  }
}
const app3 = createOmega({ providers: [new CallUnlisted()], tools: [addTool, boom], agents: [agent] });
const out3 = await app3.runtime.run(agent, { input: "call boom" });
assert.equal(out3.toolResults[0].ok, false);
assert.equal(out3.toolResults[0].metadata.runtimeToolDenied, true);
console.log("unlisted tool ->", out3.toolResults[0].error);

// The field is `inputSchema`. A tool written with `parameters` is refused when the app is built,
// before any run starts (packages/core/src/tools.ts:539-547).
let refused;
try {
  createOmega({
    providers: [new ScriptedProvider()],
    tools: [{ name: "multiply", description: "Multiply.", parameters: { type: "object", properties: {} }, execute: () => 0 }],
    agents: [agent]
  });
} catch (error) {
  refused = error;
}
assert.ok(refused instanceof Error, "a parameters-only tool must be refused at construction");
console.log("parameters, not inputSchema ->", refused.message);
