import { describe, expect, it } from "vitest";
import {
  callTool, createLaneFixture, fail, readFixtureTool, reply, ScriptedProvider, settle,
} from "./lane-runtime-fixture.test-helper.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let round = 0; round < 400 && !predicate(); round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!predicate()) throw new Error("condition never held");
}

const parentHistory = [
  { role: "user" as const, content: "synthetic parent question" },
  { role: "assistant" as const, content: "synthetic parent answer" },
];

describe("background lane transcript capture", () => {
  it("a settled lane persists its own transcript (prompt, assistant turns, tool calls, tool results) on the task record", async () => {
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), reply("lane artifact")]);
    const fixture = await createLaneFixture({ provider, tools: [readFixtureTool()] });
    await expect(fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" }))
      .resolves.toMatchObject({ ok: true, id: "bg-1" });
    await settle(fixture.runtime);
    const task = fixture.runtime.tasks[0];
    expect(task?.status).toBe("done");
    const messages = task?.transcript?.messages ?? [];
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content).toContain("Task: inspect the fixture");
    expect(messages[1]).toMatchObject({ role: "assistant", toolCalls: [{ id: "call-1", name: "read_fixture" }] });
    expect(messages[2]).toMatchObject({ role: "tool", toolCallId: "call-1" });
    expect(messages[2]?.content).toContain("fixture body");
    expect(messages.at(-1)).toEqual({ role: "assistant", content: "lane artifact" });
    expect(task?.transcript?.attempts).toBe(1);
    const [durable] = await fixture.durableTasks();
    expect(durable?.transcript?.messages).toEqual(messages);
  });

  it("checkpoints a tool boundary while running and /resume-task continues from it", async () => {
    const gate = deferred();
    let secondModelCall = false;
    const finalReply = async () => {
      secondModelCall = true;
      await gate.promise;
      return { content: "old process should not finish" };
    };
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), finalReply]);
    const fixture = await createLaneFixture({ provider, tools: [readFixtureTool()] });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await until(() => secondModelCall);

    const durableDuringRun = await fixture.durable();
    const [checkpointed] = restoreBackgroundTaskRecords(durableDuringRun, { preserveRunning: true });
    expect(checkpointed?.transcript?.messages.some((message) => message.role === "tool" && message.content.includes("fixture body"))).toBe(true);

    fixture.runtime.detachForExit();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const resumed = await createLaneFixture({
      provider: new ScriptedProvider([reply("resumed artifact")]),
      tools: [readFixtureTool()],
      sessionStore: fixture.sessionStore,
      sessionRecord: await fixture.durable(),
    });
    expect(resumed.runtime.tasks[0]?.status).toBe("stale");
    await expect(resumed.runtime.resumeBackgroundTask("bg-1", false)).resolves.toContain("bg-1");
    await settle(resumed.runtime);
    expect(JSON.stringify(resumed.runtime.tasks[0]?.transcript)).toContain("fixture body");
    expect(resumed.runtime.tasks[0]).toMatchObject({ status: "done", result: "resumed artifact" });
  });

  it("the persisted transcript excludes the parent chat history the lane was launched with", async () => {
    const provider = new ScriptedProvider([reply("lane artifact")]);
    const fixture = await createLaneFixture({ provider, history: parentHistory });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await settle(fixture.runtime);
    // The lane itself saw the parent history ...
    expect(JSON.stringify(provider.requests[0])).toContain("synthetic parent question");
    // ... but its persisted transcript holds only its own conversation.
    const [durable] = await fixture.durableTasks();
    expect(JSON.stringify(durable?.transcript)).not.toContain("synthetic parent");
    expect(durable?.transcript?.messages).toHaveLength(2);
    expect(fixture.runtime.tasks[0]?.carriedTurns).toBe(1);
  });

  it("the transcript round-trips through the durable session record and restore", async () => {
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), reply("lane artifact")]);
    const fixture = await createLaneFixture({ provider, tools: [readFixtureTool()] });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await settle(fixture.runtime);
    const original = fixture.runtime.tasks[0]?.transcript;
    expect(original).toBeDefined();
    const restored = await createLaneFixture({
      provider: new ScriptedProvider([]),
      tools: [readFixtureTool()],
      sessionStore: fixture.sessionStore,
      sessionRecord: await fixture.durable(),
    });
    expect(restored.runtime.tasks[0]?.transcript).toEqual(original);
  });

  it("a failed lane keeps the transcript of its last committed turn", async () => {
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), fail("synthetic provider outage")]);
    const fixture = await createLaneFixture({ provider, tools: [readFixtureTool()] });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await settle(fixture.runtime);
    const task = fixture.runtime.tasks[0];
    expect(task?.status).toBe("failed");
    const messages = task?.transcript?.messages ?? [];
    expect(messages[0]?.content).toContain("Task: inspect the fixture");
    expect(messages.some((message) => message.role === "tool" && message.toolCallId === "call-1")).toBe(true);
    const [durable] = await fixture.durableTasks();
    expect(durable?.transcript?.messages).toEqual(messages);
  });
});
