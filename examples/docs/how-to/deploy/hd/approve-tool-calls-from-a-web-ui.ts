// The code behind "Approve tool calls from a web UI": the run streams to the browser, stops at a
// risky tool call, and goes on when the browser posts the reviewer's decision.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  agent,
  runAgent,
  tool,
  type ToolApprovalDecision,
  type ToolApprovalHandler
} from "@omega/core";
import { openEventStream, readEvents, type Send } from "./stream-events-to-a-browser.ts";

// Step 1: a tool that always needs a person.
export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order in full.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: { approval: { mode: "always", reason: "Refunds move money." } }, // (1)
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({
    orderId,
    refundedUsd: amountUsd
  })
});

export const supportAgent = agent({
  name: "Support agent",
  instructions: "Refund an order when the customer asks, then confirm in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [refundOrder]
});

// Step 2: send each approval to the browser, and wait for its answer.
const waiting = new Map<string, (decision: ToolApprovalDecision) => void>();

export function askTheBrowser(send: Send, signal: AbortSignal, timeoutMs = 300_000) {
  const handler: ToolApprovalHandler = (request) =>
    new Promise((resolve) => {
      const settle = (decision: ToolApprovalDecision) => {
        clearTimeout(timer);
        waiting.delete(request.id);
        resolve(decision);
      };
      const noAnswer = { approved: false, reason: "Nobody answered in time." };
      const timedOut = { ...noAnswer, metadata: { declineCause: "timed_out" } };
      const timer = setTimeout(() => settle(timedOut), timeoutMs); // (1)
      signal.addEventListener("abort", () => settle(noAnswer), { once: true }); // (2)
      waiting.set(request.id, settle);
      const { id, toolName, arguments: args, reason } = request;
      send("approval", { id, tool: toolName, arguments: args, reason }); // (3)
    });
  return handler;
}

// Step 3: apply the decision the browser posts.
async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export async function decide(req: IncomingMessage, res: ServerResponse, id: string) {
  const body = await readJson(req);
  const settle = waiting.get(id);
  if (settle === undefined) return json(res, 404, { error: "No approval waits with that id." });
  if (typeof body?.approved !== "boolean") {
    return json(res, 400, { error: 'Send {"approved": true} or {"approved": false}.' });
  }
  const reviewerId = "reviewer"; // (1)
  if (body.approved) settle({ approved: true, reviewerId });
  else {
    const reason = typeof body.reason === "string" ? body.reason : "The reviewer refused.";
    settle({ approved: false, reason, reviewerId, metadata: { declineCause: "denied" } }); // (2)
  }
  json(res, 200, { ok: true });
}

// Step 4: stream the run, with the approval handler for this request.
export const PAGE_ORIGINS = ["http://127.0.0.1:3000", "http://localhost:3000"]; // where your page is served from

export function createApprovalServer(timeoutMs?: number): Server {
  return createServer(async (req, res) => {
    const { origin } = req.headers;
    if (origin !== undefined && !PAGE_ORIGINS.includes(origin)) return json(res, 403, { error: "Wrong origin." }); // (1)
    const decision = /^\/approvals\/([\w-]+)$/.exec(req.url ?? "");
    if (req.method === "POST" && decision !== null) return decide(req, res, decision[1]!);
    if (req.method !== "POST" || req.url !== "/chat") return json(res, 404, { error: "No route." });
    const message = (await readJson(req))?.message;
    if (typeof message !== "string") return json(res, 400, { error: 'Send {"message": "..."}.' });
    const send = openEventStream(res);
    const caller = new AbortController();
    res.on("close", () => caller.abort());
    try {
      const result = await runAgent(supportAgent, message, {
        approveTool: askTheBrowser(send, caller.signal, timeoutMs), // (2)
        run: {
          signal: caller.signal,
          onModelStreamEvent: (event) => {
            if (event.kind === "model.stream.delta") send("delta", event.content);
          }
        }
      });
      send("done", { content: result.content });
    } catch (error) {
      console.error(error);
      if (!caller.signal.aborted) send("error", { message: "The agent could not answer." });
    }
    res.end();
  });
}

export async function main(port = 3000) {
  const server = createApprovalServer();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`POST http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`);
  return server;
}

// Step 5: in the browser, show each approval and post the reviewer's answer.
export interface Approval {
  readonly id: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly reason: string;
}

export async function chat(
  base: string,
  message: string,
  review: (approval: Approval) => Promise<{ approved: boolean; reason?: string }>,
  onEvent: Send
) {
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) });
  for await (const { event, data } of readEvents(await post("/chat", { message }))) {
    onEvent(event, data);
    if (event !== "approval") continue;
    const approval = data as Approval;
    await post(`/approvals/${approval.id}`, await review(approval)); // (1)
  }
}

if (process.argv[1] === import.meta.filename) await main();
