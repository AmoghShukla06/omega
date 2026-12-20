import {
  createNonCanonicalOmegaExecutionCompositionAttestation,
  InMemoryDurableRunStore,
  isLiveOmegaExecutionCompositionAttestation,
  omegaExecutionCompositionAttestationToJson,
  parseOmegaExecutionCompositionAttestationJson,
  type AgentSpec,
  type JsonObject
} from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  CHAT_RSI_AGENT_SPEC_METADATA_KEY
} from "./rsi-session.js";
import {
  CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY,
  CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_MAX_ENTRIES,
  CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_METADATA_KEY,
  CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_PROTOCOL,
  createChatSessionRuntime,
  persistChatExecutionCompositionAttestation,
  persistTranscriptToRecord,
  restoreChatUsageAccounting,
  restoreChatExecutionCompositionAttestation,
  restoreChatExecutionCompositionObservationHistory,
  renderChatSessionStart
} from "./session-runtime.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
  tools: []
};

function observation(executionId: string) {
  return createNonCanonicalOmegaExecutionCompositionAttestation({
    executionId,
    surface: {
      surfaceName: "fixture",
      presentationMode: "fixture/v1",
      transportMode: "fixture/v1"
    },
    bypass: {
      kind: "direct-runtime",
      reason: "Session persistence fixture."
    }
  });
}

describe("chat session runtime", () => {
  it("uses a UUID-backed prefix for implicit sessions", async () => {
    const first = await createChatSessionRuntime({
      args: ["--project", "p1"],
      workspaceRoot: "/work/project",
      io: { sessionStore: new InMemoryDurableRunStore() },
      agent,
      rsiEnabled: false
    });
    const second = await createChatSessionRuntime({
      args: ["--project", "p1"],
      workspaceRoot: "/work/project",
      io: { sessionStore: new InMemoryDurableRunStore() },
      agent,
      rsiEnabled: false
    });

    expect(first.sessionId).toMatch(/^chat-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second.sessionId).toMatch(/^chat-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  it("creates a durable chat session runtime with explicit session and project ids", async () => {
    const store = new InMemoryDurableRunStore();
    const runtime = await createChatSessionRuntime({
      args: ["--session", "s1", "--project", "p1"],
      workspaceRoot: "/work/project",
      io: { sessionStore: store },
      agent,
      rsiEnabled: false
    });

    expect(runtime.sessionId).toBe("s1");
    expect(runtime.projectId).toBe("p1");
    expect(runtime.history).toEqual([]);
    expect(runtime.restoredTurns).toBe(0);
    expect(runtime.restoredInputHistory).toEqual([]);
    expect(runtime.lastAssistantMessage).toBe("");
    expect((await store.list()).at(0)?.metadata).toMatchObject({
      chatSessionId: "s1",
      projectId: "p1"
    });
  });

  it("keeps an incognito session entirely out of the injected durable store", async () => {
    const durableStore = new InMemoryDurableRunStore();
    const runtime = await createChatSessionRuntime({
      args: ["--session", "private-session", "--project", "project"],
      workspaceRoot: "/work/project",
      io: { sessionStore: durableStore },
      agent,
      rsiEnabled: false,
      incognito: true
    });

    expect(runtime.history).toEqual([]);
    expect(runtime.sessionRecord.id).not.toBe("");
    expect(await durableStore.list()).toEqual([]);
    expect(await runtime.sessionStore.list()).toHaveLength(1);
  });

  it("restores valid cumulative usage and saves transcript plus usage in one checkpoint", async () => {
    const store = new InMemoryDurableRunStore();
    const runtime = await createChatSessionRuntime({
      args: ["--session", "usage-session", "--project", "project"],
      workspaceRoot: "/work/project",
      io: { sessionStore: store },
      agent,
      rsiEnabled: false
    });
    const usage = {
      protocol: "omega-chat-session-usage/v1" as const,
      version: 1 as const,
      inputTokens: 120,
      outputTokens: 30,
      usd: 0.12,
      priced: true,
      unpricedTurns: 1,
      unpricedReasons: ["price unknown for this model"],
      billedTotalTokens: 160,
      billedTotalCostUsd: 0.12
    };
    await persistTranscriptToRecord(store, runtime.sessionRecord.id, [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" }
    ], usage);
    const restored = await createChatSessionRuntime({
      args: ["--session", "usage-session", "--project", "project"],
      workspaceRoot: "/work/project",
      io: { sessionStore: store },
      agent,
      rsiEnabled: false
    });
    expect(restored.restoredUsage).toEqual(usage);
    expect(restored.history).toHaveLength(2);
    expect(restoreChatUsageAccounting(restored.sessionRecord)).toEqual(usage);
  });

  it("falls back to zero when usage metadata is missing or malformed", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "bad-usage", workspaceId: "project" },
      metadata: {
        chatSessionId: "bad-usage",
        transcript: [{ role: "user", content: "hello" }],
        chatUsageAccounting: { protocol: "omega-chat-session-usage/v1", version: 1, inputTokens: "bad" }
      } as unknown as JsonObject
    });
    const runtime = await createChatSessionRuntime({
      args: ["--session", "bad-usage", "--project", "project"],
      workspaceRoot: "/work/project",
      io: { sessionStore: store },
      agent,
      rsiEnabled: false
    });
    expect(runtime.restoredUsage).toBeUndefined();
    expect(restoreChatUsageAccounting(record)).toBeUndefined();
  });

  it("detects changed instructions and tools when resuming a durable session", async () => {
    const store = new InMemoryDurableRunStore();
    await createChatSessionRuntime({
      args: ["--session", "drift-session", "--project", "project"],
      workspaceRoot: "/work/project",
      io: { sessionStore: store },
      agent,
      rsiEnabled: false
    });
    const resumed = await createChatSessionRuntime({
      args: ["--session", "drift-session", "--project", "project"],
      workspaceRoot: "/work/project",
      io: { sessionStore: store },
      agent: { ...agent, instructions: "Changed instructions.", tools: ["new_tool"] },
      rsiEnabled: false
    });
    expect(resumed.compositionDrift).toEqual({ changed: ["instructions", "tools"] });
  });

  it("restores transcript state but rejects an ungoverned legacy RSI spec", async () => {
    const promoted = { ...agent, instructions: "promoted instructions" };
    const store = new InMemoryDurableRunStore();
    await store.create({
      agent,
      input: { input: "", sessionId: "s2", workspaceId: "project" },
      metadata: {
        chatSessionId: "s2",
        transcript: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "first" },
          { role: "user", content: "again" },
          { role: "assistant", content: "second" }
        ],
        [CHAT_RSI_AGENT_SPEC_METADATA_KEY]: promoted
      } as unknown as JsonObject
    });

    const runtime = await createChatSessionRuntime({
      args: ["--session", "s2"],
      workspaceRoot: "/work/project",
      io: { sessionStore: store },
      agent,
      rsiEnabled: true
    });

    expect(runtime.projectId).toBe("project");
    expect(runtime.history).toHaveLength(4);
    expect(runtime.restoredTurns).toBe(2);
    expect(runtime.restoredInputHistory).toEqual(["hello", "again"]);
    expect(runtime.lastAssistantMessage).toBe("second");
    expect(runtime.restoredRsiSpec).toBeUndefined();
  });

  it("preserves the latest compatibility key and archives an integrity-validated observation", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "composition-session", workspaceId: "project" },
      metadata: { chatSessionId: "composition-session" }
    });
    const attestation = observation("direct-runtime-fixture");

    await expect(persistChatExecutionCompositionAttestation(
      store,
      record.id,
      attestation
    )).resolves.toBe(true);
    const stored = (await store.list()).find((item) => item.id === record.id)!;
    expect(restoreChatExecutionCompositionAttestation(stored)).toEqual(attestation);
    expect(stored.metadata?.[CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY])
      .toEqual(attestation);
    expect(restoreChatExecutionCompositionObservationHistory(stored)).toEqual({
      protocol: CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_PROTOCOL,
      version: 1,
      nextSequence: 2,
      entries: [{
        sequence: 1,
        executionId: attestation.executionId,
        canonicality: "non-canonical",
        archive: attestation
      }]
    });
    expect(JSON.stringify(stored.metadata)).not.toMatch(/alpha|benchmark|receipt/i);
  });

  it("rejects a malformed live observation without changing durable metadata", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "malformed-observation", workspaceId: "project" },
      metadata: { chatSessionId: "malformed-observation", keep: "valid" }
    });
    const attestation = observation("valid-observation");
    await expect(
      persistChatExecutionCompositionAttestation(store, record.id, attestation)
    ).resolves.toBe(true);
    const before = await store.get(record.id);
    const malformed = {
      ...attestation,
      executionId: "changed-after-sealing"
    };
    await expect(persistChatExecutionCompositionAttestation(
      store,
      record.id,
      malformed
    )).resolves.toBe(false);
    expect((await store.get(record.id))?.metadata).toEqual(before?.metadata);
    expect(restoreChatExecutionCompositionAttestation({
      ...before!,
      metadata: {
        ...before?.metadata,
        [CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY]: malformed
      } as unknown as JsonObject
    })).toBeUndefined();
  });

  it("appends every dispatch in invocation order without losing concurrent writes", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "multiple-dispatches", workspaceId: "project" },
      metadata: { chatSessionId: "multiple-dispatches" }
    });
    const observations = [
      observation("dispatch-1"),
      observation("dispatch-2"),
      observation("dispatch-3")
    ];

    await expect(Promise.all(observations.map((item) =>
      persistChatExecutionCompositionAttestation(store, record.id, item)
    ))).resolves.toEqual([true, true, true]);

    const stored = (await store.get(record.id))!;
    const history = restoreChatExecutionCompositionObservationHistory(stored);
    expect(history?.nextSequence).toBe(4);
    expect(history?.entries.map((entry) => ({
      sequence: entry.sequence,
      executionId: entry.executionId,
      canonicality: entry.canonicality
    }))).toEqual([
      { sequence: 1, executionId: "dispatch-1", canonicality: "non-canonical" },
      { sequence: 2, executionId: "dispatch-2", canonicality: "non-canonical" },
      { sequence: 3, executionId: "dispatch-3", canonicality: "non-canonical" }
    ]);
    expect(restoreChatExecutionCompositionAttestation(stored))
      .toEqual(observations[2]);
  });

  it("continues sequence order for a recovery dispatch from JSON-restored history", async () => {
    const firstStore = new InMemoryDurableRunStore();
    const firstRecord = await firstStore.create({
      agent,
      input: { input: "", sessionId: "recoverable", workspaceId: "project" },
      metadata: { chatSessionId: "recoverable" }
    });
    await persistChatExecutionCompositionAttestation(
      firstStore,
      firstRecord.id,
      observation("dispatch-before-recovery")
    );
    const persisted = (await firstStore.get(firstRecord.id))!;
    const restoredMetadata = JSON.parse(JSON.stringify(persisted.metadata)) as JsonObject;

    const recoveredStore = new InMemoryDurableRunStore();
    const recoveredRecord = await recoveredStore.create({
      agent,
      input: { input: "", sessionId: "recoverable", workspaceId: "project" },
      metadata: restoredMetadata
    });
    await expect(persistChatExecutionCompositionAttestation(
      recoveredStore,
      recoveredRecord.id,
      observation("dispatch-after-recovery")
    )).resolves.toBe(true);

    const history = restoreChatExecutionCompositionObservationHistory(
      (await recoveredStore.get(recoveredRecord.id))!
    );
    expect(history?.entries.map((entry) => [entry.sequence, entry.executionId]))
      .toEqual([
        [1, "dispatch-before-recovery"],
        [2, "dispatch-after-recovery"]
      ]);
    expect(history?.nextSequence).toBe(3);
  });

  it("retains only the newest 64 observations while preserving monotonic sequence", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "bounded-history", workspaceId: "project" },
      metadata: { chatSessionId: "bounded-history" }
    });
    const total = CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_MAX_ENTRIES + 6;
    for (let sequence = 1; sequence <= total; sequence += 1) {
      await expect(persistChatExecutionCompositionAttestation(
        store,
        record.id,
        observation(`dispatch-${sequence}`)
      )).resolves.toBe(true);
    }

    const history = restoreChatExecutionCompositionObservationHistory(
      (await store.get(record.id))!
    );
    expect(history?.entries).toHaveLength(
      CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_MAX_ENTRIES
    );
    expect(history?.entries.at(0)).toMatchObject({
      sequence: 7,
      executionId: "dispatch-7"
    });
    expect(history?.entries.at(-1)).toMatchObject({
      sequence: total,
      executionId: `dispatch-${total}`
    });
    expect(history?.nextSequence).toBe(total + 1);
  });

  it("rejects malformed prior history without erasing valid metadata", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "malformed-history", workspaceId: "project" },
      metadata: { chatSessionId: "malformed-history", keep: "valid" }
    });
    const first = observation("dispatch-valid");
    await persistChatExecutionCompositionAttestation(store, record.id, first);
    const valid = (await store.get(record.id))!;
    const malformedHistory = JSON.parse(JSON.stringify(
      valid.metadata?.[CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_METADATA_KEY]
    )) as Record<string, unknown>;
    const entries = malformedHistory.entries as Array<Record<string, unknown>>;
    entries[0]!.sequence = 9;
    await store.update(record.id, {
      metadata: {
        [CHAT_EXECUTION_COMPOSITION_OBSERVATION_HISTORY_METADATA_KEY]:
          malformedHistory as unknown as JsonObject
      } as unknown as JsonObject
    });
    const beforeRejectedAppend = (await store.get(record.id))!;

    await expect(persistChatExecutionCompositionAttestation(
      store,
      record.id,
      observation("dispatch-must-not-append")
    )).resolves.toBe(false);

    const afterRejectedAppend = (await store.get(record.id))!;
    expect(afterRejectedAppend.metadata).toEqual(beforeRejectedAppend.metadata);
    expect(afterRejectedAppend.metadata?.keep).toBe("valid");
    expect(afterRejectedAppend.metadata?.[CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY])
      .toEqual(first);
    expect(restoreChatExecutionCompositionObservationHistory(afterRejectedAppend))
      .toBeUndefined();
  });

  it("never upgrades cloned or restored archives into live provenance", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "archive-provenance", workspaceId: "project" },
      metadata: { chatSessionId: "archive-provenance" }
    });
    const live = observation("live-dispatch");
    const clone = parseOmegaExecutionCompositionAttestationJson(
      omegaExecutionCompositionAttestationToJson(live)
    );
    expect(isLiveOmegaExecutionCompositionAttestation(live)).toBe(true);
    expect(isLiveOmegaExecutionCompositionAttestation(clone)).toBe(false);
    await expect(persistChatExecutionCompositionAttestation(
      store,
      record.id,
      clone
    )).resolves.toBe(false);

    await expect(persistChatExecutionCompositionAttestation(
      store,
      record.id,
      live
    )).resolves.toBe(true);
    const stored = (await store.get(record.id))!;
    const latestArchive = stored.metadata?.[
      CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY
    ];
    const restoredLatest = restoreChatExecutionCompositionAttestation(stored);
    const restoredHistory = restoreChatExecutionCompositionObservationHistory(stored);
    expect(isLiveOmegaExecutionCompositionAttestation(latestArchive)).toBe(false);
    expect(isLiveOmegaExecutionCompositionAttestation(restoredLatest)).toBe(false);
    expect(isLiveOmegaExecutionCompositionAttestation(
      restoredHistory?.entries[0]?.archive
    )).toBe(false);
    expect(Object.isFrozen(restoredHistory)).toBe(true);
    expect(Object.isFrozen(restoredHistory?.entries[0]?.archive)).toBe(true);
  });

  it("returns false on store failure and leaves the prior durable observation intact", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "store-failure", workspaceId: "project" },
      metadata: { chatSessionId: "store-failure", keep: "valid" }
    });
    const first = observation("dispatch-before-store-failure");
    await persistChatExecutionCompositionAttestation(store, record.id, first);
    const before = (await store.get(record.id))!;
    store.update = async () => {
      throw new Error("fixture store failure");
    };

    await expect(persistChatExecutionCompositionAttestation(
      store,
      record.id,
      observation("dispatch-during-store-failure")
    )).resolves.toBe(false);
    const after = (await store.get(record.id))!;
    expect(after.metadata).toEqual(before.metadata);
    expect(after.metadata?.keep).toBe("valid");
    expect(restoreChatExecutionCompositionAttestation(after)).toEqual(first);
    expect(restoreChatExecutionCompositionObservationHistory(after)?.entries)
      .toHaveLength(1);
  });

  it("renders JSON resume records and human welcome/resume output", () => {
    const jsonOutput: string[] = [];
    renderChatSessionStart({
      io: { stdout: { write: (chunk) => { jsonOutput.push(String(chunk)); return true; } } },
      json: true,
      agentId: "omega-chat",
      model: "fixture",
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "s3",
      durableRunId: "run-3",
      restoredTurns: 2,
      mcpNotes: [],
      setupConfigured: true
    });
    expect(JSON.parse(jsonOutput.join(""))).toEqual({
      resume: true,
      sessionId: "s3",
      restoredTurns: 2,
      durableRunId: "run-3"
    });

    const humanOutput: string[] = [];
    renderChatSessionStart({
      io: { stdout: { write: (chunk) => { humanOutput.push(String(chunk)); return true; } } },
      json: false,
      agentId: "omega-chat",
      model: "fixture",
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "s3",
      durableRunId: "run-3",
      restoredTurns: 1,
      mcpNotes: ["mcp: ok"],
      compositionDrift: { changed: ["instructions", "tools"] },
      setupConfigured: false
    });
    const text = humanOutput.join("");
    // New restrained premium welcome
    expect(text).toContain("▌ omega");
    expect(text).toContain("What do you want to build?");
    expect(text).toContain("first time here?"); // fresh-start nudge
    expect(text).toContain("/init");
    expect(text).toContain("/tour");
    // Old 40-line dump is gone
    expect(text).not.toContain("Omega Chat");
    expect(text).not.toContain("First-run guide:");
    expect(text).not.toContain("[1] Instructions");
    expect(text).not.toContain("Proof path:");
    // These come from outside the welcome and must remain
    expect(text).toContain("mcp: ok");
    expect(text).toContain("session conditions changed since it was created (instructions, tools)");
    expect(text).toContain("resumed");
  });

  it("emits startup notes on the --json surface so a scripted operator is not left in silence", () => {
    // Measured before: MCP/plugin notes were printed only when `!json`, so a `--json` run said NOTHING
    // about an installed plugin that had been skipped for drifted files or unset config.
    const jsonOutput: string[] = [];
    renderChatSessionStart({
      io: { stdout: { write: (chunk) => { jsonOutput.push(String(chunk)); return true; } } },
      json: true,
      agentId: "omega-chat",
      model: "fixture",
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "s5",
      durableRunId: "run-5",
      restoredTurns: 0,
      mcpNotes: ["plugin acme.wordcount: drifted — NOT started: the files changed since you approved them"],
      setupConfigured: true
    });
    expect(JSON.parse(jsonOutput.join(""))).toEqual({
      protocol: "omega-chat-startup-notice/v1",
      sessionId: "s5",
      notes: ["plugin acme.wordcount: drifted — NOT started: the files changed since you approved them"]
    });
  });

  it("stays silent on the --json surface when there is nothing to report", () => {
    const jsonOutput: string[] = [];
    renderChatSessionStart({
      io: { stdout: { write: (chunk) => { jsonOutput.push(String(chunk)); return true; } } },
      json: true,
      agentId: "omega-chat",
      model: "fixture",
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "s6",
      durableRunId: "run-6",
      restoredTurns: 0,
      mcpNotes: [],
      setupConfigured: true
    });
    expect(jsonOutput.join("")).toBe("");
  });

  it("renders a configured startup ship path before the first turn", () => {
    const humanOutput: string[] = [];
    renderChatSessionStart({
      io: { stdout: { write: (chunk) => { humanOutput.push(String(chunk)); return true; } } },
      json: false,
      agentId: "omega-chat",
      model: "fixture",
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "s4",
      durableRunId: "run-4",
      restoredTurns: 0,
      mcpNotes: [],
      setupConfigured: true
    });

    const text = humanOutput.join("");
    // Configured start: same restrained welcome, WITHOUT the first-run nudge
    expect(text).toContain("▌ omega");
    expect(text).toContain("What do you want to build?");
    expect(text).not.toContain("first time here?");
    expect(text).toContain("/help");
    expect(text).not.toContain("Ready path:");
    expect(text).not.toContain("Command center:");
    expect(text).not.toContain("[1] Instructions");
  });
});
