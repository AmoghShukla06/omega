// Test plumbing: an OpenAI-compatible Chat Completions endpoint on 127.0.0.1 that plays the model
// for `omega chat --backend gateway`, standing in for Ollama, vLLM, LM Studio or a hosted vendor.
// The chat makes real HTTP requests to it, so the tools, approvals, memory and sessions it drives
// are the product's own. The scripted model answers from a plan keyed by the user's message:
// step n is the reply after n tool results for that message. A request that offers no tools is one
// of the runtime's own checks (for example the metacognition gate) and gets a neutral JSON answer.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ToolStep {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}
export type Step = ToolStep | { readonly text: string };

/** One request the chat sent, as the endpoint received it. */
export interface SeenRequest {
  readonly model: string;
  readonly stream: boolean;
  readonly toolNames: readonly string[];
  readonly messages: readonly { role: string; content?: unknown; tool_call_id?: string }[];
}

export interface ScriptedModel {
  /** The endpoint's OpenAI-style root, ending in /v1: what `OMEGA_MODEL_BASE_URL` names. */
  readonly baseUrl: string;
  readonly requests: SeenRequest[];
  close(): Promise<void>;
}

/** The text of a message whose content is a string or a list of parts. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("");
  return "";
}

function isInlineReminderMessage(message: { role?: string; content?: unknown }): boolean {
  if (message.role !== "user") return false;
  const text = textOf(message.content).trim();
  return text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>");
}

/** The last user message of a request. */
export function lastUser(request: SeenRequest): string {
  const users = request.messages.filter((message) => message.role === "user" && !isInlineReminderMessage(message));
  return textOf(users.at(-1)?.content);
}

function nextStep(request: SeenRequest, plans: Record<string, readonly Step[]>): Step {
  let at = -1;
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i]!;
    if (message.role === "user" && !isInlineReminderMessage(message)) {
      at = i;
      break;
    }
  }
  const done = request.messages.slice(at + 1).filter((message) => message.role === "tool").length;
  const prompt = lastUser(request);
  const plan = Object.entries(plans).find(([key]) => prompt.includes(key))?.[1] ?? [];
  return plan[done] ?? { text: "Done." };
}

/** `port` 0 picks a free one. */
export async function startScriptedModel(plans: Record<string, readonly Step[]>, port = 0): Promise<ScriptedModel> {
  const requests: SeenRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !(req.url ?? "").endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "no route" } }));
        return;
      }
      const body = JSON.parse(raw || "{}") as {
        model?: string;
        stream?: boolean;
        tools?: { function: { name: string } }[];
        messages?: SeenRequest["messages"];
      };
      const request: SeenRequest = {
        model: body.model ?? "",
        stream: body.stream === true,
        toolNames: (body.tools ?? []).map((tool) => tool.function.name),
        messages: body.messages ?? []
      };
      requests.push(request);
      const step: Step =
        request.toolNames.length === 0
          ? { text: JSON.stringify({ confidence: 0.9, rationale: "The goal and the evidence are clear." }) }
          : nextStep(request, plans);
      const id = `call_${requests.length}`;
      const toolCall = "tool" in step
        ? [{ index: 0, id, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }]
        : undefined;
      const finish = toolCall ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 };
      if (request.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
        const delta = toolCall ? { role: "assistant", tool_calls: toolCall } : { role: "assistant", content: (step as { text: string }).text };
        send({ choices: [{ index: 0, delta }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage });
        res.end("data: [DONE]\n\n");
        return;
      }
      const message = toolCall
        ? { role: "assistant", content: null, tool_calls: toolCall.map(({ index: _index, ...call }) => call) }
        : { role: "assistant", content: (step as { text: string }).text };
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ id: `chatcmpl-${requests.length}`, object: "chat.completion", model: request.model, choices: [{ index: 0, message, finish_reason: finish }], usage })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: bound } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${bound}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

/** The environment that points `omega chat --backend gateway` at a scripted model. */
export function gatewayEnv(model: ScriptedModel, name = "local-model"): Record<string, string> {
  return { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: name, OMEGA_MODEL_API_KEY: "local" };
}
