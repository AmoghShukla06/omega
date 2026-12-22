// What onToolResult returns reaches the next request: an added message, or a final-answer turn with
// tool calls turned off.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool,
  type RuntimeToolResultHandler
} from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./tool-result-hook.ts";
import { main as noKey } from "./tool-result-hook-no-key.ts";

const search = replyExchange(MODELS.openai, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "search_flights", arguments: { from: "LIS", to: "PDL" } }]
});

test("a returned message is added after the tool result, and the model answers from it", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        search,
        replyExchange(
          MODELS.openai,
          { id: "02", text: "No direct flights; try Terceira (TER)." },
          { toolResultIncludes: ['"flights":0'], userIncludes: ["Suggest a nearby airport"] }
        )
      ]
    },
    () => main("note")
  );
  assert.equal(result.content, "No direct flights; try Terceira (TER).");
  const second = requests[1]!.view;
  assert.deepEqual(second.messages.map((message) => message.role), ["user", "user"]);
  assert.equal(second.messages[1]!.text, "No flights found. Suggest a nearby airport instead.");
  assert.equal(requests[1]!.body.tool_choice, undefined);
});

test("finalize turns tool calls off on the next request and asks for the answer", async () => {
  const { result, requests } = await withReplay(
    { exchanges: [search, replyExchange(MODELS.openai, { id: "02", text: "No flights found for tomorrow." })] },
    () => main("finalize")
  );
  assert.equal(result.content, "No flights found for tomorrow.");
  assert.equal(requests[1]!.body.tool_choice, "none");
  const added = requests[1]!.view.messages.filter((message) => message.role === "developer");
  assert.equal(added.length, 1, "the notice is one developer message on this route");
  assert.match(added[0]!.text, /^\[FINAL RESPONSE REQUIRED\]/);
  assert.equal(requests[1]!.view.system, "Find flights for the user.");
  assert.equal(result.toolResults.length, 1);
});

test("{ action: \"continue\", messages } adds every message and leaves the tool loop running", async () => {
  const handler: RuntimeToolResultHandler = () => ({
    action: "continue",
    messages: [
      { role: "user", content: "No flights found." },
      { role: "user", content: "Suggest a nearby airport instead." }
    ],
    reason: "empty search"
  });
  const run = async () => {
    const provider = createProviderFromModel("openai:gpt-4o-mini");
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry({ validateInput: true }).register(
        tool({
          name: "search_flights",
          description: "Search flights between two airports.",
          inputSchema: { from: "string", to: "string" },
          execute: ({ from, to }: { from: string; to: string }) => ({ from, to, flights: 0 })
        })
      )
    });
    return runtime.run(
      { id: "travel", name: "Travel desk", instructions: "Find flights.", model: provider.id, tools: ["search_flights"] },
      { input: "Flights from LIS to PDL tomorrow?" },
      { onToolResult: handler }
    );
  };
  const { result, requests } = await withReplay(
    { exchanges: [search, replyExchange(MODELS.openai, { id: "02", text: "Try Terceira (TER)." })] },
    run
  );
  assert.equal(result.content, "Try Terceira (TER).");
  assert.deepEqual(requests[1]!.view.messages.slice(1).map((m) => m.text), [
    "No flights found.",
    "Suggest a nearby airport instead."
  ]);
  assert.equal(requests[1]!.body.tool_choice, undefined, "continue does not end the tool loop");
});

test("the no-key runner prints what the second request carried", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "note: request 2 tool_choice not set",
    'note: request 2 adds user "No flights found. Suggest a nearby airport instead."',
    'finalize: request 2 tool_choice "none"',
    "finalize: request 2 adds a developer message: [FINAL RESPONSE REQUIRED]"
  ]);
});
