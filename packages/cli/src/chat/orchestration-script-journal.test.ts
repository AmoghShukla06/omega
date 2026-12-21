import { InMemoryOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalRecordInput } from "@omega/core";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER, runTestScript, startTestRun, throwingLauncher, waitUntil } from "./orchestration-script.test-helper.js";

const load = () => import("./orchestration-script-journal.js");
const researcher = TEST_ROSTER.find((agent) => agent.id === "researcher")!;

describe("orchestration journal keys", () => {
  it("derives a step id from content and occurrence, not from call order or label", async () => {
    const { orchestrationAgentFingerprint, orchestrationCallStepId } = await load();
    const fingerprint = orchestrationAgentFingerprint(researcher);
    const first = orchestrationCallStepId({ agent: "researcher", prompt: "p", occ: 0 }, fingerprint);
    const again = orchestrationCallStepId({ agent: "researcher", prompt: "p", occ: 0 }, fingerprint);
    const second = orchestrationCallStepId({ agent: "researcher", prompt: "p", occ: 1 }, fingerprint);
    const keyed = orchestrationCallStepId({ agent: "researcher", prompt: "p", key: "k", occ: 0 }, fingerprint);
    expect(first).toBe(again);
    expect(first).toMatch(/^agent\/[0-9a-f]{32}\/0$/);
    expect(second).toBe(first.replace(/\/0$/, "/1"));
    expect(keyed).not.toBe(first);
  });

  it("keeps the fingerprint of an agent without a model or remote endpoint stable across upgrades", async () => {
    const { orchestrationAgentFingerprint } = await load();
    const { canonicalJson } = await import("./forged-tools.js");
    const { createHash } = await import("node:crypto");
    const before = createHash("sha256").update(canonicalJson({
      id: researcher.id,
      instructions: researcher.instructions,
      scope: researcher.scope,
      toolNames: researcher.toolNames ?? null,
      promptCaching: researcher.promptCaching ?? null
    }), "utf8").digest("hex");
    expect(researcher.model).toBeUndefined();
    expect(orchestrationAgentFingerprint(researcher)).toBe(before);
    expect(orchestrationAgentFingerprint({ ...researcher, model: "other/model" })).not.toBe(before);
  });

  it("changes the fingerprint when the agent's instructions change", async () => {
    const { orchestrationAgentFingerprint, orchestrationCallStepId } = await load();
    const edited = { ...researcher, instructions: `${researcher.instructions} Also be brief.` };
    expect(orchestrationAgentFingerprint(edited)).not.toBe(orchestrationAgentFingerprint(researcher));
    expect(orchestrationCallStepId({ agent: "researcher", prompt: "p", occ: 0 }, orchestrationAgentFingerprint(edited)))
      .not.toBe(orchestrationCallStepId({ agent: "researcher", prompt: "p", occ: 0 }, orchestrationAgentFingerprint(researcher)));
  });

  it("numbers identical calls 0 and 1 and keeps the key when only the label changes", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const snapshot = await runTestScript({
      script: "const a = await agent('same', { label: 'one' }); const b = await agent('same', { label: 'two' }); return [a, b];",
      launcher: new FakeLaneLauncher(),
      journal
    });
    expect(snapshot.status).toBe("done");
    const steps = (await journal.list({ stepKind: "activity", status: "succeeded" })).map((record) => record.stepId);
    expect(steps).toHaveLength(2);
    expect(steps[0]!.replace(/\/\d+$/, "")).toBe(steps[1]!.replace(/\/\d+$/, ""));
    expect(steps.map((step) => step.split("/")[2]).sort()).toEqual(["0", "1"]);
  });

  it("places the journal under the ignored .omega tree", async () => {
    const { orchestrationJournalPath } = await load();
    expect(orchestrationJournalPath("/work/repo", RUN_A)).toBe(path.join("/work/repo", ".omega", "orchestration-scripts", RUN_A, "journal.json"));
  });

  it("makes run ids that match the tool's runId pattern", async () => {
    const { newOrchestrationRunId } = await load();
    const ids = new Set(Array.from({ length: 20 }, () => newOrchestrationRunId()));
    expect(ids.size).toBe(20);
    for (const id of ids) expect(id).toMatch(/^osr-[a-z2-7]{16}$/);
  });
});

describe("orchestration journal records", () => {
  it("refuses the same idempotency key with a different input", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runTestScript({ script: "return await agent('p');", launcher: new FakeLaneLauncher(), journal });
    const [record] = await journal.list({ stepKind: "activity" });
    const tampered: OmegaDurableTaskJournalRecordInput = {
      taskId: record!.taskId, epochId: record!.epochId, stepId: record!.stepId, idempotencyKey: record!.idempotencyKey,
      stepKind: "activity", status: "succeeded", input: { ...(record!.input as object), prompt: "other" }, result: { text: "forged" }
    };
    await expect(journal.save(tampered)).rejects.toThrow(/identity conflict/);
  });

  it("writes the started record before launching and the terminal record with metadata.seq", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { handle } = await startTestRun({ script: "return await agent('p');", launcher, journal });
    await waitUntil(() => launcher.open.length === 1);
    const started = await journal.list({ stepKind: "activity" });
    expect(started.map((record) => record.status)).toEqual(["started"]);
    expect(started[0]!.taskId).toBe("omega-orchestration-script");
    expect(started[0]!.epochId).toBe(RUN_A);
    launcher.settlePrompt("p");
    await handle.settled;
    const terminal = await journal.list({ stepKind: "activity" });
    expect(terminal.map((record) => record.status)).toEqual(["succeeded"]);
    expect(terminal[0]!.metadata?.seq).toBe(0);
    const headers = await journal.list({ stepKind: "compute" });
    expect(headers.map((record) => record.stepId)).toContain("run/attempt/1");
  });

  it("feeds the script the journaled, truncated text, never the raw lane text", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const big = "x".repeat(40_000);
    const snapshot = await runTestScript({
      script: "const text = await agent('big'); return text.length;",
      launcher: new FakeLaneLauncher({ respond: () => ({ status: "succeeded", text: big }) }),
      journal
    });
    const [record] = await journal.list({ stepKind: "activity", status: "succeeded" });
    const result = record!.result as { text: string; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(snapshot.result).toBe(result.text.length);
  });

  it("loads deliverable outcomes in seq order and the next attempt number", async () => {
    const { loadOrchestrationReplay } = await load();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runTestScript({
      script: "return await parallel(['a', 'b', 'c'], (p) => agent(p));",
      launcher: new FakeLaneLauncher(),
      journal
    });
    const replay = await loadOrchestrationReplay(journal, RUN_A, { retryFailed: true });
    expect(replay.attempt).toBe(2);
    expect(replay.nextSeq).toBe(3);
    expect(replay.deliverable.map((entry) => entry.seq)).toEqual([0, 1, 2]);
    expect(replay.deliverable.every((entry) => entry.outcome.ok)).toBe(true);
  });

  it("retryFailed false replays the latest attempt's failure, not the first", async () => {
    const { loadOrchestrationReplay } = await load();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const script =
      "const y = await agent('Y');" +
      "let x; try { x = await agent('X'); } catch (error) { x = 'caught:' + error.message; }" +
      "log(x); return [y, x];";
    const failWith = (text: string) => new FakeLaneLauncher({
      respond: (request) => request.prompt === "X" ? { status: "failed", error: text } : { status: "succeeded", text: `answer:${request.prompt}` }
    });
    const first = await runTestScript({ script, launcher: failWith("e1"), journal });
    expect(first.result).toEqual(["answer:Y", "caught:e1"]);
    const second = await runTestScript({ script, launcher: failWith("e2"), journal, retryFailed: true });
    expect(second.result).toEqual(["answer:Y", "caught:e2"]);
    const replay = await loadOrchestrationReplay(journal, RUN_A, { retryFailed: false });
    const failed = replay.deliverable.filter((entry) => !entry.outcome.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.seq).toBe(2);
    const never = throwingLauncher();
    const third = await runTestScript({ script, launcher: never, journal, retryFailed: false });
    expect(never.calls()).toBe(0);
    expect(third.result).toEqual(second.result);
    expect(third.logs).toEqual(second.logs);
  });
});
