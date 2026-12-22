/**
 * Test plumbing for the chat forge tests (chat-forge-wiring.test.ts, chat-forge-reduced.test.ts): `omega chat` in
 * line mode (`chatCommand`, the CLI's chat entry) against a scripted OpenAI-compatible model on 127.0.0.1, reached
 * through the real `gateway` backend (OMEGA_MODEL_BASE_URL), in a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR and a
 * fresh git project. Every request the chat makes is logged with the rule that answered it. No other network.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chatCommand } from "../chat-command.js";
import type { ChatConfirmRequest } from "./types.js";

/** One request the chat made, reduced to what a rule reads. */
export interface ScriptedRequest {
  readonly lastUser: string;
  readonly tools: readonly string[];
  readonly toolResultTexts: readonly string[];
  /** The tool calls made since the last user message, in order. */
  readonly callsSinceUser: readonly string[];
  /** The system messages' text (SW-TOOLS-11 reads the learned-skills index from it). */
  readonly system: string;
}

export type ScriptedReply = { readonly text: string } | { readonly toolCall: { readonly name: string; readonly arguments: Record<string, unknown> } };

export interface ScriptedModel {
  readonly env: Record<string, string>;
  /** Every request with its reply, in order; `events` interleaves them with the approval questions. */
  readonly log: { readonly request: ScriptedRequest; readonly reply: ScriptedReply }[];
  readonly events: string[];
  close(): Promise<void>;
}

/** The code writer's prompt, as `createIterativeCodegenFromProvider` sends it. */
export const isWriterRequest = (r: ScriptedRequest): boolean => r.lastUser.startsWith("You are a tool-forging codegen engine");
/** The diagnoser's prompt. */
export const isDiagnoseRequest = (r: ScriptedRequest): boolean => r.lastUser.startsWith("You are debugging a forged tool");
export const call = (name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCall: { name, arguments: args } });

function textOf(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content) ? message.content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join(" ") : "";
}

function isInlineReminderMessage(message: { role?: string; content?: unknown }): boolean {
  if (message.role !== "user") return false;
  const text = textOf(message).trim();
  return text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>");
}

/** Start the scripted model; `answer` decides each reply (`events` gets "writer", "diagnose" or "agent:<reply>"). */
export async function startScriptedModel(answer: (request: ScriptedRequest) => ScriptedReply, events: string[] = []): Promise<ScriptedModel> {
  const log: { request: ScriptedRequest; reply: ScriptedReply }[] = [];
  let n = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let parsed: { messages?: { role?: string; content?: unknown; tool_calls?: { function?: { name?: string } }[] }[]; tools?: { function?: { name?: string } }[]; stream?: boolean } = {};
      try { parsed = JSON.parse(body); } catch { /* an empty body reads as no messages */ }
      const messages = parsed.messages ?? [];
      const users = messages.filter((m) => m.role === "user" && !isInlineReminderMessage(m));
      const callsSinceUser: string[] = [];
      for (let k = messages.length - 1; k >= 0 && !(messages[k]!.role === "user" && !isInlineReminderMessage(messages[k]!)); k -= 1) {
        for (const tc of [...(messages[k]!.tool_calls ?? [])].reverse()) callsSinceUser.unshift(tc.function?.name ?? "");
      }
      const request: ScriptedRequest = {
        lastUser: users.length > 0 ? textOf(users[users.length - 1]!) : "",
        tools: (parsed.tools ?? []).map((t) => t.function?.name ?? ""),
        toolResultTexts: messages.filter((m) => m.role === "tool").map(textOf),
        callsSinceUser,
        system: messages.filter((m) => m.role === "system").map(textOf).join("\n")
      };
      const reply = answer(request);
      log.push({ request, reply });
      events.push(isWriterRequest(request) ? "writer" : isDiagnoseRequest(request) ? "diagnose" : `agent:${"toolCall" in reply ? reply.toolCall.name : "text"}`);
      n += 1;
      const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
      const toolCall = "toolCall" in reply
        ? { id: `call_${n}`, type: "function", function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.arguments) } }
        : undefined;
      const finish = toolCall !== undefined ? "tool_calls" : "stop";
      if (parsed.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ index: 0, message: toolCall !== undefined ? { role: "assistant", content: null, tool_calls: [toolCall] } : { role: "assistant", content: (reply as { text: string }).text }, finish_reason: finish }], usage }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: toolCall !== undefined ? { role: "assistant", tool_calls: [{ index: 0, ...toolCall }] } : { role: "assistant", content: (reply as { text: string }).text } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    env: { OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`, OMEGA_MODEL: "scripted-model" },
    log,
    events,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

/** A fresh HOME, OMEGA_HOME, OMEGA_BRAIN_DIR and CLAUDE_CONFIG_DIR (set on process.env for the in-process chat), and a git project. */
export interface ChatForgeSandboxRoot {
  readonly root: string;
  readonly project: string;
  readonly env: Record<string, string>;
  dispose(): void;
}

export function freshChatRoot(prefix: string): ChatForgeSandboxRoot {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  // CLAUDE_CONFIG_DIR too: the SKILL.md loader reads `${CLAUDE_CONFIG_DIR ?? $HOME/.claude}/skills`, so a caller's own is not read.
  const dirs = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"), CLAUDE_CONFIG_DIR: path.join(root, "home", ".claude") };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project, { recursive: true });
  const git = (...args: string[]): void => { execFileSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", "-C", project, ...args], { stdio: "ignore" }); };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  const prior = Object.fromEntries(Object.keys(dirs).map((key) => [key, process.env[key]]));
  Object.assign(process.env, dirs);
  return {
    root,
    project,
    env: { ...dirs, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" },
    dispose: () => {
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  };
}

/** The environment of a chat run: this process's, minus model and cloud settings, plus the root and the model. */
function chatEnv(root: ChatForgeSandboxRoot, model: ScriptedModel, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(OMEGA_MODEL|OMEGA_FORGE|OMEGA_FORGED|GOOGLE_|VERTEX|OPENAI|ANTHROPIC|GEMINI|OPENROUTER)/.test(key)) env[key] = value;
  }
  return { ...env, ...root.env, ...model.env, ...extra };
}

async function* lines(items: readonly string[]): AsyncIterable<string> {
  for (const item of items) yield item;
}

/** One `omega chat --backend gateway --no-tui <args>` session over `input` lines; `confirm` answers the approval questions. */
export async function runChatSession(options: {
  readonly root: ChatForgeSandboxRoot;
  readonly model: ScriptedModel;
  readonly args: readonly string[];
  readonly input: readonly string[];
  readonly confirm?: (request: ChatConfirmRequest) => boolean;
  readonly env?: Record<string, string>;
  /** False: inject no io.stdout, as a real launch; the chat then writes to this process's stdout (spy on it). */
  readonly injectStdout?: boolean;
}): Promise<{ readonly code: number; readonly text: string; readonly questions: ChatConfirmRequest[] }> {
  const out: string[] = [];
  const questions: ChatConfirmRequest[] = [];
  const code = await chatCommand(["--backend", "gateway", "--no-tui", "--no-onboarding", ...options.args], {
    ...(options.injectStdout === false ? {} : { stdout: { write: (value: string) => (out.push(value), true) } }),
    stdin: lines([...options.input, "/exit"]),
    isTty: false,
    workspace: options.root.project,
    env: chatEnv(options.root, options.model, options.env ?? {}),
    ...(options.confirm !== undefined
      ? {
          confirm: async (request: ChatConfirmRequest) => {
            questions.push(request);
            options.model.events.push(`ask:${request.command.slice(0, 60)}`);
            return options.confirm!(request);
          }
        }
      : {})
  });
  return { code, text: out.join(""), questions };
}

/** The forge's code-writer reply for a pure JavaScript tool. */
export function writerReply(name: string, body: string, tests: readonly Record<string, unknown>[], description = `Forged: ${name}`): ScriptedReply {
  return { text: JSON.stringify({ code: `function ${name}(input) { ${body} }`, description, tests, inputSchema: { text: { type: "string" } } }) };
}
