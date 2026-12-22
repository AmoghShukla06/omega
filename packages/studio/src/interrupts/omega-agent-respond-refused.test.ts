// a harness approval row (an Omega agent's durable approval, listing exact calls in `input.requests`) resumes
// with one true or false per call, so it takes approve or reject only: its `decisions` say so, respond and edits are
// 422 before anything is decided, and approve still resumes across a restart and runs the guarded edit once.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { functionModel } from "@omega/core/testing";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(root: string) {
  const entry = omegaAgentEntry({ id: "guarded", name: "Guarded", create: () => createOmegaAgent({ workspaceRoot: root,
    durableApprovals: true, provider: functionModel({ id: "guarded-scripted", stream: true, respond(request) {
      return request.messages.some((m) => m.role === "tool") ? "Guarded edit complete." : { toolCalls: [
        { id: "count-once", name: "workspace_edit", arguments: { path: "counter.txt", oldText: "counter:", newText: "counter:1" } }
      ] };
    } }) }) });
  const store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore: store, project: { root, name: "Guarded", source: "manifest", secretValues: [], entries: [
    { id: "guarded", kind: "omega-agent", label: "Guarded", source: { module: "guarded.ts", export: "guarded" }, body: omegaAgentEntryKind.load(entry) }
  ] } });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), url: server.url, token: server.token, async close() { await server.close(); store.close(); } };
}

it("a harness approval takes approve or reject only; respond and edits get 422 and approve resumes after a restart", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-agent-respond-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "counter.txt"), "counter:");
  const first = await start(root);
  const thread = await first.client.createThread({ entryId: "guarded" });
  const waiting = await first.client.sendChatMessage(thread.id, { message: "Increment exactly once" });
  expect(waiting.status).toBe("waiting");
  const listed = (await listInterrupts(first.client, { runId: waiting.id })).interrupts[0]!;
  expect(listed.kind).toBe("approval");
  expect(listed.decisions).toEqual(["approve", "reject"]);
  await first.close();

  const second = await start(root); cleanups.push(second.close);
  const interrupt = (await listInterrupts(second.client, { runId: waiting.id })).interrupts[0]!;
  expect(interrupt.decisions).toEqual(["approve", "reject"]);
  await expect(resolveInterrupt(second.client, interrupt.id, { decision: "respond", response: "Use a different file." }))
    .rejects.toMatchObject({ status: 422, code: "invalid_decision" });
  await expect(resolveInterrupt(second.client, interrupt.id, { decision: "approve", edits: { path: "other.txt" } }))
    .rejects.toMatchObject({ status: 422, code: "invalid_decision" });
  expect(await readFile(path.join(root, "counter.txt"), "utf8")).toBe("counter:");
  expect((await listInterrupts(second.client, { runId: waiting.id, status: "pending" })).interrupts.map((row) => row.id)).toEqual([interrupt.id]);

  // The run's own resume route refuses the same edit or instruction in a raw approval value.
  for (const value of [
    { approved: true, arguments: { path: "other.txt", oldText: "x", newText: "y" } },
    { approved: false, response: "Do not touch counter.txt." }
  ]) {
    const raw = await fetch(`${second.url}/studio/v1/runs/${encodeURIComponent(waiting.id)}/resume`, {
      method: "POST", headers: { authorization: `Bearer ${second.token}`, "content-type": "application/json" },
      body: JSON.stringify({ checkpointId: interrupt.checkpointId, metadata: { workflowApprovals: { [interrupt.key]: value } } })
    });
    expect(raw.status).toBeGreaterThanOrEqual(400);
    expect(raw.status).toBeLessThan(500);
  }
  expect(await readFile(path.join(root, "counter.txt"), "utf8")).toBe("counter:");

  await resolveInterrupt(second.client, interrupt.id, { decision: "approve", reason: "One guarded edit" });
  expect((await second.client.join(waiting.id)).status).toBe("succeeded");
  expect(await readFile(path.join(root, "counter.txt"), "utf8")).toBe("counter:1");
}, 60_000);
