// 6 · A coding agent — tools, approval, and memory records.
//   node docs/developer-guide/examples/06-coding-agent.mjs
//
// This is the claude-code shape, built from three layers that each do ONE job:
//   @omega/sdk     defineHarness + defineAgentProcess — a governed process with a memory
//                  log, a reality check whose exit code is the truth, and a promotion ledger.
//   @omega/core    createOmega — the model/tool loop, with approval gating on risky tools.
//   @omega/memory  FileMemoryStore — agent memory written to a JSON file.
//
// @omega/sdk is not linked at the repository root, so this file imports its build output by path.
// In a project that depends on the package, the import is `from "@omega/sdk"` (chapter 5's example
// does the same for @omega/agent-harness).
import { defineHarness } from "../../../packages/sdk/dist/index.js";
import { strict as assert } from "node:assert";
import { mkdtempSync, realpathSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createOmega } from "@omega/core";
import { FileMemoryStore, createMemoryRecord } from "@omega/memory";

// A scripted provider stands in for the model so this file runs with no API key. The planner's
// PLAN is what a coding model would emit; only the text is scripted, the loop around it is real:
//   turn 1: try to write OUTSIDE the workspace (approval must refuse it)
//   turn 2: write inside the workspace (approval grants it)
//   turn 3: report what the receipts say
class CodingModel {
  id = "coding-model";
  supports = ["text"];
  async generate(request) {
    const toolMessages = request.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return { content: "", toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "../escape.txt", text: "out" } }] };
    }
    const last = JSON.stringify(toolMessages.at(-1).content);
    if (last.includes("rejected")) {
      return { content: "", toolCalls: [{ id: "c2", name: "write_file", arguments: { path: "hello.txt", text: "hello from the coding agent" } }] };
    }
    return { content: "done: hello.txt written after one refused attempt" };
  }
}

const base = realpathSync(tmpdir()); // tmpdir() can be a symlink (/tmp on macOS); the sandbox refuses one
const rootDir = mkdtempSync(join(base, "omega-guide-coding-"));
const memoryPath = join(rootDir, "agent-memory.json"); // file location: under the harness root, NOT in the per-run sandbox workspace
try {
  const harness = await defineHarness({ name: "coding-harness", rootDir, sandbox: "local", sandboxOptions: { baseDir: base } }).start();
  console.log("boot              -> harness.durable:", harness.durable);

  const codingAgent = harness.defineAgentProcess({
    name: "coder",
    duty: "write the requested file, prove it exists",
    budget: { maxCostUsd: 1.0 }, // checked only when main calls ctx.recordSpend, which this example never does
    main: async (ctx) => {
      const workspace = ctx.workspace.rootDir;

      // Search stored records before running the tool loop.
      const longTerm = new FileMemoryStore(memoryPath, { lexical: true });
      const lessons = await longTerm.search({ text: "write_file", scopes: ["agent"], agentId: "coder", limit: 3 });
      ctx.memory.append({ text: `recalled ${lessons.length} prior lesson(s) before starting` });

      // The approval policy. Risky tools do not run without a decision, and every decision is
      // appended through ctx.memory.append when the approval callback records its decision.
      const approveTool = async (request) => {
        const target = resolve(workspace, String(request.arguments?.path ?? ""));
        const approved = target.startsWith(workspace + sep);
        ctx.memory.append({
          text: `approval ${approved ? "granted" : "DENIED"} for ${request.toolName}(${request.arguments?.path}): ${request.reason}`,
          data: { tool: request.toolName, approved }
        });
        return approved
          ? { approved: true, reviewerId: "workspace-policy" }
          : { approved: false, reason: `path escapes the workspace`, reviewerId: "workspace-policy" };
      };

      const writeFileTool = {
        name: "write_file",
        description: "Write a file inside the workspace.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, text: { type: "string" } },
          required: ["path", "text"],
          additionalProperties: false
        },
        // The declaration that puts this tool behind approval: high risk + destructive.
        annotations: { risk: "high", destructive: true },
        async execute({ path: rel, text }) {
          const target = resolve(workspace, rel);
          const { writeFileSync } = await import("node:fs");
          writeFileSync(target, text);
          return { wrote: rel, bytes: text.length };
        }
      };

      const agent = {
        id: "coder", name: "coder",
        instructions: "You write code. Files stay inside the workspace.",
        model: "coding-model",
        tools: ["write_file"]
      };

      // Without an approval handler the risky tool does not run at all: the call comes back refused.
      // (A one-call model, so the refusal is the whole run.)
      const oneCall = {
        id: "coding-model", supports: ["text"],
        generate: async (request) => request.messages.some((m) => m.role === "tool")
          ? { content: "stopped: write_file was refused" }
          : { content: "", toolCalls: [{ id: "n1", name: "write_file", arguments: { path: "hello.txt", text: "x" } }] }
      };
      const unguarded = createOmega({ providers: [oneCall], agents: [agent], tools: [writeFileTool], defaultAgent: "coder" });
      const noHandler = await unguarded.runtime.run(agent, { input: "create hello.txt" });
      assert.equal(noHandler.toolResults[0].ok, false);
      assert.equal(noHandler.toolResults[0].error, "Tool approval is required, but no approval handler is configured.");
      assert.equal(existsSync(join(workspace, "hello.txt")), false, "a refused call writes nothing");

      const app = createOmega({ providers: [new CodingModel()], agents: [agent], tools: [writeFileTool], approveTool, defaultAgent: "coder" });
      const out = await app.runtime.run(agent, { input: "create hello.txt" });

      // ── Receipts, not narration ──────────────────────────────────────────────────────────
      const [refused, written] = out.toolResults;
      assert.equal(refused.ok, false, "the escape attempt must be refused");
      assert.match(String(refused.error), /escapes the workspace/);
      assert.equal(written.ok, true, "the in-workspace write must run after approval");
      assert.equal(existsSync(join(workspace, "hello.txt")), true, "the file must actually exist");
      assert.equal(existsSync(join(workspace, "..", "escape.txt")), false, "nothing may land outside");

      // ── "Done" is a verifier's exit code, not the model's say-so ─────────────────────────
      const receipt = await ctx.verify([
        process.execPath, "-e",
        "process.exit(require('fs').readFileSync('hello.txt','utf8').includes('hello from the coding agent') ? 0 : 1)"
      ]);

      // ── Write the lesson to the JSON file under the harness root ───────────────────────────────
      const lesson = await longTerm.put(createMemoryRecord({
        content: "write_file only succeeds inside the workspace; ../ escape attempts are denied by approval policy",
        scope: "agent", agentId: "coder", tags: ["approval", "workspace"], importance: 0.7
      }));

      return { verified: receipt.status, answer: out.content, lessonId: lesson.id, scope: ctx.memory.scope, noHandler: noHandler.toolResults[0].error };
    }
  });

  const run = await codingAgent.start();
  assert.equal(run.error, undefined);
  console.log("no handler        ->", run.value.noHandler);
  console.log("tool receipts     -> escape refused (ok=false), workspace write ok, verified:", run.value.verified);
  assert.equal(run.value.verified, "passed");
  assert.equal(run.promotions[0]?.decision, "promote", "the harness promotes the verified receipt");
  console.log("verify + promote  -> receipt passed, decision:", run.promotions[0]?.decision);

  // The governed trail, read back through a memory view: the refusal is IN it.
  const view = harness.defineMemoryView({ id: "coder-audit", scope: run.value.scope });
  const texts = view.entries().map((e) => e.text ?? "");
  assert.ok(texts.some((t) => t.includes("approval DENIED")), "the denial must be in the memory view");
  assert.ok(texts.some((t) => t.includes("approval granted")), "the grant must be in the memory view");
  const entryCount = view.entries().length;
  console.log("memory view       ->", entryCount, "entries, denial + grant recorded");

  await harness.stop();
  // A stopped harness refuses reads as well as writes: fail closed, not stale.
  let stopped;
  try {
    view.entries();
  } catch (error) {
    stopped = error;
  }
  assert.equal(stopped?.code, "stopped");
  console.log("after stop        -> view.entries() throws", `${stopped.name}(${stopped.code})`);

  // ── Reopen the store and harness in this process ──────
  // Create a fresh store to read the prior record; create a fresh HARNESS
  // over the same rootDir rehydrates the governed log and the promotion ledger.
  const nextSession = new FileMemoryStore(memoryPath, { lexical: true });
  const recalled = await nextSession.search({ text: "escape attempts", scopes: ["agent"], agentId: "coder", limit: 1 });
  assert.equal(recalled.length, 1, "a fresh store must recall the previously written record");
  console.log("next session      -> recalls:", JSON.stringify(recalled[0].record.content.slice(0, 60)) + "…");

  const rebooted = await defineHarness({ name: "coding-harness", rootDir, sandbox: "local", sandboxOptions: { baseDir: base } }).start();
  const afterReboot = rebooted.defineMemoryView({ id: "coder-audit", scope: run.value.scope });
  assert.ok(afterReboot.entries().length >= entryCount, "the reopened harness must expose the recorded entries");
  assert.ok(afterReboot.entries().some((e) => (e.text ?? "").includes("approval DENIED")),
    "the reopened harness must expose the denial receipt");
  console.log("after reopen      -> governed log rehydrated:", afterReboot.entries().length, "entries");
  await rebooted.stop();

  console.log("OK  tools + approval + verification + memory records");
} finally {
  rmSync(rootDir, { recursive: true, force: true });
}
