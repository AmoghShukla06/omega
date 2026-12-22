// The tutorial's scripted model: an OpenAI-compatible Chat Completions endpoint on 127.0.0.1 that
// plays the LLM, so every step runs with no API key. `omega chat --backend gateway` talks to it the
// way it talks to vLLM, LiteLLM or any other OpenAI-compatible server. The chat's tools, approval
// gate, sandbox, memory, background lanes and task tree all run for real; only the model's replies
// are fixed. Each reply is chosen by the latest user message the chat sends, so type the tutorial's
// lines exactly. From the repository root:
//   node --import tsx examples/docs/tutorials/terminal-agent/scripted-model.ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One model reply: text, or tool calls the chat runs before it asks the model again. */
export interface ScriptedStep {
  readonly text?: string;
  readonly calls?: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
}

const call = (name: string, args: Record<string, unknown>): ScriptedStep => ({ calls: [{ name, args }] });
const say = (text: string): ScriptedStep => ({ text });

const BUG = { path: "src/greet.mjs", oldString: '"Hello " + name', newString: "`Hello, ${name}!`" };
const USAGE = { path: "README.md", oldString: "# greet\n", newString: "# greet\n\n## Usage\n\n`greet(\"Ada\")` returns `Hello, Ada!`.\n" };

/** The plan the model returns when the chat asks it to plan a task tree. */
export const PLAN = {
  mode: "tree",
  rationale: "Two independent reads, then one edit that needs both.",
  nodes: [
    {
      id: "read-code",
      title: "Read greet()",
      objective: "Read src/greet.mjs and say what greet() returns.",
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: ["The return value is quoted from src/greet.mjs"],
      expectedEvidence: ["src/greet.mjs"]
    },
    {
      id: "read-test",
      title: "Read the test",
      objective: "Read test.mjs and say what it checks.",
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: ["The checked value is quoted from test.mjs"],
      expectedEvidence: ["test.mjs"]
    },
    {
      id: "write-docs",
      title: "Write the Usage section",
      objective: "Add a Usage section for greet() to README.md.",
      role: "coder",
      lane: "coder",
      dependsOn: ["read-code", "read-test"],
      successCriteria: ["README.md has a Usage section"],
      expectedEvidence: ["README.md diff"]
    }
  ]
};

/**
 * The replies, first match wins. The key is text the latest user message contains: a line you type,
 * or the prompt the chat writes for a planner, a background lane or a merge. Each list is one reply
 * per model call in that turn.
 */
export const REPLIES: readonly (readonly [string, readonly ScriptedStep[]])[] = [
  ["Plan this Omega chat task", [say(JSON.stringify(PLAN))]],
  ["Review this background-lane artifact", [
    call("edit_file", USAGE),
    say("Applied the coder lane's change: README.md now has a Usage section for greet().")
  ]],
  ["Node write-docs:", [call("edit_file", USAGE), say("Added a Usage section for greet() to README.md.")]],
  ["Node read-code:", [call("file_read", { path: "src/greet.mjs" }), say("greet(name) returns `Hello, ${name}!`.")]],
  ["Node read-test:", [call("file_read", { path: "test.mjs" }), say('test.mjs checks greet("Ada") === "Hello, Ada!".')]],
  ["list what src/greet.mjs exports", [
    call("grep", { pattern: "export", path: "src" }),
    say("src/greet.mjs exports one function, greet(name).")
  ]],
  ["What is in this project?", [
    call("file_list", { path: "." }),
    say("A greet() function in src/greet.mjs, its test in test.mjs, and a README.md.")
  ]],
  ["test.mjs fails. Fix src/greet.mjs and run the test.", [
    call("file_read", { path: "src/greet.mjs" }),
    call("shell", { command: "node test.mjs" }),
    call("edit_file", BUG),
    say("greet() drops the comma and the exclamation mark. " +
      "The fix is one line, and it needs your approval.")
  ]],
  ["Apply the fix.", [
    call("edit_file", BUG),
    call("shell", { command: "node test.mjs" }),
    say('Fixed: greet("Ada") now returns "Hello, Ada!" and node test.mjs passes.')
  ]],
  ["Remember: run node test.mjs before you call a change done.", [
    call("remember", { fact: "In this project, run node test.mjs before you call a change done." }),
    say("Noted. I will run node test.mjs before I call a change done.")
  ]],
  ["Propose a fix for test.mjs.", [
    call("file_read", { path: "src/greet.mjs" }),
    call("shell", { command: "node test.mjs" }),
    call("edit_file", BUG),
    say("Plan mode kept me read-only. The fix: make greet() in src/greet.mjs return `Hello, ${name}!`.")
  ]],
  ["Fix the failing test in src/greet.mjs.", [
    call("file_read", { path: "src/greet.mjs" }),
    call("edit_file", BUG),
    call("shell", { command: "node test.mjs" }),
    say("Fixed: node test.mjs passes.")
  ]],
  ["What changed in this session?", [
    say("I fixed greet() in src/greet.mjs, and a coder lane added a Usage section to README.md.")
  ]]
];

/**
 * The runtime's own checks, answered before any script: in an interactive session a skeptic checks a
 * turn that changed files and asks for a verdict line, and the context manager asks how confident the
 * agent is. The scripted model accepts both.
 */
export const CHECKS: readonly (readonly [marker: string, reply: string])[] = [
  ["VERDICT: WRONG", "VERDICT: CORRECT"],
  ["You are a metacognitive monitor", JSON.stringify({ confidence: 0.9, rationale: "The goal and the evidence are clear." })]
];

/** What the scripted model says to a message it has no reply for. */
export const NO_REPLY = "(scripted model) I have no reply for this message. Type the tutorial's lines exactly.";

export interface ChatMessage {
  readonly role: string;
  readonly text: string;
  readonly toolCalls: readonly { readonly id: string; readonly name: string; readonly args: string }[];
  readonly toolCallId?: string;
}

/** One request the chat sent: what the model was shown, and which reply it got. */
export interface ModelRequest {
  readonly model: string;
  readonly tools: readonly string[];
  readonly messages: readonly ChatMessage[];
  readonly matched: string | null;
}

export interface ScriptedModel {
  readonly baseUrl: string;
  readonly requests: ModelRequest[];
  close(): Promise<void>;
}

interface WireMessage {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly { id?: string; function?: { name?: string; arguments?: string } }[];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("");
}

function toMessage(wire: WireMessage): ChatMessage {
  return {
    role: wire.role ?? "",
    text: textOf(wire.content),
    toolCalls: (wire.tool_calls ?? []).map((c) => ({
      id: c.id ?? "",
      name: c.function?.name ?? "",
      args: c.function?.arguments ?? ""
    })),
    ...(wire.tool_call_id !== undefined ? { toolCallId: wire.tool_call_id } : {})
  };
}

/** The reply for a request: the verifier's verdict, or the next step of the matching script. */
export function replyFor(messages: readonly ChatMessage[]): { step: ScriptedStep; matched: string | null } {
  const check = CHECKS.find(([marker]) => messages.some((m) => m.text.includes(marker)));
  if (check !== undefined) return { step: say(check[1]), matched: check[0] };
  const isInlineReminder = (message: ChatMessage): boolean => {
    const trimmed = message.text.trim();
    return message.role === "user" && trimmed.startsWith("<system-reminder>") && trimmed.endsWith("</system-reminder>");
  };
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "user" && !isInlineReminder(messages[i]!)) {
      last = i;
      break;
    }
  }
  const user = last >= 0 ? messages[last]!.text : "";
  const entry = REPLIES.find(([key]) => user.includes(key));
  if (entry === undefined) return { step: say(NO_REPLY), matched: null };
  const done = messages.slice(last + 1).filter((m) => m.role === "assistant").length;
  const steps = entry[1];
  return { step: steps[Math.min(done, steps.length - 1)]!, matched: entry[0] };
}

function respond(res: ServerResponse, model: string, stream: boolean, step: ScriptedStep, n: number): void {
  const calls = (step.calls ?? []).map((c, index) => ({
    index,
    id: `call_${n}_${index}`,
    type: "function",
    function: { name: c.name, arguments: JSON.stringify(c.args) }
  }));
  const finish = calls.length > 0 ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
  if (stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const delta = calls.length > 0 ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: step.text ?? "" };
    event({ choices: [{ index: 0, delta }] });
    event({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage });
    res.end("data: [DONE]\n\n");
    return;
  }
  const message = calls.length > 0
    ? { role: "assistant", content: null, tool_calls: calls.map(({ index: _index, ...rest }) => rest) }
    : { role: "assistant", content: step.text ?? "" };
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({ id: `chatcmpl-${n}`, object: "chat.completion", model, choices: [{ index: 0, message, finish_reason: finish }], usage })
  );
}

/** Start the scripted model on 127.0.0.1. Port 0 lets the OS pick a free port. */
export async function startScriptedModel(port = 0): Promise<ScriptedModel> {
  const requests: ModelRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !(req.url ?? "").endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "no route" } }));
        return;
      }
      const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean; messages?: WireMessage[]; tools?: { function?: { name?: string } }[] };
      const messages = (body.messages ?? []).map(toMessage);
      const { step, matched } = replyFor(messages);
      requests.push({ model: body.model ?? "", tools: (body.tools ?? []).map((t) => t.function?.name ?? ""), messages, matched });
      respond(res, body.model ?? "", body.stream === true, step, requests.length);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const { port: bound } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${bound}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

export async function main(port = Number(process.argv[2] ?? 4141)) {
  const model = await startScriptedModel(port);
  console.log(`Scripted model listening. In another terminal, in your greet project:`);
  console.log(`  OMEGA_MODEL_BASE_URL=${model.baseUrl} omega chat --backend gateway`);
  return model;
}

if (process.argv[1] === import.meta.filename) await main();
