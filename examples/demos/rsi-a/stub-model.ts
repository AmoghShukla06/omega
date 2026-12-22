// A local, scripted Chat Completions server for the keyless tests of demo a. It is not a model: it reads
// the case's question and the tool results in the request and answers the way a careful agent would, so
// a `--live` run against it passes every step without a model route or a network.
//
// It also reproduces it answers the first request on a kept-alive connection, and drops the next
// request that arrives on that connection by closing the socket before any response byte (an idle socket
// the server already closed). Node's fetch fails that call with `fetch failed`, cause UND_ERR_SOCKET
// "other side closed", and @omega/core's retry wrapper sends it again. `closes` bounds how many calls it
// drops this way.
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { FIT, HELD_OUT } from "./demo.ts";

export interface StubModel {
  /** The base URL to set as OMEGA_MODEL_BASE_URL. */
  readonly baseUrl: string;
  /** Requests that reached the server, dropped ones included. */
  readonly received: () => number;
  /** Requests dropped by closing their reused socket before a response byte. */
  readonly dropped: () => number;
  readonly close: () => Promise<void>;
}

interface ChatMessage {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly { readonly function?: { readonly name?: string } }[];
}

const QUESTIONS = new Map([...FIT, ...HELD_OUT].map((c) => [c.question, c.id]));
const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));

/** The scripted reply to one request: a tool call or a final answer. */
export function stubReply(body: { messages?: ChatMessage[]; tools?: { function?: { name?: string } }[] }): Record<string, unknown> {
  const messages = body.messages ?? [];
  const tools = new Set((body.tools ?? []).map((t) => t.function?.name));
  const system = messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n");
  const question = text([...messages].reverse().find((m) => m.role === "user")?.content);
  const topic = QUESTIONS.get(question) ?? [...QUESTIONS].find(([q]) => question.includes(q))?.[1] ?? "unknown";
  const called = messages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.function?.name ?? ""));
  const results = messages.filter((m) => m.role === "tool").map((m) => text(m.content));
  const answered = results.map((r) => /"answer"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(r)?.[1]).find((a) => a !== undefined);

  const toolCall = (name: string) => ({
    role: "assistant",
    content: null,
    tool_calls: [{ id: `call_${called.length + 1}`, type: "function", function: { name, arguments: JSON.stringify({ topic }) } }]
  });
  let message: Record<string, unknown>;
  if (answered !== undefined) message = { role: "assistant", content: `From the article: ${JSON.parse(`"${answered}"`) as string}` };
  else if (called.length === 0 && /Never call search_kb/.test(system) && tools.has("search_faq_cache")) message = toolCall("search_faq_cache");
  else if (called.length === 0 && tools.has("search_kb")) message = toolCall("search_kb");
  else if (!called.includes("search_faq_cache") && tools.has("search_faq_cache")) message = toolCall("search_faq_cache");
  else message = { role: "assistant", content: "Sorry, I could not find that in the help center." };
  return {
    id: `chatcmpl-stub-${messages.length}`,
    object: "chat.completion",
    created: 0,
    model: "stub",
    choices: [{ index: 0, message, finish_reason: message.tool_calls === undefined ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  };
}

/** Starts the stub on a loopback port. It drops at most `closes` requests on a reused socket. */
export async function startStubModel(options: { readonly closes?: number } = {}): Promise<StubModel> {
  const closes = options.closes ?? 2;
  const perSocket = new WeakMap<Socket, number>();
  let received = 0;
  let dropped = 0;
  const server: Server = createServer({ keepAlive: true, keepAliveTimeout: 60_000 }, (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received += 1;
      const seen = perSocket.get(req.socket) ?? 0;
      perSocket.set(req.socket, seen + 1);
      if (seen >= 1 && dropped < closes) {
        dropped += 1;
        req.socket.destroy(); // the idle socket is gone: no status line, no header, no body byte
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(stubReply(JSON.parse(body || "{}"))));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    received: () => received,
    dropped: () => dropped,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
