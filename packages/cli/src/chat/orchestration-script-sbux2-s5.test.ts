/**
 * sandbox journey, step 5 (ome74sbux2): `/scripts` list and inspect.
 *
 * - (a) A list row labels its lane counts with the word "lane", so a done run does not read "done · … · 0 done".
 * - (b) Inspect says the operator approver as "approved by you (operator)".
 * - (c) Inspect marks the shortened image digest as shortened and points to --json for the full digest.
 * - (d) `/scripts inspect last` opens the newest run without retyping its id.
 * - (e) List rows carry their row number, and `/scripts inspect 2` opens the second row: the failed run, with its
 *   reason and error.
 *
 * Runs use the inline host, or a host that reports a Docker receipt, with journals on disk in a temp workspace. No
 * model or provider is called.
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
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { recordOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import {
  FakeLaneLauncher,
  RUN_A,
  RUN_B,
  RUN_C,
  TEST_ROSTER,
} from "./orchestration-script.test-helper.js";
import {
  DOCKER_SANDBOX_RECEIPT,
  PRIMES_SCRIPT,
  createDockerReceiptTestHost,
  sleep,
} from "./orchestration-script-sbux2.test-helper.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ome74sbux2-s5-"));
  roots.push(root);
  return root;
}

const IDENTITY = { sessionId: "ome74sbux2-s5", userId: "fixture-operator" };

function buildTool(
  root: string,
  runId: string,
  host: OrchestrationInterpreterHost = createInlineInterpreterHost(),
) {
  return createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => new FakeLaneLauncher(),
    getSubagents: () => TEST_ROSTER,
    openJournal: (id) => new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, id)),
    journalPath: (id) => orchestrationJournalPath(root, id),
    host,
    env: {},
    newRunId: () => runId,
  });
}

/** Runs `script` as an operator-approved call, so the journal records approver operator. */
async function runApproved(
  root: string,
  runId: string,
  script: string,
  host?: OrchestrationInterpreterHost,
): Promise<JsonObject> {
  const card = buildOrchestrationScriptCard({ script }, { env: {} });
  if (!card.ok) throw new Error(card.error);
  const toolCallId = `s5-${runId}`;
  recordOrchestrationScriptApproval(toolCallId, card, {
    sessionId: IDENTITY.sessionId,
    principalId: `user:${IDENTITY.userId}`,
  });
  return (await buildTool(root, runId, host).execute({ script }, {
    ...IDENTITY,
    toolCallId,
  } as unknown as ToolExecutionContext)) as JsonObject;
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

/** Two runs on disk: RUN_B failed with a script error (older), then RUN_C done on Docker (newest). */
async function twoRuns(): Promise<string> {
  const root = workspace();
  expect(
    await runApproved(root, RUN_B, 'phase("check");\nthrow new Error("totals did not add up");'),
  ).toMatchObject({ status: "failed" });
  await sleep(20);
  expect(
    await runApproved(root, RUN_C, PRIMES_SCRIPT, createDockerReceiptTestHost()),
  ).toMatchObject({ status: "done", result: { sum: 639 } });
  return root;
}

const rowOf = (list: string, runId: string): string =>
  list.split("\n").find((line) => line.includes(runId)) ?? "";

describe("s5 (a): list rows label the lane counts", () => {
  it("RED s5a: a done run that started no lane says so with the word lane, not '0 done'", async () => {
    const root = workspace();
    expect(await runApproved(root, RUN_A, PRIMES_SCRIPT)).toMatchObject({ status: "done" });
    const row = rowOf(await scripts(root, "/scripts list"), RUN_A);
    expect(row).toContain("done");
    expect(row).toMatch(/\b0 lanes\b|\bno lanes\b/iu);
    expect(row).not.toMatch(/· 0 done ·/u);
  });
});

describe("s5 (b): inspect says who approved the run", () => {
  it("RED s5b: an operator-approved run reads 'approved by you (operator)'", async () => {
    const root = workspace();
    await runApproved(root, RUN_A, PRIMES_SCRIPT);
    expect(await scripts(root, `/scripts inspect ${RUN_A}`)).toContain(
      "approved by you (operator)",
    );
  });

  it("GUARD s5b-auto: a run approved by the full-access mode does not say you approved it", async () => {
    const root = workspace();
    await buildTool(root, RUN_A).execute({ script: PRIMES_SCRIPT }, {
      ...IDENTITY,
      toolCallId: "s5-auto",
    } as unknown as ToolExecutionContext);
    const text = await scripts(root, `/scripts inspect ${RUN_A}`);
    expect(text).toMatch(/\bauto\b/u);
    expect(text).not.toMatch(/approved by you/iu);
  });
});

describe("s5 (c): inspect says the image digest is shortened", () => {
  it("RED s5c: the sandbox line marks the digest as shortened and points to --json for the full digest", async () => {
    const root = workspace();
    await runApproved(root, RUN_A, PRIMES_SCRIPT, createDockerReceiptTestHost());
    const text = await scripts(root, `/scripts inspect ${RUN_A}`);
    const sandbox = text
      .split("\n")
      .filter((line) => /\bdocker\b/u.test(line))
      .join("\n");
    expect(sandbox).toContain(DOCKER_SANDBOX_RECEIPT.image.slice(0, "node@sha256:".length + 12));
    expect(sandbox).toMatch(/\bshortened\b/iu);
    expect(text).toMatch(/--json[^\n]*\b(?:full|digest)\b|\b(?:full|digest)\b[^\n]*--json/iu);
  });

  it("GUARD s5c-full: the human view does not print the full digest; the JSON view does", async () => {
    const root = workspace();
    await runApproved(root, RUN_A, PRIMES_SCRIPT, createDockerReceiptTestHost());
    expect(await scripts(root, `/scripts inspect ${RUN_A}`)).not.toContain(
      DOCKER_SANDBOX_RECEIPT.image,
    );
    expect(await scripts(root, `/scripts inspect ${RUN_A} --json`)).toContain(
      DOCKER_SANDBOX_RECEIPT.image,
    );
  });
});

describe("s5 (d): inspect last", () => {
  it("RED s5d: '/scripts inspect last' opens the newest run", async () => {
    const root = await twoRuns();
    const text = await scripts(root, "/scripts inspect last");
    expect(text).toContain(`Orchestration script run ${RUN_C}`);
    expect(text).not.toContain(`Orchestration script run ${RUN_B}`);
  });
});

describe("s5 (e): the failed run is reachable by its row number", () => {
  it("RED s5e-numbers: each list row shows its row number", async () => {
    const root = await twoRuns();
    const list = await scripts(root, "/scripts list");
    // The number leads the row ("1. osr-…", "[1] osr-…") or is marked as a row number ("#1", "(1)").
    const numbered = (n: number) =>
      new RegExp(`^\\s*(?:#|\\[)?${n}(?:[.):\\]]|\\s)|#${n}\\b|\\[${n}\\]|\\(${n}\\)`, "u");
    expect(rowOf(list, RUN_C)).toMatch(numbered(1));
    expect(rowOf(list, RUN_B)).toMatch(numbered(2));
  });

  it("RED s5e-inspect: '/scripts inspect 2' opens the second row, the failed run, with its reason and error", async () => {
    const root = await twoRuns();
    const text = await scripts(root, "/scripts inspect 2");
    expect(text).toContain(`Orchestration script run ${RUN_B}`);
    expect(text).toMatch(/\bfailed\b/u);
    expect(text).toContain("script_error");
    expect(text).toContain("totals did not add up");
  });

  it("GUARD s5e-id: inspecting by the full run id keeps working", async () => {
    const root = await twoRuns();
    expect(await scripts(root, `/scripts inspect ${RUN_B}`)).toContain(
      `Orchestration script run ${RUN_B}`,
    );
  });
});
