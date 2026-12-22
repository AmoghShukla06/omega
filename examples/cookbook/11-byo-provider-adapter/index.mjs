/**
 * Cookbook 11: bring your own model provider. Wrap a model API that Omega has no provider for, run an
 * agent on it, and certify it with the model-provider conformance kit.
 *
 * The API here is a stand-in in-house inference service (inference-service.mjs) with its own JSON
 * wire: turns instead of messages, functions instead of tools, token counts under different names.
 * The adapter translates Omega's ModelRequest to that wire and the reply back to a ModelResponse,
 * declares what it enforces so it works under a hard spend budget, and the conformance kit checks it
 * end to end with a one-time challenge phrase.
 *
 * Keyless by default: the service's brain is a scripted model. With OMEGA_LIVE_MODEL set the brain is
 * the model it names, and the recipe makes one model call, the conformance smoke (it skips the agent
 * run, whose tool round trip would need two more calls).
 *
 *     node examples/cookbook/11-byo-provider-adapter/index.mjs
 */
import { estimateSerializedInputTokensUpperBound, runAgent, tool } from "@future-agi/omega-core";
import {
  createOmegaModelProviderAdapter,
  runOmegaModelProviderConformanceKit
} from "@future-agi/omega-model-provider-adapter";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted } from "@future-agi/omega-core/testing";
import { startInferenceService } from "./inference-service.mjs";

// 1. Omega -> wire. System messages become `system`, the rest become turns. An assistant turn carries
//    its tool calls and each tool result names the call it answers, so a multi-turn tool exchange
//    replays intact. toolChoice and maxOutputTokens map to function_mode and max_new_tokens.
export function toWireRequest(request, model) {
  if (typeof request.toolChoice === "object") {
    throw new Error("The in-house service does not support named toolChoice.");
  }
  const system = request.messages.filter((message) => message.role === "system").map((message) => textOf(message.content));
  const turns = request.messages.flatMap((message) => {
    if (message.role === "user") return [{ speaker: "user", text: textOf(message.content) }];
    if (message.role === "assistant") {
      const calls = (message.toolCalls ?? []).map((call) => ({ call_id: call.id, fn: call.name, args: call.arguments }));
      return [{ speaker: "model", text: textOf(message.content), calls }];
    }
    if (message.role === "tool") return [{ speaker: "function", call_id: message.toolCallId, fn: message.name, text: textOf(message.content) }];
    return [];
  });
  return {
    model,
    system: system.join("\n\n"),
    turns,
    functions: request.tools.map((schema) => ({ fn: schema.name, doc: schema.description, params: schema.inputSchema })),
    function_mode: { none: "off", required: "must" }[request.toolChoice] ?? "auto",
    ...(request.maxOutputTokens !== undefined ? { max_new_tokens: request.maxOutputTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {})
  };
}

// 2. Wire -> Omega. Text becomes `content`, each call becomes a ToolCall, and the token counts become
//    `usage`, which runAgent sums over the run and a spend budget settles against.
export function fromWireResponse(body) {
  const output = body.output ?? {};
  const prompt = body.tokens?.prompt ?? 0;
  const generated = body.tokens?.generated ?? 0;
  return {
    content: output.text ?? "",
    toolCalls: (output.calls ?? []).map((call) => ({ id: call.call_id, name: call.fn, arguments: call.args ?? {} })),
    usage: { inputTokens: prompt, outputTokens: generated, totalTokens: prompt + generated },
    raw: { stop: body.stop }
  };
}

function textOf(content) {
  if (typeof content === "string") return content;
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

// 3. The adapter. `generate` does the HTTP call; the rest describes the provider. `id` is what agents
//    name as their `model`. The descriptor fields (providerKind ... adapterFamily) land in the
//    conformance evidence. honorsMaxOutputTokens, hardBudget and billing are promises a hard spend
//    budget checks before every call: make them only when they are true of your service.
export const WIRE_FRAMING_TOKENS = 256; // the service's own prompt-template overhead, as an upper bound

export function createInHouseProvider({ baseUrl, apiKey, model = "support-7b", fetch: fetchImpl = globalThis.fetch }) {
  if (!baseUrl) throw new Error("createInHouseProvider: pass baseUrl, your service's /v1 URL.");
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/generate`;
  return createOmegaModelProviderAdapter({
    id: `inhouse:${model}`,
    supports: ["text"],
    providerKind: "inhouse-generate",
    providerModel: model,
    credentialRef: "INHOUSE_API_KEY",
    packageId: "@example/omega-inhouse-provider",
    adapterFamily: "inhouse-generate",
    honorsMaxOutputTokens: true, // toWireRequest always sends max_new_tokens, and the service enforces it
    hardBudget: {
      estimateInputTokens: (request) => estimateSerializedInputTokensUpperBound(toWireRequest(request, model), WIRE_FRAMING_TOKENS)
    },
    billing: "paid",
    async generate({ request }) {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(toWireRequest(request, model)),
        signal: request.signal
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(`In-house service returned HTTP ${response.status}: ${body.error?.message ?? "no error message"}`);
      }
      return fromWireResponse(body);
    }
  });
}

// 4. An agent on the new provider: one tool, `model: provider.id`. Nothing here knows about the wire.
const ORDERS = {
  "A-1042": { orderId: "A-1042", status: "shipped", carrier: "DHL", tracking: "DHL-7731", shippedOn: "2026-09-20" }
};

export const getOrder = tool({
  name: "get_order",
  description: "Look up one order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }) => ORDERS[orderId] ?? { orderId, status: "not_found" }
});

export async function runOrderAgent({ provider, question = "Where is my order A-1042?", ...runOptions }) {
  return runAgent(
    {
      name: "Order desk",
      instructions: "Answer order questions. Call get_order first, then answer in one sentence.",
      model: provider.id,
      tools: [getOrder]
    },
    question,
    { providers: [provider], ...runOptions }
  );
}

// 5. The service's brain. Keyless it plays three turns: the agent's tool call, the agent's answer
//    (built from the tool result it was sent), and the conformance smoke, where it repeats the phrase
//    it was asked for. Live, your model does all of that itself, capped at the one call the kit makes.
export const BRAIN_TURNS = [
  {
    content: "",
    toolCalls: [{ id: "call_order", name: "get_order", arguments: { orderId: "A-1042" } }],
    usage: { inputTokens: 212, outputTokens: 18, totalTokens: 230 }
  },
  (request) => {
    const [order] = lastToolOutputs(request);
    const { orderId, status, shippedOn, carrier, tracking } = order.output;
    return {
      content: `Order ${orderId} ${status} on ${shippedOn} with ${carrier}, tracking ${tracking}.`,
      usage: { inputTokens: 268, outputTokens: 21, totalTokens: 289 }
    };
  },
  (request) => {
    const prompt = request.messages.findLast((message) => message.role === "user").content;
    return { content: prompt.replace(/^Reply with exactly: /, "") };
  }
];

export function createBrain({ turns = BRAIN_TURNS } = {}) {
  return liveOrScripted({ scripted: { id: "scripted-inhouse-brain", turns }, maxCalls: 1 });
}

// 6. Certify it. The kit sends one smoke request with a fresh challenge phrase, then grades five gates.
//    `live` is your declaration that a real model answered; the kit takes it on trust. `ready` needs
//    every gate passed, so a run with live: false ends "warning", not ready. redactionSecrets lists the
//    values that must never appear in the evidence: a hit fails the no_secret_values gate and is redacted.
export async function certifyProvider({ provider, apiKey, live = false, requireLive = false }) {
  return runOmegaModelProviderConformanceKit({
    provider,
    live,
    requireLive,
    requiredModalities: ["text"],
    redactionSecrets: [apiKey]
  });
}

if (isMain(import.meta.url)) {
  const apiKey = "sk-inhouse-local-demo"; // the stand-in service's key; a real deployment reads INHOUSE_API_KEY
  const service = await startInferenceService({ brain: createBrain(), apiKey });
  try {
    const provider = createInHouseProvider({ baseUrl: service.baseUrl, apiKey });
    if (isLive()) {
      console.log("agent: skipped in live mode (its tool round trip needs two more model calls; run keyless to see it)");
    } else {
      const result = await runOrderAgent({ provider });
      console.log("answer:", result.content);
      for (const call of result.toolResults) console.log(`tool ${call.name} ok=${call.ok} ->`, JSON.stringify(call.content));
      console.log("usage:", JSON.stringify(result.usage ?? null));
      console.log(`wire: ${service.requests.length} requests to POST /v1/generate`);
    }
    const kit = await certifyProvider({ provider, apiKey, live: isLive() });
    console.log(`kit: ${kit.status}, ready=${kit.ready}`);
    for (const gate of kit.report.gates) console.log(`  ${gate.id}: ${gate.status}`);
    if (kit.status === "failed") process.exitCode = 1;
  } finally {
    await service.close();
  }
}
