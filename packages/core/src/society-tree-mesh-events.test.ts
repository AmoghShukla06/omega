import { describe, expect, it } from "vitest";
import {
  runSocietyTree,
  type Charter,
  type RunSocietyTreeOptions,
  type SocietyTreeStreamEvent,
} from "./society-tree.js";
import { functionModel } from "./testing.js";
import type { ModelRequest } from "./types.js";

const candidates = [
  { id: "agent-1-researcher", name: "Researcher", capabilities: "gathers information explores problem space" },
  { id: "agent-2-implementer", name: "Implementer", capabilities: "implements solution" },
  { id: "agent-3-critic", name: "Critic", capabilities: "reviews critiques correctness" },
];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function charter(goal: string, depthRemaining: number): Charter {
  return { goal, successCriteria: [goal], budget: { steps: 6, depthRemaining }, authorityScope: ["execute"] };
}

function userText(request: ModelRequest): string {
  return request.messages.filter((message) => message.role === "user").map(({ content }) =>
    typeof content === "string" ? content : content.map((part) => "text" in part ? String(part.text) : "").join("")
  ).join("\n");
}

function fixture(mesh: RunSocietyTreeOptions["mesh"], runId?: string, journalFailure?: Error) {
  const receiverStarted = deferred();
  const senderFinished = deferred();
  const callbackEvents: SocietyTreeStreamEvent[] = [];
  const journalEvents: SocietyTreeStreamEvent[] = [];
  const traceEvents: SocietyTreeStreamEvent[] = [];
  // Reuse society-mesh-recipients.test.ts's seated-lane setup, without a timing delay:
  // two communicating child nodes under a root, with exactly one sender lane.
  // Bolt's dependent lane stays seated until Acme has sent and finished.
  const model = functionModel({
    id: "mesh-event-scripted",
    respond: async (request) => {
      const goal = /^Society goal: (.*)$/mu.exec(userText(request))?.[1];
      if (goal !== undefined) {
        const subtasks = /Acme/u.test(goal)
          ? [{ id: "acme-1", objective: "Get the Acme price", role: "explore", dependsOn: [], successCriterion: "a price" }]
          : /Bolt/u.test(goal)
            ? [
                { id: "bolt-1", objective: "Get the Bolt price", role: "explore", dependsOn: [], successCriterion: "a price" },
                { id: "bolt-2", objective: "Write the Bolt quote", role: "implement", dependsOn: ["bolt-1"], successCriterion: "a quote" },
              ]
            : [{ id: "decide", objective: "Pick a supplier", role: "review", dependsOn: [], successCriterion: "one supplier" }];
        return { content: JSON.stringify({ mode: "society", rationale: "seated quote lanes", subtasks }) };
      }
      const task = /You are agent (\S+)\. Complete subtask ([^:]+):/u.exec(String(request.agent.instructions))?.[2];
      if (task === "acme-1") await receiverStarted.promise;
      if (task === "bolt-1") {
        receiverStarted.resolve();
        await senderFinished.promise;
      }
      return { content: task === undefined ? "ok" : `${task} done: unit price 12 EUR` };
    },
  });
  let id = 0;
  const run = runSocietyTree(charter("Pick a supplier", 2), candidates, { societyId: "mesh-root" }, {
    initialSubSocietyCharters: [charter("Quote supplier Acme", 1), charter("Quote supplier Bolt", 1)],
    ...(mesh !== undefined ? { mesh } : {}),
    ...(runId !== undefined ? { runId } : {}),
    clock: () => 0,
    nowIso: () => "2026-10-31T00:00:00.000Z",
    idGen: () => `mesh-event-${++id}`,
    afterNode: ({ goal }) => {
      if (goal === "Quote supplier Acme") senderFinished.resolve();
    },
    traceSink: traceEvents,
    journal: {
      append(event) {
        journalEvents.push(event);
        if (event.kind === "agent.mesh.message" && journalFailure !== undefined) throw journalFailure;
      },
    },
    onEvent: (event) => { callbackEvents.push(event); },
    runtimeOptions: { decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, askMember: false },
  });
  return { run, callbackEvents, journalEvents, traceEvents };
}

const sequences = (events: readonly SocietyTreeStreamEvent[]) => events.map((event) => event.sequence);

// Each run mints fresh random delegation task ids (not from idGen). Rename them by first appearance,
// so two runs compare exactly except for those values, and the reuse pattern still has to match.
function normalizedTaskIds(events: readonly SocietyTreeStreamEvent[]): SocietyTreeStreamEvent[] {
  const names = new Map<string, string>();
  return events.map((event) => {
    const taskId = event.metadata?.["taskId"];
    if (typeof taskId !== "string") return event;
    if (!names.has(taskId)) names.set(taskId, `task#${names.size + 1}`);
    return { ...event, metadata: { ...event.metadata, taskId: names.get(taskId)! } };
  });
}

// The live hook alone also receives a member progress event's text (run-society.ts narrates it), as a copy of the
// canonical event with metadata.text added. The trace, the journal and the result keep the canonical object, which
// records only the text's length. Every other live event is the canonical object itself.
function expectLiveStream(live: readonly SocietyTreeStreamEvent[], canonical: readonly SocietyTreeStreamEvent[]): void {
  expect(live).toHaveLength(canonical.length);
  expect(live.some((event) => event.kind === "agent.task.progress")).toBe(true);
  live.forEach((event, index) => {
    const base = canonical[index]!;
    if (event.kind !== "agent.task.progress") {
      expect(event).toBe(base);
      return;
    }
    expect(base.metadata?.["text"]).toBeUndefined();
    const { text, ...metadata } = event.metadata ?? {};
    expect(typeof text).toBe("string");
    expect((text as string).length).toBe(base.metadata?.["length"]);
    expect({ ...event, metadata }).toEqual(base);
  });
}

describe("society tree canonical mesh events", () => {
  it.each([undefined, "caller-mesh-run"])("retains mesh delivery in every canonical stream (runId: %s)", async (runId) => {
    const { run, callbackEvents, journalEvents, traceEvents } = fixture({ enabled: true }, runId);
    const result = await run;

    // Establish that a real cross-node delivery occurred before checking the defect.
    expect(result.mesh?.stats).toMatchObject({ delivered: 1, crossNode: 1, read: 1, unread: 0 });
    const meshEvents = result.events.filter((event) => event.kind === "agent.mesh.message");
    expect(meshEvents).toHaveLength(1);
    expect(meshEvents[0]?.runId).toBe(result.runId);
    expect(result.runId).toBe(runId ?? "mesh-event-1");
    expect(meshEvents[0]?.metadata?.["crossNode"]).toBe(true);
    expect(meshEvents[0]?.metadata?.["nodeTo"]).toBeTypeOf("string");
    expect(meshEvents[0]?.metadata?.["nodeTo"]).not.toBe(meshEvents[0]?.nodeId);

    const expectedSequences = result.events.map((_, index) => index);
    for (const stream of [result.events, callbackEvents, journalEvents, traceEvents]) {
      const sequence = sequences(stream);
      expect(new Set(sequence).size).toBe(sequence.length);
      expect(sequence.every((value, index) => index === 0 || value > sequence[index - 1]!)).toBe(true);
      expect(sequence).toEqual(expectedSequences);
      if (stream === callbackEvents) {
        expectLiveStream(stream, result.events);
      } else {
        expect(stream).toEqual(result.events);
        expect(stream.every((event, index) => event === result.events[index])).toBe(true);
      }
      expect(stream.every((event) => event.runId === result.runId)).toBe(true);
    }
  });

  it("rejects with the original journal failure on a mesh delivery", async () => {
    const failure = new Error("mesh journal unavailable");
    const { run, callbackEvents, journalEvents, traceEvents } = fixture({ enabled: true }, undefined, failure);

    await expect(run).rejects.toBe(failure);
    expect(journalEvents.filter((event) => event.kind === "agent.mesh.message")).toHaveLength(1);
    expect(journalEvents.at(-1)?.kind).toBe("agent.mesh.message");
    expect(callbackEvents.some((event) => event.kind === "agent.mesh.message")).toBe(false);
    expect(traceEvents).toEqual(journalEvents);
    expectLiveStream(callbackEvents, journalEvents.slice(0, -1));
  });

  it("keeps the event stream unchanged when mesh is omitted or disabled", async () => {
    const omitted = fixture(undefined);
    const omittedResult = await omitted.run;
    const disabled = fixture({ enabled: false });
    const disabledResult = await disabled.run;

    expect(omittedResult.mesh).toBeUndefined();
    expect(disabledResult.mesh).toBeUndefined();
    expect(omittedResult.events.length).toBeGreaterThan(0);
    expect(omittedResult.events.some((event) => event.kind === "agent.mesh.message")).toBe(false);
    expect(normalizedTaskIds(disabledResult.events)).toEqual(normalizedTaskIds(omittedResult.events));
    expect(sequences(disabledResult.events)).toEqual(disabledResult.events.map((_, index) => index));
    for (const stream of [omitted.journalEvents, omitted.traceEvents]) {
      expect(stream).toEqual(omittedResult.events);
    }
    expectLiveStream(omitted.callbackEvents, omittedResult.events);
    for (const stream of [disabled.journalEvents, disabled.traceEvents]) {
      expect(stream).toEqual(disabledResult.events);
    }
    expectLiveStream(disabled.callbackEvents, disabledResult.events);
  });
});
