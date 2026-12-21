// Tutorial "Build a governed coding agent", step 3: run the agent as a governed process. It works
// on a copy of the project in a scratch workspace, its tokens are charged to a budget, and "done"
// is the exit code of `node test.mjs`, not the model's answer. The fix reaches the project only
// after the check passes.
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineHarness, type HarnessHandle } from "@omega/core";
import { codingApp, TASK } from "./01-sandbox.ts";
import { projectPolicy, type Decision } from "./02-approval.ts";
import { createProject, tempDir } from "./project.ts";

export async function startHarness(home: string) {
  mkdirSync(join(home, "workspaces"), { recursive: true });
  return defineHarness({
    name: "coding-desk",
    rootDir: join(home, "state"), // (1)
    sandboxOptions: { baseDir: join(home, "workspaces") },
    sandbox: "local"
  }).start();
}

export function defineCoder(harness: HarnessHandle, project: string, model: string, task = TASK) {
  return harness.defineAgentProcess({
    name: "coder",
    duty: "make node test.mjs pass without changing the test",
    budget: { maxTokens: 20_000 }, // (2)
    main: async (ctx) => {
      const workspace = ctx.workspace.rootDir;
      cpSync(project, workspace, { recursive: true }); // (3)
      const decisions: Decision[] = [];
      const policy = projectPolicy((decision) => {
        decisions.push(decision);
        const verdict = decision.approved ? "approved" : "denied";
        ctx.memory.append({ text: `${verdict}: ${decision.tool} ${decision.target}` }); // (4)
      });
      const result = await codingApp(workspace, model, policy).run(task);
      ctx.recordSpend({ tokens: result.usage?.totalTokens ?? 0 });

      const receipt = await ctx.verify([process.execPath, "test.mjs"]); // (5)
      if (receipt.status === "passed") {
        cpSync(join(workspace, "src"), join(project, "src"), { recursive: true }); // (6)
      }
      return { answer: result.content, decisions, scope: ctx.memory.scope };
    }
  });
}

export async function main(model = "openai:gpt-4o-mini", home = tempDir("omega-coder-")) {
  const project = await createProject(join(home, "project"));
  const harness = await startHarness(home);
  try {
    const run = await defineCoder(harness, project, model).start();
    console.log(`process: ${run.record.status}`);
    console.log(`receipt: ${run.receipts.map((receipt) => receipt.status).join(", ")}`);
    console.log(`promotion: ${run.promotions.map((decision) => decision.decision).join(", ")}`);
    console.log(`tokens charged: ${run.record.spend.tokens} of 20000`);
    const code = readFileSync(join(project, "src", "math.mjs"), "utf8").trim();
    console.log(`project src/math.mjs: ${code}`);
    return { run, project, home };
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { home } = await main(process.argv[2]);
  console.log(`the project and the harness state are kept in ${home}`);
}
