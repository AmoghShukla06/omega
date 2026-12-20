import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "@omega/core";
import { callTool, createLaneFixture, readFixtureTool, reply, ScriptedProvider, settle, type ScriptStep } from "./lane-runtime-fixture.test-helper.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A read-only tool that blocks until the test releases it, so the lane is provably mid-run. */
function gatedTool(entered: () => void, release: Promise<void>): ToolDefinition {
  return {
    name: "read_fixture",
    description: "Read the synthetic fixture.",
    inputSchema: {},
    annotations: { readOnly: true, risk: "low", provenance: { kind: "local" } },
    execute: async () => {
      entered();
      await release;
      return { ok: true, content: "fixture body" };
    },
  } as ToolDefinition;
}

async function until(predicate: () => boolean): Promise<void> {
  for (let round = 0; round < 400 && !predicate(); round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!predicate()) throw new Error("condition never held");
}

const STEER = "also check the synthetic footer";

describe("steering a running background lane", () => {
  it("a message to a running lane folds in at its next tool-result boundary", async () => {
    const gate = deferred();
    let inTool = false;
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), reply("artifact with footer")]);
    const stdout: string[] = [];
    const fixture = await createLaneFixture({ provider, tools: [gatedTool(() => { inTool = true; }, gate.promise)], stdout });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await until(() => inTool);

    const result = await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: STEER, source: "operator" });
    expect(result).toMatchObject({ ok: true, mode: "steered", id: "bg-1", status: "running" });
    expect(result.ok && result.mode === "steered" ? result.receipt : "").toContain("bg-1");

    gate.resolve();
    await settle(fixture.runtime);
    const second = provider.requests[1] ?? [];
    const folded = second.filter((message) => message.role === "user" && String(message.content).includes(STEER));
    expect(folded).toHaveLength(1);
    expect(String(folded[0]?.content)).toContain("background lane bg-1");
    expect(String(folded[0]?.content)).toMatch(/operator/);
    // the steer lands AFTER the tool result it waited for
    const toolIndex = second.findIndex((message) => message.role === "tool");
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(second.indexOf(folded[0]!)).toBeGreaterThan(toolIndex);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done", result: "artifact with footer" });
    expect(fixture.runtime.tasks[0]?.executionReceipt?.attempts?.at(-1)?.steersDelivered ?? 1).toBe(1);
    expect(stdout.join("")).toContain("steer delivered to background lane bg-1");
  });

  it("a steer that misses the last boundary is reported not delivered with the /continue-task command", async () => {
    // Judge scope cut: no auto-continue on settle — the operator is told how to send it again.
    const gate = deferred();
    let inFinalReply = false;
    const finalReply: ScriptStep = async () => {
      inFinalReply = true;
      await gate.promise;
      return { content: "final artifact" };
    };
    const provider = new ScriptedProvider([finalReply]);
    const stdout: string[] = [];
    const fixture = await createLaneFixture({ provider, stdout });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await until(() => inFinalReply);

    const result = await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: STEER, source: "chat-agent" });
    expect(result).toMatchObject({ ok: true, mode: "steered", boundaryReachable: false });
    expect(result.ok && result.mode === "steered" ? result.receipt : "").toContain("/continue-task bg-1");

    gate.resolve();
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done", result: "final artifact" });
    expect(provider.requests).toHaveLength(1);
    expect(stdout.join("")).toContain(`not delivered — /continue-task bg-1 ${STEER}`);
  });

  it("persists a pending steer and delivers it after stale-lane resume", async () => {
    const gate = deferred();
    let inFinalReply = false;
    const finalReply: ScriptStep = async () => {
      inFinalReply = true;
      await gate.promise;
      return { content: "old artifact" };
    };
    const firstProvider = new ScriptedProvider([callTool("call-1", "read_fixture"), finalReply]);
    const fixture = await createLaneFixture({ provider: firstProvider, tools: [gatedTool(() => {}, Promise.resolve())] });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await until(() => inFinalReply);
    await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: STEER, source: "operator" });
    const [durable] = restoreBackgroundTaskRecords(await fixture.durable(), { preserveRunning: true });
    expect(durable?.pendingSteers).toEqual([{ text: STEER, display: STEER, source: "operator" }]);

    fixture.runtime.detachForExit();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const secondProvider = new ScriptedProvider([callTool("call-2", "read_fixture"), reply("resumed artifact")]);
    const resumed = await createLaneFixture({
      provider: secondProvider,
      tools: [readFixtureTool()],
      sessionStore: fixture.sessionStore,
      sessionRecord: await fixture.durable(),
    });
    await expect(resumed.runtime.resumeBackgroundTask("bg-1", false)).resolves.toContain("bg-1");
    await settle(resumed.runtime);
    expect(String(secondProvider.requests[1]?.at(-1)?.content)).toContain(STEER);
    expect(resumed.runtime.tasks[0]?.pendingSteers).toBeUndefined();
  });

  it("a cancelled lane drops its pending steers", async () => {
    const gate = deferred();
    let inTool = false;
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), reply("should not matter")]);
    const stdout: string[] = [];
    const fixture = await createLaneFixture({ provider, tools: [gatedTool(() => { inTool = true; }, gate.promise)], stdout });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await until(() => inTool);
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: STEER, source: "operator" }))
      .resolves.toMatchObject({ ok: true, mode: "steered" });

    await fixture.runtime.cancelBackgroundTask("bg-1", false);
    gate.resolve();
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]?.status).toBe("cancelled");
    expect(JSON.stringify(provider.requests)).not.toContain(STEER);
    const out = stdout.join("");
    expect(out).not.toContain("steer delivered to background lane bg-1");
    expect(out).not.toContain("not delivered");
  });
});
