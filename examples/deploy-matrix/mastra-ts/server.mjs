import { createServer } from "node:http";
import { createOpenAI } from "@ai-sdk/openai";
import { Agent } from "@mastra/core/agent";

const FRAMEWORK = "mastra";
const STARTER_ID = "mastra-ts";
const SYSTEM_PROMPT =
  "You are a Mastra TypeScript starter agent responding concisely via /studio/v1.";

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

async function runMastraAgent(messages) {
  const apiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment.",
    );
  }
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/u, "");
  const model = (process.env.OPENAI_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";

  const openai = createOpenAI({
    apiKey,
    baseURL: baseUrl,
  });
  const starterAgent = new Agent({
    id: "mastra-starter-agent",
    name: "mastra-starter-agent",
    instructions: SYSTEM_PROMPT,
    model: openai.chat(model),
  });

  const result = await starterAgent.generate(messages);
  const text = typeof result?.text === "string" ? result.text : "";
  if (text.length === 0) {
    throw new Error("Mastra Agent.generate returned empty text.");
  }
  const usage = result?.usage ?? {};
  const promptTokens = Number(usage.inputTokens ?? usage.promptTokens ?? 0);
  const completionTokens = Number(usage.outputTokens ?? usage.completionTokens ?? 0);
  const totalTokens = Number(usage.totalTokens ?? promptTokens + completionTokens);

  return {
    text,
    framework: FRAMEWORK,
    starter: STARTER_ID,
    runtime: "@mastra/core",
    agentName: starterAgent.name,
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
    const messages = [];
    for (const turn of Array.isArray(run.history) ? run.history : []) {
      messages.push({
        role: turn?.role === "assistant" ? "assistant" : "user",
        content: extractText(turn?.content),
      });
    }
    messages.push({ role: "user", content: extractText(run.input) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    try {
      const output = await runMastraAgent(messages);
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
