/**
 * Cookbook 44: a governed agent process that survives a hard kill, under a budget.
 *
 * A nightly report writer runs as a governed process in a harness with a root directory. It asks the
 * model for a one-line status report, records the tokens against its budget and keeps the draft in
 * durable memory. Then its host process is killed with SIGKILL. The next boot on the same directory
 * finds the process still marked running, with its spend and its draft. The recovery step marks it
 * failed, and a new process finishes the job from the saved draft without calling the model again: it
 * writes the report in its sandbox, verifies the file by running a check, and stores it as an artifact.
 * A second process, a page scanner that pays per page, is killed by its budget part-way through.
 *
 * Keyless by default (a scripted model). With OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for
 * Gemini on Vertex AI) the one model call, made by the process that is later killed, goes to that model.
 *
 *     node examples/cookbook/44-crash-recovering-governed-process/index.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineHarness, runAgent } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. Boot a harness on a root directory. With rootDir set, the process table, the memory log, the
//    artifacts and the promotion ledger are written to disk, and the next boot on the same path reads
//    them back. Sandbox workspaces go in a directory of their own.
export async function bootHarness(root) {
  const sandboxes = join(root, "sandboxes");
  mkdirSync(sandboxes, { recursive: true });
  return defineHarness({ name: "report-desk", rootDir: join(root, "state"), sandboxOptions: { baseDir: sandboxes }, sandbox: "local" }).start();
}

// 2. The report writer: a governed process around one model call. The model turns tonight's numbers
//    into a one-line report. `main` gets a context whose calls go through the harness: spend is charged
//    to the process budget, memory is scoped to the process and kept on disk, commands run in the
//    process's own sandbox workspace, a check's exit code becomes a receipt, and files become
//    hash-addressed artifacts. The model call itself is plain runAgent; its tokens are reported here.
export const METRICS = { ticketsOpened: 42, ticketsClosed: 39, p95FirstResponseMinutes: 18, incidents: 1 };
export const SCRIPTED_USAGE = { inputTokens: 180, outputTokens: 24, totalTokens: 204 };

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-reporter",
      turns: [{ content: "Closed 39 of 42 new tickets; p95 first response 18 min; 1 incident.", usage: SCRIPTED_USAGE }]
    },
    maxCalls: 1
  });
}

const WRITE_REPORT = "require('fs').writeFileSync('report.md', '# Support status\\n\\n' + process.argv[1] + '\\n')";
const CHECK_REPORT =
  "const text = require('fs').readFileSync('report.md', 'utf8'); process.exit(text.startsWith('# Support status\\n\\n') && text.trim().length > 20 ? 0 : 1)";

export function defineReportWriter(harness, { model, recoveredDraft, afterDraft, budget = { maxTokens: 4_000 } } = {}) {
  return harness.defineAgentProcess({
    name: "report-writer",
    duty: "write tonight's support status report",
    scopes: ["reports:write"],
    budget,
    main: async (ctx) => {
      let draft = recoveredDraft;
      if (draft === undefined) {
        const answer = await runAgent(
          { name: "Reporter", instructions: "Write a one-line support status report from the metrics. No preamble.", model: model.id },
          `Metrics: ${JSON.stringify(METRICS)}`,
          { providers: [model] }
        );
        ctx.recordSpend({ tokens: answer.usage?.totalTokens ?? 0 }); // throws budget_exceeded past maxTokens
        draft = answer.content.trim();
        ctx.memory.append({ text: draft, data: { usage: answer.usage ?? null } }, { tags: ["draft"] });
      }
      await afterDraft?.(ctx);
      await ctx.exec({ command: process.execPath, args: ["-e", WRITE_REPORT, draft] });
      const receipt = await ctx.verify([process.execPath, "-e", CHECK_REPORT]);
      const [artifact] = await ctx.artifacts.store(["report.md"]);
      return { draft, reusedDraft: recoveredDraft !== undefined, verified: receipt.status, artifact };
    }
  });
}

// 3. A budget with no model: a scanner that pays per page. The page whose cost crosses maxCostUsd
//    kills the process, and the throw unwinds main before that page is recorded.
export function defineScanner(harness, { pages = 5, costPerPageUsd = 0.02, maxCostUsd = 0.05 } = {}) {
  return harness.defineAgentProcess({
    name: "page-scanner",
    duty: "scan an uploaded contract, paying per page",
    budget: { maxCostUsd },
    main: async (ctx) => {
      for (let page = 1; page <= pages; page += 1) {
        ctx.recordSpend({ costUsd: costPerPageUsd });
        ctx.memory.append({ text: `scanned page ${page}` });
      }
      return { scanned: pages };
    }
  });
}

// 4. The crash. worker.mjs boots the harness on the same directory, starts the report writer and
//    prints once the draft is in memory; `afterDraft` then never returns, and this kills it.
export async function crashDuringReport(root) {
  const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
  const child = spawn(process.execPath, [worker, root], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const drafted = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]));
    });
    exited.then(({ code, signal }) => reject(new Error(`worker.mjs exited (${code ?? signal}) before drafting: ${out}`)));
  });
  child.kill("SIGKILL");
  return { ...drafted, signal: (await exited).signal };
}

// 5. Recovery at boot. `main` was a function in the dead process, so nothing can resume it. What
//    survived is the record: the process is still "running", with the spend and memory it wrote.
//    Mark every process that is running at boot as failed, and pick up the draft it left.
export function recoverAfterCrash(harness) {
  const orphans = harness.os.processes
    .listProcesses({ status: "running" })
    .map((record) => harness.os.processes.fail(record.ref.id, "host died while running; main() is not resumed"));
  const ids = new Set(orphans.map((record) => record.ref.id));
  const drafts = harness.os.memory.list().filter((event) => event.tags?.includes("draft") && ids.has(event.producer.processId));
  return { orphans, draft: drafts.at(-1)?.content?.text };
}

// 6. The drill: crash, reboot, recover, finish, run the scanner, then boot once more to read the table.
export async function runDrill({ root = realpathSync(tempDir("omega-cookbook-44-")) } = {}) {
  const crash = await crashDuringReport(root);

  const harness = await bootHarness(root);
  const atBoot = harness.os.processes.listProcesses().map(summarize);
  const recovery = recoverAfterCrash(harness);
  const model = recovery.draft === undefined ? createModel() : undefined; // only if the draft was lost
  const rerun = await defineReportWriter(harness, { model, recoveredDraft: recovery.draft }).start();
  const report = await harness.os.artifacts.getText(rerun.value.artifact);
  const integrity = await harness.os.artifacts.verify(rerun.value.artifact);
  const scan = await defineScanner(harness).start();
  const orphanWorkspaceLeft = existsSync(crash.workspace);
  await harness.stop();

  const again = await bootHarness(root);
  const finalTable = again.os.processes.listProcesses().map(summarize);
  const ledger = again.os.promotion.ledger.list().map((entry) => entry.decision.decision);
  await again.stop();

  return { root, crash, atBoot, recovery, rerun, report, integrity, scan, orphanWorkspaceLeft, finalTable, ledger };
}

const summarize = (record) => ({
  id: record.ref.id,
  name: record.identity.role,
  status: record.status,
  spend: { tokens: record.spend.tokens, costUsd: record.spend.costUsd },
  ...(record.endReason !== undefined ? { endReason: record.endReason } : {})
});

if (isMain(import.meta.url)) {
  const run = await runDrill();
  const orphan = run.atBoot.find((record) => record.id === run.crash.processId);
  console.log(`crash: report-writer was killed (${run.crash.signal}) after drafting`);
  console.log(`boot: ${run.atBoot.length} process in the table, report-writer ${orphan.status}, tokens=${orphan.spend.tokens}`);
  console.log(`recover: marked ${run.recovery.orphans.map((record) => record.status).join(", ")}; draft recovered from memory: ${run.recovery.draft !== undefined}`);
  console.log(`rerun: ${run.rerun.record.status}, reused draft=${run.rerun.value.reusedDraft}, check ${run.rerun.value.verified}, promotion ${run.rerun.promotions[0].decision}`);
  console.log(`artifact: ${run.integrity.status}, ${run.report.split("\n").length - 1} lines`);
  console.log(`report: ${run.rerun.value.draft}`);
  console.log(`scanner: ${run.scan.record.status} (${run.scan.error.code}), spent $${run.scan.record.spend.costUsd.toFixed(2)}`);
  console.log(`crashed workspace left on disk: ${run.orphanWorkspaceLeft}`);
  console.log(`next boot: ${run.finalTable.map((record) => `${record.name}=${record.status}`).join(", ")}; ledger: ${run.ledger.join(", ")}`);
}
