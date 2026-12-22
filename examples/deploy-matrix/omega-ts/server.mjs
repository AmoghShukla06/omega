import { createServer } from "node:http";
import { agent, ChatCompletionsCompatibleProvider, runAgent } from "@future-agi/omega-core";

const FRAMEWORK = "omega-ts";
const STARTER_ID = "omega-ts";
const SYSTEM_PROMPT =
  "You are an Omega TypeScript starter agent responding concisely via /studio/v1.";

function extractUserText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (Array.isArray(value.messages) && value.messages.length > 0) {
      const last = value.messages[value.messages.length - 1];
      if (last && typeof last === "object" && typeof last.content === "string") return last.content;
    }
    if (typeof value.message === "string") return value.message;
    if (typeof value.prompt === "string") return value.prompt;
  }
  return JSON.stringify(value ?? "");
}

function buildHistory(run) {
  const history = [];
  for (const turn of Array.isArray(run.history) ? run.history : []) {
    const role = turn?.role === "assistant" ? "assistant" : "user";
    history.push({ role, content: extractUserText(turn?.content) });
  }
  return history;
}

async function runOmegaAgent(run) {
  const apiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is required; forward it with --secret OPENAI_API_KEY or set OPENAI_API_KEY in the runtime environment.",
    );
  }
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/u, "");
  const model = (process.env.OPENAI_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";

  const provider = new ChatCompletionsCompatibleProvider({
    id: "openai",
    model,
    baseUrl,
    apiKey,
  });
  const starterAgent = agent({
    id: "agent",
    name: "omega-ts-starter",
    instructions: SYSTEM_PROMPT,
    model: provider.id,
  });

  const result = await runAgent(
    starterAgent,
    {
      input: extractUserText(run.input),
      history: buildHistory(run),
    },
    {
      providers: [provider],
      autoTracing: false,
    },
  );

  const text = typeof result.content === "string" ? result.content : "";
  if (text.length === 0) {
    throw new Error("Omega runtime returned empty assistant content.");
  }
  const promptTokens = Number(result.usage?.inputTokens ?? 0);
  const completionTokens = Number(result.usage?.outputTokens ?? 0);
  const totalTokens = Number(result.usage?.totalTokens ?? promptTokens + completionTokens);
  const modelCalls = Number(result.usage?.modelCalls ?? 1) || 1;

  return {
    text,
    framework: FRAMEWORK,
    starter: STARTER_ID,
    runtime: "@future-agi/omega-core",
    model,
    modelCalls,
    providerEndpoint: `${baseUrl}/chat/completions`,
    usage: {
      modelCalls,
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
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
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
      const output = await runOmegaAgent(run);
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
