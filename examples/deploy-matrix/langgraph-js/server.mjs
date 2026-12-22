import { createServer } from "node:http";
import { AIMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";

const FRAMEWORK = "langgraph-js";
const STARTER_ID = "langgraph-js";
const SYSTEM_PROMPT = "You are a LangGraph.js starter agent responding concisely via /studio/v1.";

function extractText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (Array.isArray(value.messages) && value.messages.length > 0) {
      const last = value.messages[value.messages.length - 1];
      if (last && typeof last === "object" && typeof last.content === "string") return last.content;
    }
    if (typeof value.message === "string") return value.message;
  }
  return JSON.stringify(value ?? "");
}

const GraphState = Annotation.Root({
  messages: Annotation({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
});

async function invokeLangGraphJs(run) {
  const apiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment.",
    );
  }
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/u, "");
  const model = (process.env.OPENAI_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";

  const llm = new ChatOpenAI({
    model,
    apiKey,
    maxRetries: 0,
    configuration: {
      baseURL: baseUrl,
    },
  });

  const graph = new StateGraph(GraphState)
    .addNode("call_model", async (state) => {
      const reply = await llm.invoke(state.messages);
      return { messages: [reply] };
    })
    .addEdge(START, "call_model")
    .addEdge("call_model", END)
    .compile();

  const messages = [new SystemMessage(SYSTEM_PROMPT)];
  for (const turn of Array.isArray(run.history) ? run.history : []) {
    const content = extractText(turn?.content);
    if (turn?.role === "assistant") {
      messages.push(new AIMessage(content));
    } else {
      messages.push(new HumanMessage(content));
    }
  }
  messages.push(new HumanMessage(extractText(run.input)));

  const resultState = await graph.invoke({ messages });
  const reply = resultState.messages[resultState.messages.length - 1];
  const text =
    typeof reply?.content === "string" ? reply.content : JSON.stringify(reply?.content ?? "");
  if (text.length === 0) {
    throw new Error("LangGraph.js ChatOpenAI node returned empty content.");
  }
  const usage = reply?.usage_metadata ?? {};
  const promptTokens = Number(usage.input_tokens ?? 0);
  const completionTokens = Number(usage.output_tokens ?? 0);
  const totalTokens = Number(usage.total_tokens ?? promptTokens + completionTokens);

  return {
    text,
    framework: FRAMEWORK,
    starter: STARTER_ID,
    runtime: "@langchain/langgraph",
    node: "call_model",
    model,
    modelCalls: 1,
    providerEndpoint: `${baseUrl}/chat/completions`,
    usage: {
      modelCalls: 1,
      promptTokens,
      completionTokens,
      totalTokens,
    },
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw.length > 0 ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

const token = process.env.OMEGA_BRIDGE_TOKEN ?? "";
const port = Number(process.env.OMEGA_BRIDGE_PORT ?? 0);

const server = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    writeJson(res, 401, {});
    return;
  }
  if (req.method === "GET" && req.url === "/omega-bridge/v1/health") {
    writeJson(res, 200, {});
    return;
  }
  if (req.method === "GET" && req.url === "/omega-bridge/v1/describe") {
    writeJson(res, 200, {
      protocol: "omega-bridge/1",
      agent: { language: "node", version: process.versions.node },
      entries: [
        {
          id: "agent",
          framework: FRAMEWORK,
          state: "replay",
          streams: ["message"],
        },
      ],
    });
    return;
  }
  if (req.method === "POST" && req.url === "/omega-bridge/v1/runs") {
    const run = await readJsonBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    try {
      const output = await invokeLangGraphJs(run);
      res.write(`event: message\ndata: ${JSON.stringify({ text: output.text })}\n\n`);
      res.write(`event: final\ndata: ${JSON.stringify({ output })}\n\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.write(`event: error\ndata: ${JSON.stringify({ message })}\n\n`);
    }
    res.end();
    return;
  }
  if (req.method === "POST") {
    writeJson(res, 200, {});
    return;
  }
  writeJson(res, 404, {});
});

process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
server.listen(port, "127.0.0.1");
