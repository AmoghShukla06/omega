/**
 * Cookbook 18: a governed coding agent. The tool loop runs inside a governed process that has a
 * budget, a sandboxed workspace, a durable event log, a verifier whose exit code decides "done", and
 * long-term memory that outlives the process.
 *
 * Three layers, one job each (the recipe of docs/public-docs/tutorials/coding-agent.md):
 *   defineHarness + harness.defineAgentProcess (@omega/core; @omega/sdk re-exports defineHarness only)
 *                   the governed process: workspace, event log, budget, verify, promotion ledger
 *   createOmega     the model/tool loop, with an approval gate on the risky tool
 *   FileMemoryStore (@omega/memory) lessons that a later process can recall
 *
 * The scripted model first tries to write outside the workspace. The approval policy refuses and
 * logs the refusal, the model retries inside, a verifier re-reads the file, and the harness promotes
 * that receipt. Then a fresh store recalls the lesson and a rebooted harness replays the log.
 *
 * Keyless by default (a scripted model plays the LLM). With OMEGA_LIVE_MODEL=<vendor>:<model> (or
 * OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) it runs on that model, capped at three model calls.
 *
 *     node examples/cookbook/18-governed-coding-agent/index.mjs
 */
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { createOmega, defineHarness, tool } from "@omega/core";
import { FileMemoryStore, createMemoryRecord } from "@omega/memory";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted } from "@omega/core/testing";

export const GREETING = "hello from the coding agent";
export const LESSON = "write_file only succeeds inside the workspace; ../ escape attempts are denied by the approval policy";

// 1. The harness: one root directory for the event log, the process table and the promotion ledger.
//    Each agent run gets a scratch workspace under sandboxOptions.baseDir, destroyed when the run
//    ends. The recipe gives it a fresh base of its own, resolved with realpathSync because the local
//    sandbox refuses a base reached through a symlink (such as /tmp on macOS).
export async function bootHarness(rootDir, { workspaceBase = realpathSync(tempDir("omega-cookbook-18-workspaces-")) } = {}) {
  return defineHarness({ name: "coding-harness", rootDir, sandboxOptions: { baseDir: workspaceBase }, sandbox: "local" }).start();
}

// 2. The scripted model. Turn 1 writes outside the workspace; turn 2 writes inside it; turn 3 reports.
//    The usage numbers are scripted too (584 tokens in all); a live model reports its own.
export const SCRIPTED_TURNS = [
  {
    content: "",
    toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "../escape.txt", text: "out" } }],
    usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 }
  },
  {
    content: "",
    toolCalls: [{ id: "c2", name: "write_file", arguments: { path: "hello.txt", text: GREETING } }],
    usage: { inputTokens: 180, outputTokens: 22, totalTokens: 202 }
  },
  (request) => {
    const [written] = lastToolOutputs(request);
    return { content: `done: ${written.output.wrote} written after one refused attempt`, usage: { inputTokens: 230, outputTokens: 12, totalTokens: 242 } };
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-coding", turns: SCRIPTED_TURNS }, maxCalls: 3 });
}

// 3. The risky tool and its approval policy. The annotations put write_file behind approval. The
//    policy is yours (here: the path must stay inside the workspace), and it appends every decision
//    to the process's event log at the moment it decides.
export function writeFileTool(workspace) {
  return tool({
    name: "write_file",
    description: "Write a text file inside the workspace.",
    inputSchema: { path: "string", text: "string" },
    annotations: { risk: "high", destructive: true },
    execute: async ({ path, text }) => {
      await writeFile(resolve(workspace, path), text);
      return { wrote: path, bytes: text.length };
    }
  });
}

export function workspaceApprover(ctx, workspace) {
  return (request) => {
    const target = resolve(workspace, String(request.arguments?.path ?? ""));
    const approved = target.startsWith(workspace + sep);
    ctx.memory.append({
      text: `approval ${approved ? "granted" : "DENIED"} for ${request.toolName}(${request.arguments?.path})`,
      data: { tool: request.toolName, approved }
    });
    return approved
      ? { approved: true, reviewerId: "workspace-policy" }
      : { approved: false, reason: "path escapes the workspace", reviewerId: "workspace-policy" };
  };
}

// 4. The governed process. main() recalls lessons, runs the tool loop, charges its tokens to the
//    budget (the budget is checked only when spend is recorded), verifies the file with a command
//    whose exit code is the verdict, and banks a lesson the first time.
export function defineCoder(harness, { model, memoryPath, budget = { maxTokens: 20_000 }, maxTurns, observed = {} }) {
  return harness.defineAgentProcess({
    name: "coder",
    duty: "write the requested file, prove it exists",
    budget,
    main: async (ctx) => {
      const workspace = ctx.workspace.rootDir;
      Object.assign(observed, { scope: ctx.memory.scope, workspace });
      const longTerm = new FileMemoryStore(memoryPath, { lexical: true });
      const lessons = await longTerm.search({ text: "write_file", scopes: ["agent"], agentId: "coder", limit: 3 });
      ctx.memory.append({ text: `recalled ${lessons.length} prior lesson(s) before starting` });

      const app = createOmega({
        providers: [model],
        tools: [writeFileTool(workspace)],
        approveTool: workspaceApprover(ctx, workspace),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        agents: [
          {
            id: "coder",
            name: "coder",
            instructions: "You write files with write_file. Paths are relative to the workspace. Answer in one sentence.",
            model: model.id,
            tools: ["write_file"]
          }
        ],
        defaultAgent: "coder"
      });
      const out = await app.run(`Create hello.txt containing exactly: ${GREETING}`);
      ctx.recordSpend({ tokens: out.usage?.totalTokens ?? 0 });

      const receipt = await ctx.verify([
        process.execPath,
        "-e",
        `process.exit(require("fs").readFileSync("hello.txt", "utf8").includes(${JSON.stringify(GREETING)}) ? 0 : 1)`
      ]);

      if (lessons.length === 0) {
        await longTerm.put(createMemoryRecord({ content: LESSON, scope: "agent", agentId: "coder", tags: ["approval", "workspace"], importance: 0.7 }));
      }
      const argumentsById = new Map(out.messages.flatMap((message) => message.toolCalls ?? []).map((call) => [call.id, call.arguments]));
      return {
        verified: receipt.status,
        answer: out.content,
        tokens: out.usage?.totalTokens ?? 0,
        lessonsRecalled: lessons.length,
        toolResults: out.toolResults.map((call) => ({ name: call.name, path: argumentsById.get(call.id)?.path, ok: call.ok, error: call.error ?? null }))
      };
    }
  });
}

// 5. One session: boot, run the process, read its event log back through a memory view, stop.
export async function runGovernedSession({ rootDir, memoryPath = join(rootDir, "agent-memory.json"), model = createModel(), budget, maxTurns }) {
  const harness = await bootHarness(rootDir);
  const observed = {};
  try {
    const run = await defineCoder(harness, { model, memoryPath, budget, maxTurns, observed }).start();
    const log = observed.scope ? harness.defineMemoryView({ id: "coder-audit", scope: observed.scope }).entries().map((entry) => entry.text ?? "") : [];
    return { run, log, scope: observed.scope, workspace: observed.workspace, durable: harness.durable };
  } finally {
    await harness.stop();
  }
}

// 6. The next process: a fresh store recalls the lesson, and a fresh harness on the same root replays the log.
export async function recallLessons(memoryPath) {
  const store = new FileMemoryStore(memoryPath, { lexical: true });
  const hits = await store.search({ text: "escape attempts", scopes: ["agent"], agentId: "coder", limit: 1 });
  return hits.map((hit) => hit.record.content);
}

export async function rebootAndReadLog(rootDir, scope) {
  const harness = await bootHarness(rootDir);
  try {
    return harness.defineMemoryView({ id: "coder-audit", scope }).entries().map((entry) => entry.text ?? "");
  } finally {
    await harness.stop();
  }
}

if (isMain(import.meta.url)) {
  const rootDir = tempDir("omega-cookbook-18-");
  const memoryPath = join(rootDir, "agent-memory.json");
  const { run, log, scope, durable } = await runGovernedSession({ rootDir, memoryPath, ...(isLive() ? { maxTurns: 1 } : {}) });
  console.log("harness durable:", durable);
  if (run.error) {
    console.log("run failed:", run.error.message);
  } else {
    for (const call of run.value.toolResults) {
      console.log(`tool ${call.name}(${call.path}) ok=${call.ok}${call.error ? ` -> ${call.error}` : ""}`);
    }
    console.log("answer:", run.value.answer);
    console.log("verified:", run.value.verified, "| promotion:", run.promotions[0]?.decision, "| tokens charged:", run.value.tokens);
  }
  console.log("event log:", JSON.stringify(log));
  console.log("next process recalls:", JSON.stringify(await recallLessons(memoryPath)));
  console.log("after reboot:", (await rebootAndReadLog(rootDir, scope)).length, "event(s) replayed");
}
