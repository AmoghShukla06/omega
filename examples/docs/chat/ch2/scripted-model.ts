// Plumbing for the terminal agent pages: a scripted model that plays the LLM for `omega chat`. It is
// an OpenAI-compatible Chat Completions server on loopback, which the chat reaches through its
// `gateway` backend (OMEGA_MODEL_BASE_URL). Each request is answered by the first rule whose `when`
// matches it, with text or one tool call, streamed or not, as the chat asks. Everything else in the
// run is the real chat: its planner, lanes, worktrees, approval gate, tools and receipts. The pages
// never show this file.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One request the chat made, reduced to what a rule needs. */
export interface ScriptedRequest {
  /** Every message's text, joined: the system prompt, the conversation and tool results. */
  readonly text: string;
  /** The last user message's text. */
  readonly lastUser: string;
  /** The names of the tools offered on this request. */
  readonly tools: readonly string[];
  /** How many tool results the conversation holds so far. */
  readonly toolResults: number;
  /** The tool results' text, in order. */
  readonly toolResultTexts: readonly string[];
  readonly stream: boolean;
}

export type ScriptedReply =
  | { readonly text: string }
  | { readonly toolCall: { readonly name: string; readonly arguments: Record<string, unknown> } };

export interface ScriptedRule {
  readonly name: string;
  readonly when: (request: ScriptedRequest) => boolean;
  readonly reply: (request: ScriptedRequest) => ScriptedReply;
}

/** What the scripted model answered: the rule's name, the request and the reply. */
export interface ScriptedExchange {
  readonly rule: string;
  readonly request: ScriptedRequest;
  readonly reply: ScriptedReply;
}

interface WireMessage {
  readonly role?: string;
  readonly content?: unknown;
}

function messageText(message: WireMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ");
  }
  return "";
}

function isInlineReminderMessage(message: WireMessage): boolean {
  if (message.role !== "user") return false;
  const text = messageText(message).trim();
  return text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>");
}

function toRequest(body: Record<string, unknown>): ScriptedRequest {
  const messages = (Array.isArray(body["messages"]) ? body["messages"] : []) as WireMessage[];
  const tools = (Array.isArray(body["tools"]) ? body["tools"] : []) as { function?: { name?: string } }[];
  const users = messages.filter((message) => message.role === "user" && !isInlineReminderMessage(message));
  const results = messages.filter((message) => message.role === "tool");
  return {
    text: messages.map(messageText).join("\n"),
    lastUser: users.length > 0 ? messageText(users[users.length - 1]!) : "",
    tools: tools.map((tool) => tool.function?.name ?? ""),
    toolResults: results.length,
    toolResultTexts: results.map(messageText),
    stream: body["stream"] === true
  };
}

let callCounter = 0;

function send(res: ServerResponse, reply: ScriptedReply, stream: boolean) {
  const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
  const call =
    "toolCall" in reply
      ? {
          id: `call_${++callCounter}`,
          type: "function",
          function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.arguments) }
        }
      : undefined;
  const finish = call ? "tool_calls" : "stop";
  if (!stream) {
    const message = call
      ? { role: "assistant", content: null, tool_calls: [call] }
      : { role: "assistant", content: (reply as { text: string }).text };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: finish }], usage }));
    return;
  }
  const delta = call
    ? { role: "assistant", tool_calls: [{ index: 0, ...call }] }
    : { role: "assistant", content: (reply as { text: string }).text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Start the scripted model. The chat reaches it with `--backend gateway` and the environment in
 * `env`. A request no rule matches is answered with `fallback`.
 */
export async function startScriptedModel(rules: readonly ScriptedRule[], fallback = "Done.") {
  const exchanges: ScriptedExchange[] = [];
  const server = createServer((req, res) => {
    void readBody(req).then((body) => {
      const request = toRequest(body);
      const rule = rules.find((candidate) => candidate.when(request));
      const reply = rule ? rule.reply(request) : { text: fallback };
      exchanges.push({ rule: rule?.name ?? "fallback", request, reply });
      send(res, reply, request.stream);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  return {
    baseUrl,
    exchanges,
    /** The variables that point `omega chat --backend gateway` at this server. */
    env: { OMEGA_MODEL_BASE_URL: baseUrl, OMEGA_MODEL: "scripted-model" },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

export async function main() {
  const model = await startScriptedModel([
    { name: "greet", when: (request) => /hello/i.test(request.lastUser), reply: () => ({ text: "Hello from the scripted model." }) }
  ]);
  try {
    const response = await fetch(`${model.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "scripted-model", messages: [{ role: "user", content: "hello" }] })
    });
    return { response: (await response.json()) as unknown, exchanges: model.exchanges };
  } finally {
    await model.close();
  }
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
