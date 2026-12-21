// Test plumbing, not shown on the page: a scripted OpenAI-compatible Chat Completions endpoint on
// 127.0.0.1, standing in for the vLLM, Ollama or LiteLLM server a reader points `--backend gateway` at.
// It answers every POST .../chat/completions from `answer`, as JSON or as server-sent events.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ChatMessage {
  readonly role: string;
  readonly content: unknown;
}

export interface EndpointRequest {
  readonly path: string;
  readonly model: string;
  readonly stream: boolean;
  readonly messages: readonly ChatMessage[];
  readonly authorization?: string;
}

export interface ModelEndpoint {
  readonly baseUrl: string;
  readonly requests: EndpointRequest[];
  close(): Promise<void>;
}

/** The text of a Chat Completions message, whether its content is a string or a list of parts. */
export function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("");
  }
  return "";
}

const PURE_SYSTEM_REMINDER = /^\s*(?:<system-reminder>(?:(?!<\/system-reminder>)[\s\S])*<\/system-reminder>\s*)+$/u;
const TRAILING_SYSTEM_REMINDER = /(?:\n\n<system-reminder>(?:(?!<\/system-reminder>)[\s\S])*<\/system-reminder>)+$/u;

/** The user messages of a request, oldest first. */
export function userMessages(request: EndpointRequest): string[] {
  return request.messages
    .filter((message) => message.role === "user")
    .map(messageText)
    .filter((text) => !PURE_SYSTEM_REMINDER.test(text))
    .map((text) => text.replace(TRAILING_SYSTEM_REMINDER, ""));
}

export async function startModelEndpoint(answer: (request: EndpointRequest) => string): Promise<ModelEndpoint> {
  const requests: EndpointRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      const body = (raw ? JSON.parse(raw) : {}) as { model?: string; stream?: boolean; messages?: ChatMessage[] };
      if (req.method !== "POST" || !(req.url ?? "").endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "no route" } }));
        return;
      }
      const request: EndpointRequest = {
        path: req.url ?? "",
        model: body.model ?? "",
        stream: body.stream === true,
        messages: body.messages ?? [],
        ...(req.headers.authorization !== undefined ? { authorization: req.headers.authorization } : {})
      };
      requests.push(request);
      const content = answer(request);
      const usage = { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 };
      if (request.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const event = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
        event({ choices: [{ index: 0, delta: { role: "assistant", content } }] });
        event({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: `chatcmpl-${requests.length}`,
          object: "chat.completion",
          model: request.model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
