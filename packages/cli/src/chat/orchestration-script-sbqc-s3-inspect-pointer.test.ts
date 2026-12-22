/**
 * sandbox journey (sbqc), step 3: a finished script run points to `/scripts inspect` for this run.
 *
 * - (a) The tool row summary, the full-screen outcome line and the line-mode card of a Docker run carry
 *   `Inspect: /scripts inspect <runId>` with the run's own id.
 * - (b) Running the pointed command opens the same run (journal on disk).
 * - (c) A failed run carries the pointer too.
 * - (d) The worked-for separator puts the pointer beside the `/verbose` receipt hint.
 *
 * No model or provider is called. Runs use the inline host, or a host that reports a Docker receipt.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileOmegaDurableTaskJournalStore,
  type JsonObject,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { orchestrationScriptOutcomeLines } from "./orchestration-script-outcome.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, RUN_B, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import {
  PRIMES_SCRIPT,
  createDockerReceiptTestHost,
} from "./orchestration-script-sbux2.test-helper.js";
import { renderToolResultCard } from "./stream-records.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";
import { formatWorkedSeparator } from "./tui/turn-summary.js";

const TOOL = "run_orchestration_script";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function run(
  root: string,
  runId: string,
  script: string,
  host = createDockerReceiptTestHost(),
): Promise<JsonObject> {
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => new FakeLaneLauncher(),
    getSubagents: () => TEST_ROSTER,
    openJournal: (id) => new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, id)),
    journalPath: (id) => orchestrationJournalPath(root, id),
    host,
    env: {},
    newRunId: () => runId,
  });
  return (await tool.execute({ script }, {
    sessionId: "sbqc-s3",
    userId: "operator",
  } as ToolExecutionContext)) as JsonObject;
}

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-sbqc-s3-"));
  roots.push(root);
  return root;
}

async function scripts(root: string, line: string): Promise<string> {
  let text = "";
  const io = {
    stdout: {
      write: (chunk: string) => {
        text += chunk;
        return true;
      },
    },
  } as never;
  const [command] = createOrchestrationScriptSlashCommands<Record<string, never>>({
    io,
    json: false,
    workspaceRoot: root,
    getRuns: () => undefined,
  });
  await command!.run(line, {});
  return text;
}

describe("sbqc s3: the finished run points to /scripts inspect", () => {
  it("RED s3-pointer: summary, outcome line and line-mode card carry the inspect pointer with this run's id", async () => {
    const content = await run(workspace(), RUN_A, PRIMES_SCRIPT);
    expect(content).toMatchObject({ ok: true, status: "done", result: { sum: 639 } });
    const pointer = `Inspect: /scripts inspect ${RUN_A}`;
    expect(summarizeToolResult(TOOL, content, true)).toContain(pointer);
    expect(orchestrationScriptOutcomeLines(TOOL, content)[0]).toBe(
      `done · ran in docker · network off · ${pointer}`,
    );
    expect(renderToolResultCard({ id: "call-row", name: TOOL, ok: true, content })).toContain(
      pointer,
    );
  });

  it("RED s3-resolves: the pointed command opens the same run", async () => {
    const root = workspace();
    const content = await run(root, RUN_A, PRIMES_SCRIPT);
    const line = /Inspect: (\/scripts inspect \S+)/u.exec(
      summarizeToolResult(TOOL, content, true) ?? "",
    )?.[1];
    expect(line, "no pointer on the summary").toBeDefined();
    expect(await scripts(root, line!)).toContain(`Orchestration script run ${RUN_A}`);
  });

  it("RED s3-failed: a failed run carries the pointer on its outcome line", async () => {
    const content = await run(
      workspace(),
      RUN_B,
      'throw new Error("totals did not add up");',
      createInlineInterpreterHost() as ReturnType<typeof createDockerReceiptTestHost>,
    );
    expect(content).toMatchObject({ status: "failed" });
    expect(orchestrationScriptOutcomeLines(TOOL, content)[0]).toContain(
      `Inspect: /scripts inspect ${RUN_B}`,
    );
  });

  it("RED s3-separator: the worked-for separator puts the pointer beside the /verbose hint", () => {
    const line = formatWorkedSeparator({
      elapsedMs: 25_000,
      tools: 1,
      agents: 0,
      inspectPointer: `Inspect: /scripts inspect ${RUN_A}`,
    });
    expect(line).toBe(
      `─ worked 25s · 1 tool · Inspect: /scripts inspect ${RUN_A} · /verbose for the receipt ─`,
    );
  });
});
