/**
 * Cookbook 04: an agent on any OpenAI-compatible endpoint.
 *
 * Ollama, LM Studio, vLLM, llama.cpp's server, LiteLLM, internal gateways and many hosted vendors serve
 * the OpenAI Chat Completions API. One provider covers all of them: chatCompletionsModel({ baseUrl,
 * model, apiKey? }) from @future-agi/omega-core. `ollama:<model>` is Ollama's native /api/chat (not this /v1 route); `lmstudio:` is LM Studio's default address only.
 *
 * Keyless by default: the recipe starts a scripted OpenAI-compatible server on 127.0.0.1 and points
 * the provider at it, so every request goes over real HTTP. To use your own server, set
 * OMEGA_MODEL_BASE_URL and OMEGA_MODEL (plus OMEGA_MODEL_API_KEY if it needs a key). With
 * OMEGA_LIVE_MODEL=<vendor>:<model> it runs on that model, capped at three calls.
 *
 *     node examples/cookbook/04-openai-compatible-endpoint/index.mjs
 *     OMEGA_MODEL_BASE_URL=http://127.0.0.1:11434/v1 OMEGA_MODEL=llama3.2 node examples/cookbook/04-openai-compatible-endpoint/index.mjs
 */
import { chatCompletionsModel, runAgent, tool } from "@future-agi/omega-core";
import { createOmegaChatModelProvider } from "@future-agi/omega-model-chat-provider";
import { isMain } from "../_shared/fixtures.mjs";
import { createLiveModel, liveModelName, liveModelSpec, startFakeOpenAIServer, withCallBudget } from "@future-agi/omega-core/testing";

// 1. The tool the agent calls. Nothing here depends on which server answers.
const ORDERS = { "A-1001": { status: "shipped", eta: "2026-09-26" }, "A-1002": { status: "processing", eta: "2026-09-30" } };

export const getOrderStatus = tool({
  name: "get_order_status",
  description: "Status and expected delivery date of one order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }) => ({ orderId, ...(ORDERS[orderId] ?? { status: "unknown", eta: null }) })
});

// 2. The provider. `baseUrl` is the server's OpenAI-style root (it usually ends in /v1); the provider
//    POSTs to `${baseUrl}/chat/completions`. `model` is sent as the request's `model` field. `apiKey`
//    becomes `Authorization: Bearer …`; leave it out for a local server and no auth header is sent.
//    `id` is the name agents use in `model`.
export function endpointModel({ baseUrl, model, apiKey, id = "my-endpoint" }) {
  return chatCompletionsModel({ id, baseUrl, model, ...(apiKey ? { apiKey } : {}) });
}

// 3. The keyless stand-in: an OpenAI-compatible server on 127.0.0.1 that answers in script order.
//    Turn 1 asks for the tool; turn 2 answers from the tool result the provider sent back.
export const SERVER_TURNS = [
  {
    toolCalls: [{ id: "call_1", name: "get_order_status", arguments: { orderId: "A-1001" } }],
    usage: { inputTokens: 96, outputTokens: 18 }
  },
  (body) => {
    const order = JSON.parse(body.messages.at(-1).content);
    return {
      content: `Order ${order.orderId} has ${order.status} and should arrive by ${order.eta}.`,
      usage: { inputTokens: 141, outputTokens: 21 }
    };
  }
];

// 4. Pick the endpoint: your live model when live, your server when OMEGA_MODEL_BASE_URL is set,
//    otherwise the scripted server. Live runs pass maxTurns: 1: two model calls, three at most.
export async function openEndpoint(env = process.env) {
  const live = liveModelSpec();
  if (live !== undefined) {
    return { model: withCallBudget(createLiveModel(live), { maxCalls: 3 }), where: `${liveModelName()} (live)`, runOptions: { maxTurns: 1 }, close: async () => {} };
  }
  if (env.OMEGA_MODEL_BASE_URL) {
    if (!env.OMEGA_MODEL) throw new Error("Set OMEGA_MODEL to a model your server serves, for example llama3.2.");
    const model = endpointModel({ baseUrl: env.OMEGA_MODEL_BASE_URL, model: env.OMEGA_MODEL, apiKey: env.OMEGA_MODEL_API_KEY });
    return { model, where: env.OMEGA_MODEL_BASE_URL, runOptions: {}, close: async () => {} };
  }
  const server = await startFakeOpenAIServer({ turns: SERVER_TURNS });
  const model = endpointModel({ baseUrl: server.baseUrl, model: "llama3.2" });
  return { model, where: `${server.baseUrl} (scripted server)`, server, runOptions: {}, close: server.close };
}

// 5. The agent. Its `model` is the provider's id; runAgent routes it to that provider.
export async function runOrderAgent({ model, question = "Where is order A-1001?", ...runOptions }) {
  return runAgent(
    {
      name: "Order status",
      instructions: "Answer questions about orders. Call get_order_status for the order, then reply in one sentence.",
      model: model.id,
      tools: [getOrderStatus]
    },
    question,
    { providers: [model], ...runOptions }
  );
}

// 6. The same endpoint through the @future-agi/omega-model-chat-provider package. It wraps the same core provider
//    and adds a descriptor (provider kind, model, credential reference) for conformance kits and
//    `omega model` tooling. Every chatCompletionsModel option reaches the request, including
//    a per-request `token()` for rotating credentials and `streamOptions: null` for strict servers.
export function packagedEndpointModel({ baseUrl, model, token }) {
  return createOmegaChatModelProvider({
    id: "my-endpoint",
    baseUrl,
    model,
    token,
    credentialRef: "MY_ENDPOINT_TOKEN",
    streamOptions: null
  });
}

if (isMain(import.meta.url)) {
  const endpoint = await openEndpoint();
  try {
    const result = await runOrderAgent({ model: endpoint.model, ...endpoint.runOptions });
    console.log("endpoint:", endpoint.where);
    console.log("answer:", result.content);
    for (const call of result.toolResults) {
      console.log(`tool ${call.name} ok=${call.ok} ->`, JSON.stringify(call.content));
    }
    console.log("usage:", JSON.stringify(result.usage ?? null));
    for (const request of endpoint.server?.requests ?? []) {
      const auth = request.headers.authorization ? "bearer" : "none";
      console.log(`wire: ${request.method} ${request.path} model=${request.body.model} stream=${request.body.stream === true} auth=${auth}`);
    }
  } finally {
    await endpoint.close();
  }
}
