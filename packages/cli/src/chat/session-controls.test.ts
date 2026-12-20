import path from "node:path";
import { describe, expect, it } from "vitest";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { InMemoryDurableRunStore, type AgentSpec, type DurableRunRecord, type DurableRunStore, type JsonValue } from "@omega/core";
import {
  CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL,
  chatSessionSummaries,
  createForkedSession,
  setChatSessionArchiveState,
  formatSessionList,
  loadSessionTranscript,
  persistPinnedContexts,
  persistSessionTitle,
  persistTaskTreeReceiptsForOrigin,
  persistTaskTreeReceipts,
  persistWorkflowReceipt,
  restoreBackgroundArtifacts,
  restoreChatSessionSettings,
  restoreChatUsageAccounting,
  persistChatSessionSettings,
  restorePendingToolCalls,
  pendingToolCallRecoveryMessages,
  persistPendingToolCall,
  clearPendingToolCall,
  restorePinnedContexts,
  restoreSessionTitle,
  restoreTaskTreeReceipts,
  restoreWorkflowReceipt,
  findChatSessionRecord,
  resolveSessionRecord,
  resolveSessionStorePath,
  restoreTranscript
} from "./session-controls.js";
import { bindLiveChatSession, switchLiveChatSession } from "./session-switch.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "./task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL } from "./task-tree-receipts-tool.js";

describe("chat session background artifact provenance", () => {
  it("restores legacy background artifacts without provenance", () => {
    const [artifact] = restoreBackgroundArtifacts(recordWithArtifacts([artifactJson("artifact-legacy", "bg-legacy")]));

    expect(artifact).toMatchObject({
      id: "artifact-legacy",
      taskId: "bg-legacy",
      agent: "researcher",
      result: "ok"
    });
    expect(artifact?.provenance).toBeUndefined();
  });

  it("restores valid provenance and ignores invalid provenance without dropping the artifact", () => {
    const provenance = {
      protocol: CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL,
      source: "background-lane",
      session: { id: "session-1", projectId: "project-1", durableRunRecordId: "durable-session-1" },
      producer: {
        parentAgentId: "omega-chat",
        agentId: "chat-sub-researcher",
        model: "fixture",
        providerId: "fixture"
      },
      run: { id: "run-1", traceId: "trace-1" },
      execution: { mode: "artifact-only", resumed: false }
    };
    const artifacts = restoreBackgroundArtifacts(recordWithArtifacts([
      { ...artifactJson("artifact-valid", "bg-valid"), provenance },
      {
        ...artifactJson("artifact-invalid", "bg-invalid"),
        provenance: {
          protocol: "omega-chat-team-artifact-provenance/v0",
          source: "background-lane",
          execution: { mode: "artifact-only", resumed: "no" }
        }
      }
    ]));

    expect(artifacts).toHaveLength(2);
    expect(artifacts.find((artifact) => artifact.id === "artifact-valid")?.provenance).toEqual(provenance);
    const invalid = artifacts.find((artifact) => artifact.id === "artifact-invalid");
    expect(invalid).toMatchObject({ id: "artifact-invalid", taskId: "bg-invalid", result: "ok" });
    expect(invalid?.provenance).toBeUndefined();
  });
});

describe("chat session pinned context metadata", () => {
  it("persists valid pins and restores them while ignoring invalid entries", async () => {
    const storeRecord = recordWithArtifacts([]);
    const store = {
      async update(_id: string, patch: { metadata?: Record<string, unknown> }) {
        return {
          ...storeRecord,
          metadata: {
            ...(storeRecord.metadata ?? {}),
            ...(patch.metadata ?? {})
          }
        };
      }
    } as unknown as DurableRunStore;

    await expect(persistPinnedContexts(store, "durable-session-1", [
      { path: "src/a.ts", mode: "editable", addedAt: "2026-06-21T00:00:00.000Z" },
      { path: "docs", mode: "read-only", addedAt: "2026-06-21T00:01:00.000Z" }
    ])).resolves.toBeUndefined();

    expect(restorePinnedContexts(recordWithPinnedContexts([
      { path: "src/a.ts", mode: "editable", addedAt: "2026-06-21T00:00:00.000Z" },
      { path: "", mode: "editable", addedAt: "2026-06-21T00:00:00.000Z" },
      { path: "bad.ts", mode: "write", addedAt: "2026-06-21T00:00:00.000Z" },
      { path: "docs", mode: "read-only", addedAt: "2026-06-21T00:01:00.000Z" }
    ]))).toEqual([
      { path: "src/a.ts", mode: "editable", addedAt: "2026-06-21T00:00:00.000Z" },
      { path: "docs", mode: "read-only", addedAt: "2026-06-21T00:01:00.000Z" }
    ]);
  });
});

describe("chat session task-tree receipt metadata", () => {
  it("restores valid dispatch receipts and ignores malformed entries", () => {
    const valid = taskTreeReceiptRecord("receipt-1");
    const restored = restoreTaskTreeReceipts(recordWithTaskTreeReceipts([
      valid,
      { ...valid, id: "" },
      { ...valid, id: "bad-embedded", receipt: { protocol: "wrong" } },
      valid
    ]));

    expect(restored).toEqual([valid]);
  });

  it("persists normalized receipt records", async () => {
    let persisted: Record<string, unknown> | undefined;
    const store = {
      async update(_id: string, patch: { metadata?: Record<string, unknown> }) {
        persisted = patch.metadata;
        return recordWithMetadata(patch.metadata as Record<string, JsonValue>);
      }
    } as unknown as DurableRunStore;

    const valid = taskTreeReceiptRecord("receipt-1");
    await expect(persistTaskTreeReceipts(store, "durable-session-1", [
      valid,
      { ...valid, id: "bad-embedded", receipt: { protocol: "wrong" } }
    ])).resolves.toBeUndefined();

    expect(persisted?.taskTreeReceipts).toEqual([valid]);
  });

  it("serializes concurrent receipt writes and keeps a late pre-resume result on its immutable source session", async () => {
    const store = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "Chat.", model: "fixture" };
    const sessionA = await store.create({
      agent,
      input: { input: "", sessionId: "session-a", workspaceId: "project" },
      metadata: { chatSessionId: "session-a", projectId: "project" },
    });
    const sessionB = await store.create({
      agent,
      input: { input: "", sessionId: "session-b", workspaceId: "project" },
      metadata: { chatSessionId: "session-b", projectId: "project" },
    });
    const originA = {
      sessionId: "session-a",
      durableRunRecordId: sessionA.id,
      controllerRunId: "controller-a",
    } as const;
    const originB = {
      sessionId: "session-b",
      durableRunRecordId: sessionB.id,
      controllerRunId: "controller-b",
    } as const;
    const a1 = { ...taskTreeReceiptRecord("receipt-a1"), runId: originA.controllerRunId, origin: originA };
    const a2 = { ...taskTreeReceiptRecord("receipt-a2"), runId: originA.controllerRunId, origin: originA };
    const b1 = { ...taskTreeReceiptRecord("receipt-b1"), runId: originB.controllerRunId, origin: originB };
    const slowStore = Object.assign(Object.create(store), {
      get: store.get.bind(store),
      list: store.list.bind(store),
      create: store.create.bind(store),
      checkpoint: store.checkpoint.bind(store),
      async update(id: string, patch: Parameters<typeof store.update>[1]) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        return store.update(id, patch);
      },
    }) as DurableRunStore;

    bindLiveChatSession(slowStore, { sessionId: "session-a", recordId: sessionA.id });
    // The controller switches before A's tool settles. A's late receipts must not follow the alias to B.
    switchLiveChatSession(slowStore, { sessionId: "session-b", recordId: sessionB.id });
    await expect(Promise.all([
      persistTaskTreeReceiptsForOrigin(slowStore, originA, [a1]),
      persistTaskTreeReceiptsForOrigin(slowStore, originA, [a2]),
      persistTaskTreeReceiptsForOrigin(slowStore, originB, [b1]),
    ])).resolves.toEqual(["stored", "stored", "stored"]);

    expect(restoreTaskTreeReceipts((await store.get(sessionA.id))!).map((receipt) => receipt.id).sort())
      .toEqual(["receipt-a1", "receipt-a2"]);
    expect(restoreTaskTreeReceipts((await store.get(sessionB.id))!).map((receipt) => receipt.id))
      .toEqual(["receipt-b1"]);
  });
});

describe("chat session workflow receipt metadata", () => {
  it("restores valid workflow receipts and ignores malformed metadata", () => {
    const valid = workflowReceipt();

    expect(restoreWorkflowReceipt(recordWithWorkflowReceipt(valid))).toEqual(valid);
    expect(restoreWorkflowReceipt(recordWithWorkflowReceipt({
      ...valid,
      protocol: "wrong",
    }))).toBeUndefined();
    expect(restoreWorkflowReceipt(recordWithWorkflowReceipt({
      ...valid,
      execution: {
        modelTurn: true,
        taskTree: {
          expected: "yes",
          toolCalled: true,
        },
      },
    }))).toBeUndefined();
  });

  it("persists the latest workflow receipt", async () => {
    let persisted: Record<string, unknown> | undefined;
    const store = {
      async update(_id: string, patch: { metadata?: Record<string, unknown> }) {
        persisted = patch.metadata;
        return recordWithMetadata(patch.metadata as Record<string, JsonValue>);
      }
    } as unknown as DurableRunStore;

    const receipt = workflowReceipt();
    await expect(persistWorkflowReceipt(store, "durable-session-1", receipt)).resolves.toBeUndefined();

    expect(persisted?.workflowReceipt).toEqual(receipt);
  });

  it("can fail closed when a terminal workflow receipt is not durable", async () => {
    const store = {
      async update() {
        throw new Error("fixture durable store rejected the write");
      },
    } as unknown as DurableRunStore;

    await expect(persistWorkflowReceipt(
      store,
      "durable-session-1",
      workflowReceipt(),
      { failClosed: true },
    )).rejects.toThrow("Final workflow receipt could not be persisted");
    await expect(persistWorkflowReceipt(
      store,
      "durable-session-1",
      workflowReceipt(),
    )).resolves.toBeUndefined();
  });

  it("fails closed before writing when a terminal workflow receipt is malformed", async () => {
    let writes = 0;
    const store = {
      async update() {
        writes += 1;
        return recordWithMetadata({});
      },
    } as unknown as DurableRunStore;
    const malformed = {
      ...workflowReceipt(),
      protocol: "wrong-protocol",
    } as unknown as ChatWorkflowTurnReceipt;

    await expect(persistWorkflowReceipt(
      store,
      "durable-session-1",
      malformed,
      { failClosed: true },
    )).rejects.toThrow("receipt is invalid");
    expect(writes).toBe(0);
  });

  it("serializes workflow receipt writes per durable record so the newest invocation wins", async () => {
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const entered = new Promise<void>((resolve) => { firstEntered = resolve; });
    const writes: string[] = [];
    let persisted: ChatWorkflowTurnReceipt | undefined;
    const store = {
      async update(_id: string, patch: { metadata?: Record<string, unknown> }) {
        const receipt = patch.metadata?.workflowReceipt as ChatWorkflowTurnReceipt;
        writes.push(receipt.classifier.reason);
        if (writes.length === 1) {
          firstEntered();
          await firstGate;
        }
        persisted = receipt;
        return recordWithMetadata(patch.metadata as Record<string, JsonValue>);
      },
    } as unknown as DurableRunStore;
    const older = {
      ...workflowReceipt(),
      classifier: { ...workflowReceipt().classifier, reason: "older turn" },
    };
    const newer = {
      ...workflowReceipt(),
      classifier: { ...workflowReceipt().classifier, reason: "newer turn" },
    };

    const first = persistWorkflowReceipt(store, "durable-session-1", older);
    await entered;
    const second = persistWorkflowReceipt(store, "durable-session-1", newer);
    await Promise.resolve();
    expect(writes).toEqual(["older turn"]);

    releaseFirst();
    await Promise.all([first, second]);
    expect(writes).toEqual(["older turn", "newer turn"]);
    expect(persisted?.classifier.reason).toBe("newer turn");
  });

  it("drops an obsolete workflow receipt generation inside the per-record write queue", async () => {
    let writes = 0;
    const store = {
      async update() {
        writes += 1;
        return recordWithMetadata({});
      },
    } as unknown as DurableRunStore;

    await expect(persistWorkflowReceipt(
      store,
      "durable-session-1",
      workflowReceipt(),
      { failClosed: true, isCurrent: () => false },
    )).resolves.toBeUndefined();
    expect(writes).toBe(0);
  });
});

function artifactJson(id: string, taskId: string): Record<string, unknown> {
  return {
    id,
    taskId,
    agent: "researcher",
    scope: "read-only",
    task: "inspect",
    result: "ok",
    createdAt: "2026-06-19T00:00:00.000Z",
    carriedTurns: 1
  };
}

function recordWithArtifacts(artifacts: readonly unknown[]): DurableRunRecord {
  return recordWithMetadata({
    backgroundArtifacts: artifacts as unknown as JsonValue
  });
}

function recordWithPinnedContexts(pinnedContexts: readonly unknown[]): DurableRunRecord {
  return recordWithMetadata({
    pinnedContexts: pinnedContexts as unknown as JsonValue
  });
}

function recordWithTaskTreeReceipts(receipts: readonly unknown[]): DurableRunRecord {
  return recordWithMetadata({
    taskTreeReceipts: receipts as unknown as JsonValue
  });
}

function recordWithWorkflowReceipt(receipt: unknown): DurableRunRecord {
  return recordWithMetadata({
    workflowReceipt: receipt as unknown as JsonValue
  });
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "multi-component task",
      signalCount: 2,
      signals: ["multi-file", "society"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    taskTreeRoute: "society",
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
      },
      memberTools: [
        {
          family: "society",
          toolName: "file_search",
          resultId: "society-m1-search",
          ok: true,
          memberId: "m1",
        },
      ],
      candidateReconciliation: {
        protocol: "omega-society-candidate-reconciliation/v1",
        workerCandidates: [
          {
            unitId: "primary",
            answer: "42",
            normalized: "42",
            concrete: true,
          },
        ],
        concreteCandidates: ["42"],
        conflictingConcreteCandidates: false,
        synthesizedCandidate: "42",
        synthesizedDiffersFromWorkers: false,
        required: false,
      },
      candidateResolution: {
        protocol: "omega-society-candidate-resolution/v1",
        status: "supported",
        selectedCandidate: "42",
        normalizedSelectedCandidate: "42",
        contract: {
          sourceRepresentation: true,
          completePeriodPanel: true,
          collectionCardinality: true,
          coherentRatioGranularity: true,
        },
        support: {
          kind: "opened-source",
          resultIds: ["society-m1-search"],
          artifactDigests: ["sha256:fixture"],
          supersedesResultIds: ["society-m1-draft"],
          quote: "The recorded value is 42.",
          sourceBasis: "named source display",
          sourceVintage: "2026-08-01",
          predicate: "include each requested collection member exactly once",
          requestedMemberCount: 1,
          coveredMemberCount: 1,
          matchedExamples: ["member-a"],
          excludedExamples: ["out-of-scope-member"],
          independentCrossCheck: true,
          vintageResolution: "contemporaneous",
        },
      },
    },
  };
}

function taskTreeDispatchReceipt(): JsonValue {
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "tree",
    task: "Wire durable task-tree receipts.",
    rationale: "Research then integrate.",
    nodes: [
      {
        id: "inspect",
        title: "Inspect seams",
        objective: "Inspect reusable seams.",
        role: "researcher",
        lane: "researcher",
        dependsOn: [],
        successCriteria: ["Seams are identified."],
        expectedEvidence: ["file references"]
      }
    ]
  } as unknown as JsonValue;
}

function taskTreeReceiptRecord(id: string): Record<string, JsonValue> {
  return {
    id,
    protocol: CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
    tool: "dispatch_task_tree",
    createdAt: "2026-06-29T00:00:00.000Z",
    turn: 2,
    runId: "run-1",
    resultId: "result-1",
    task: "Wire durable task-tree receipts.",
    nodeCount: 1,
    receipt: taskTreeDispatchReceipt()
  };
}

function recordWithMetadata(metadata: Record<string, JsonValue>): DurableRunRecord {
  return {
    id: "durable-session-1",
    agent: {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "Chat.",
      model: "fixture"
    },
    input: { input: "", sessionId: "session-1", workspaceId: "project-1" },
    status: "running",
    sessionId: "session-1",
    traceId: "trace-session-1",
    createdAt: "2026-06-19T00:00:00.000Z",
    updatedAt: "2026-06-19T00:00:00.000Z",
    checkpoints: [],
    metadata
  };
}

describe("chat session settings", () => {
  it("persists and restores model/provider/browser choices per session", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" },
      input: { input: "", sessionId: "settings-session", workspaceId: "project-a" },
      metadata: { chatSessionId: "settings-session", projectId: "project-a", transcript: [] }
    });
    await persistChatSessionSettings(store, record.id, {
      provider: "openai",
      model: "gpt-5",
      browserAutonomy: "approve"
    });
    expect(restoreChatSessionSettings((await store.get(record.id))!)).toEqual({
      protocol: "omega-chat-session-settings/v1",
      version: 1,
      provider: "openai",
      model: "gpt-5",
      browserAutonomy: "approve"
    });
  });

  it("ignores malformed settings without affecting transcript resume", () => {
    expect(restoreChatSessionSettings(recordWithMetadata({
      chatSessionSettings: { protocol: "wrong", version: 1, provider: "openai", model: "gpt-5" }
    }))).toBeUndefined();
  });
});

describe("findChatSessionRecord + restoreTranscript (SE1b)", () => {
  it("finds a record by its chat-session id", () => {
    const a = recordWithMetadata({ chatSessionId: "sess-a", projectId: "p" });
    const b = recordWithMetadata({ chatSessionId: "sess-b", projectId: "p" });
    expect(findChatSessionRecord([a, b], "sess-b")).toBe(b);
    expect(findChatSessionRecord([a, b], "missing")).toBeUndefined();
  });

  it("restoreTranscript reconstructs user/assistant messages (skipping malformed entries)", () => {
    const rec = recordWithMetadata({
      chatSessionId: "sess-a",
      transcript: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "tool", content: "ignored" },
        { role: "user", content: 123 }
      ] as unknown as JsonValue
    });
    expect(restoreTranscript(rec)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" }
    ]);
  });

  it("rejects oversized failed-turn evidence instead of expanding the pager budget", () => {
    const rec = recordWithMetadata({
      chatSessionId: "sess-failed",
      transcript: [{
        role: "assistant",
        content: "failure",
        failedTurn: {
          protocol: "omega-chat-failed-turn/v1",
          version: 1,
          partialText: "x".repeat(4_001),
          error: "provider failed",
          toolCalls: [],
          toolResults: [],
          outputs: []
        }
      }] as unknown as JsonValue
    });
    expect(restoreTranscript(rec)[0]?.metadata).toBeUndefined();
  });

  it("durably records a started side-effect and restores an inspect-before-retry result", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "Chat.", model: "fixture" },
      input: { input: "", sessionId: "sess-a", workspaceId: "project-a" },
      metadata: { chatSessionId: "sess-a", transcript: [], projectId: "project-a" }
    });
    const call = {
      id: "call-1",
      name: "terminal_exec",
      arguments: { command: "deploy" },
      userText: "deploy the app",
      startedAt: "2026-12-21T00:00:00.000Z",
      detail: "deploy"
    } as const;
    expect(await persistPendingToolCall(store, record.id, call)).toBe(true);
    const restored = restorePendingToolCalls((await store.get(record.id))!);
    expect(restored).toEqual([call]);
    const recovery = pendingToolCallRecoveryMessages(restored);
    expect(recovery).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "tool", toolCallId: "call-1", content: expect.stringContaining("Outcome unknown") }),
      expect.objectContaining({ role: "user", content: expect.stringContaining("inspect the current state") })
    ]));
    expect(await clearPendingToolCall(store, record.id, call.id)).toBe(true);
    expect(restorePendingToolCalls((await store.get(record.id))!)).toEqual([]);
  });
});

describe("chat session project isolation", () => {
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "Chat.", model: "fixture" };

  it("keeps duplicate chat session ids isolated in a shared durable store", async () => {
    const store = new InMemoryDurableRunStore();
    const projectA = await resolveSessionRecord(store, agent, "shared-session", "project-a");
    await store.update(projectA.id, {
      metadata: { transcript: [{ role: "user", content: "project A" }] as unknown as JsonValue }
    });
    const projectB = await resolveSessionRecord(store, agent, "shared-session", "project-b");
    await store.update(projectB.id, {
      metadata: { transcript: [{ role: "user", content: "project B" }] as unknown as JsonValue }
    });

    expect(projectB.id).not.toBe(projectA.id);
    expect(projectB.metadata?.projectId).toBe("project-b");

    const indexedStore = Object.assign(store, {
      findBySessionId: async () => store.get(projectA.id)
    });
    expect((await resolveSessionRecord(indexedStore, agent, "shared-session", "project-b")).id).toBe(projectB.id);

    const loadedA = await loadSessionTranscript(indexedStore, "shared-session", "project-a");
    const loadedB = await loadSessionTranscript(indexedStore, "shared-session", "project-b");
    expect(loadedA.ok && loadedA.history.map((message) => message.content)).toEqual(["project A"]);
    expect(loadedB.ok && loadedB.history.map((message) => message.content)).toEqual(["project B"]);

    expect(await loadSessionTranscript(indexedStore, "shared-session")).toEqual({ ok: false });
    const records = await indexedStore.list();
    expect(findChatSessionRecord(records, "shared-session")).toBeUndefined();
    expect(findChatSessionRecord(records, "shared-session", "project-b")?.id).toBe(projectB.id);

    bindLiveChatSession(indexedStore, { sessionId: "shared-session", recordId: projectB.id });
    const loadedBound = await loadSessionTranscript(indexedStore, "shared-session");
    expect(loadedBound.ok && loadedBound.history.map((message) => message.content)).toEqual(["project B"]);
  });

  it("resolves relative session-store overrides from the selected workspace", () => {
    expect(resolveSessionStorePath(["--session-store", "state/sessions.json"], "/work/omega")).toBe(
      path.resolve("/work/omega", "state/sessions.json")
    );
    expect(resolveSessionStorePath(["--session-store", "/var/tmp/sessions.json"], "/work/omega")).toBe(
      path.resolve("/var/tmp/sessions.json")
    );
  });

  it("uses bounded UUID-backed ids for implicit forks, including nested forks", async () => {
    const store = new InMemoryDurableRunStore();
    const first = await createForkedSession(store, agent, "base", "project", [], "");
    const second = await createForkedSession(store, agent, "base", "project", [], "");

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.sessionId).toMatch(/^fork-base-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second.sessionId).toMatch(/^fork-base-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(first.sessionId.length).toBeLessThanOrEqual(80);
    expect(second.sessionId.length).toBeLessThanOrEqual(80);

    const nested = await createForkedSession(store, agent, first.sessionId, "project", [], "");
    expect(nested.ok).toBe(true);
    expect(nested.sessionId.length).toBeLessThanOrEqual(80);
    expect(nested.sessionId).not.toBe(first.sessionId);

    const longFirst = await createForkedSession(
      store,
      agent,
      "base",
      "project",
      [],
      `requested-${"x".repeat(100)}-first`
    );
    const longSecond = await createForkedSession(
      store,
      agent,
      "base",
      "project",
      [],
      `requested-${"x".repeat(100)}-second`
    );
    expect(longFirst.ok).toBe(true);
    expect(longSecond.ok).toBe(true);
    expect(longFirst.sessionId.length).toBe(80);
    expect(longSecond.sessionId.length).toBe(80);
    expect(longSecond.sessionId).not.toBe(longFirst.sessionId);
  });

  it("rejects fractional token totals as malformed accounting", () => {
    const record = recordWithMetadata({
      chatUsageAccounting: {
        protocol: "omega-chat-session-usage/v1",
        version: 1,
        inputTokens: 1.5,
        outputTokens: 2,
        usd: 0.01,
        priced: true,
        unpricedTurns: 0,
        unpricedReasons: [],
        billedTotalTokens: 3,
        billedTotalCostUsd: 0.01
      } as unknown as JsonValue
    });
    expect(restoreChatUsageAccounting(record)).toBeUndefined();
  });

  it("copies cumulative usage into a fork", async () => {
    const store = new InMemoryDurableRunStore();
    const usage = {
      protocol: "omega-chat-session-usage/v1" as const,
      version: 1 as const,
      inputTokens: 10,
      outputTokens: 5,
      usd: 0.01,
      priced: true,
      unpricedTurns: 0,
      unpricedReasons: [],
      billedTotalTokens: 15,
      billedTotalCostUsd: 0.01
    };
    const fork = await createForkedSession(store, agent, "base", "project", [], "forked", undefined, usage);
    expect(fork.ok).toBe(true);
    expect(restoreChatUsageAccounting((await store.get(fork.durableRunId!))!)).toEqual(usage);
  });

  it("allows the same fork id in another project without reusing the foreign record", async () => {
    const store = new InMemoryDurableRunStore();
    const foreign = await resolveSessionRecord(store, agent, "release-fork", "project-a");
    const indexedStore = Object.assign(store, {
      findBySessionId: async () => foreign
    });
    const history = [
      { role: "user" as const, content: "project B work" },
      { role: "assistant" as const, content: "done" }
    ];

    const fork = await createForkedSession(
      indexedStore,
      agent,
      "project-b-base",
      "project-b",
      history,
      "release-fork"
    );

    expect(fork).toMatchObject({ ok: true, sessionId: "release-fork", forkedFrom: "project-b-base", turns: 1 });
    expect(fork.durableRunId).not.toBe(foreign.id);
    const created = await indexedStore.get(fork.durableRunId!);
    expect(created?.metadata).toMatchObject({ chatSessionId: "release-fork", projectId: "project-b" });
    expect(restoreTranscript(created!)).toEqual(history);

    await expect(createForkedSession(
      indexedStore,
      agent,
      "project-b-base",
      "project-b",
      history,
      "release-fork"
    )).resolves.toMatchObject({ ok: false, reason: "session_exists" });
    expect((await resolveSessionRecord(indexedStore, agent, "release-fork", "project-a")).id).toBe(foreign.id);
  });
});

describe("session title persistence (QA #9)", () => {
  const AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" };

  async function seed(store: InMemoryDurableRunStore, sessionId: string, createdOffsetMs: number, title?: string) {
    const record = await store.create({
      agent: AGENT,
      input: { input: "", sessionId, workspaceId: "project-a" },
      metadata: {
        chatSessionId: sessionId,
        transcript: [{ role: "user", content: "hello" }],
        projectId: "project-a",
        ...(title !== undefined ? { sessionTitle: title } : {})
      }
    });
    // Deterministic newest-first ordering for list assertions.
    return store.update(record.id, {});
  }

  it("round-trips a /title through the durable record (set -> new process -> restored)", async () => {
    const store = new InMemoryDurableRunStore();
    const record = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "titled", workspaceId: "project-a" },
      metadata: { chatSessionId: "titled", transcript: [], projectId: "project-a" }
    });

    await persistSessionTitle(store, record.id, "  Fix payment bug  ");
    const reloaded = (await store.list()).find((r) => r.id === record.id)!;
    expect(restoreSessionTitle(reloaded)).toBe("Fix payment bug");

    await persistSessionTitle(store, record.id, undefined); // /title clear
    const cleared = (await store.list()).find((r) => r.id === record.id)!;
    expect(restoreSessionTitle(cleared)).toBeUndefined();
  });

  it("includes the persisted title in session summaries and loadSessionTranscript", async () => {
    const store = new InMemoryDurableRunStore();
    await seed(store, "titled-session", 0, "Roadmap sync");
    await seed(store, "untitled-session", 1);

    const rows = chatSessionSummaries(await store.list(), "project-a", "untitled-session");
    expect(rows.find((row) => row.id === "titled-session")?.title).toBe("Roadmap sync");
    expect(rows.find((row) => row.id === "untitled-session")?.title).toBeUndefined();

    const loaded = await loadSessionTranscript(store, "titled-session");
    expect(loaded).toMatchObject({ ok: true, title: "Roadmap sync" });
  });

  it("renders the title in the human /sessions list", async () => {
    const store = new InMemoryDurableRunStore();
    await seed(store, "titled-session", 0, "Roadmap sync");

    const text = formatSessionList(await store.list(), "project-a", "titled-session", false, {});
    expect(text).toContain("titled-session");
    expect(text).toContain("Roadmap sync");
  });
});

/**
 * TUI-B04 X31 (audit PAR-09): the resume picker showed `chat-0ca`, never what a session was about, and
 * ordered by creation. Summaries now carry the record's last write (`updatedAt`) and the first user
 * message as one safe line, read from the transcript the record already holds.
 */
describe("session summaries carry last activity and the first user message (TUI-B04 X31)", () => {
  function chatRecord(sessionId: string, transcript: readonly JsonValue[], times: { readonly createdAt: string; readonly updatedAt: string }): DurableRunRecord {
    return {
      id: `durable-${sessionId}`,
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" },
      input: { input: "", sessionId, workspaceId: "project-a" },
      status: "running",
      sessionId,
      traceId: `trace-${sessionId}`,
      createdAt: times.createdAt,
      updatedAt: times.updatedAt,
      checkpoints: [],
      metadata: { chatSessionId: sessionId, projectId: "project-a", transcript: [...transcript] }
    };
  }
  const ESC = String.fromCharCode(27);

  it("reads the first user message as one line without control sequences, and the record's last write", () => {
    const [row] = chatSessionSummaries([
      chatRecord("chat-real", [
        { role: "assistant", content: "a greeting the model wrote first" },
        { role: "user", content: `  remember the\nretry budget\tdiscussion ${ESC}[31mnow${ESC}[0m ` },
        { role: "assistant", content: "noted" },
        { role: "user", content: "second question" }
      ], { createdAt: "2026-10-24T10:00:00.000Z", updatedAt: "2026-10-24T10:07:00.000Z" })
    ], "project-a", "");
    expect(row).toMatchObject({
      id: "chat-real",
      turns: 2,
      createdAt: "2026-10-24T10:00:00.000Z",
      updatedAt: "2026-10-24T10:07:00.000Z",
      firstMessage: "remember the retry budget discussion now"
    });
  });

  it("labels a /compact-folded session by its first question, not by the summary row or a steering row", () => {
    const [row] = chatSessionSummaries([
      chatRecord("chat-fold", [
        { role: "user", content: `${COMPACT_SUMMARY_HEADER}\nsynthetic summary of q1 and q2`, compactedTurns: 2 },
        { role: "user", content: "[tool convergence guard]\nsynthetic steering note" },
        { role: "user", content: "q3" },
        { role: "assistant", content: "answer 3" }
      ], { createdAt: "2026-10-24T10:00:00.000Z", updatedAt: "2026-10-24T10:07:00.000Z" })
    ], "project-a", "");
    expect(row).toMatchObject({ id: "chat-fold", firstMessage: "q3" });
  });

  it("bounds a long first message to 120 characters and leaves it out when no user turn has text", () => {
    const rows = chatSessionSummaries([
      chatRecord("chat-long", [{ role: "user", content: "x".repeat(500) }], { createdAt: "2026-10-24T10:00:00.000Z", updatedAt: "2026-10-24T10:00:00.000Z" }),
      chatRecord("chat-empty", [], { createdAt: "2026-10-24T09:00:00.000Z", updatedAt: "2026-10-24T09:00:00.000Z" })
    ], "project-a", "");
    expect(rows.find((row) => row.id === "chat-long")?.firstMessage).toBe("x".repeat(120));
    expect(rows.find((row) => row.id === "chat-empty")).not.toHaveProperty("firstMessage");
  });

  it("keeps the /sessions --json rows as they were: no message text in the listing", () => {
    const records = [
      chatRecord("chat-real", [{ role: "user", content: "a private first message" }], { createdAt: "2026-10-24T10:00:00.000Z", updatedAt: "2026-10-24T10:07:00.000Z" })
    ];
    const parsed = JSON.parse(formatSessionList(records, "project-a", "chat-real", true)) as { sessions: Record<string, unknown>[] };
    expect(parsed.sessions).toEqual([{ id: "chat-real", turns: 1, createdAt: "2026-10-24T10:00:00.000Z", current: true }]);
  });
});

describe("session archive state", () => {
  function archivedRecord(sessionId: string, archivedAt?: string): DurableRunRecord {
    return {
      id: `durable-${sessionId}`,
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" },
      input: { input: "", sessionId, workspaceId: "project-a" },
      status: "running",
      sessionId,
      traceId: `trace-${sessionId}`,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      checkpoints: [],
      metadata: { chatSessionId: sessionId, transcript: [], projectId: "project-a", ...(archivedAt !== undefined ? { archivedAt } : {}) }
    };
  }

  it("hides archived sessions by default and exposes explicit archived/all filters", () => {
    const records = [archivedRecord("active"), archivedRecord("old", "2026-07-02T00:00:00.000Z")];
    expect(chatSessionSummaries(records, "project-a", "").map((row) => row.id)).toEqual(["active"]);
    expect(chatSessionSummaries(records, "project-a", "", undefined, "archived").map((row) => row.id)).toEqual(["old"]);
    expect(chatSessionSummaries(records, "project-a", "", undefined, "all").map((row) => row.id)).toEqual(["active", "old"]);
  });

  it("bulk archives and restores only sessions in the current project", async () => {
    const store = new InMemoryDurableRunStore();
    const active = await store.create({ agent: { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" }, input: { input: "", sessionId: "active", workspaceId: "project-a" }, metadata: { chatSessionId: "active", projectId: "project-a", transcript: [] } });
    await store.create({ agent: { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" }, input: { input: "", sessionId: "other", workspaceId: "project-b" }, metadata: { chatSessionId: "other", projectId: "project-b", transcript: [] } });
    const result = await setChatSessionArchiveState(store, await store.list(), "project-a", ["active", "other"], true);
    expect(result.updated).toEqual(["active"]);
    expect(result.missing).toEqual(["other"]);
    expect(chatSessionSummaries(await store.list(), "project-a", "")).toEqual([]);
    await setChatSessionArchiveState(store, await store.list(), "project-a", ["active"], false);
    expect(chatSessionSummaries(await store.list(), "project-a", "").map((row) => row.id)).toEqual(["active"]);
    expect(active.id).toContain("durable");
  });
});

describe("session list cap (QA #18)", () => {
  function sessionRecord(index: number): DurableRunRecord {
    const id = `sess-${String(index).padStart(2, "0")}`;
    return {
      id: `durable-${id}`,
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "t", model: "fixture" },
      input: { input: "", sessionId: id, workspaceId: "project-a" },
      status: "running",
      sessionId: id,
      traceId: `trace-${id}`,
      createdAt: `2026-07-01T00:00:${String(index).padStart(2, "0")}.000Z`,
      updatedAt: `2026-07-01T00:00:${String(index).padStart(2, "0")}.000Z`,
      checkpoints: [],
      metadata: { chatSessionId: id, transcript: [], projectId: "project-a" }
    };
  }

  it("caps the human list at the limit with a 'showing N of M' hint pointing at --all", () => {
    const records = Array.from({ length: 25 }, (_, i) => sessionRecord(i + 1));

    const capped = formatSessionList(records, "project-a", "sess-25", false, { limit: 20 });
    expect(capped).toContain("sessions · 25");
    expect(capped).toContain("showing 20 of 25 — /sessions --all shows the full list");
    expect(capped).toContain("sess-25"); // newest shown
    expect(capped).not.toContain("sess-05 "); // oldest hidden (sess-01..sess-05)
    expect((capped.match(/sess-\d{2}/g) ?? []).length).toBe(20);

    const full = formatSessionList(records, "project-a", "sess-25", false, {});
    expect(full).not.toContain("showing 20 of 25");
    expect((full.match(/sess-\d{2}/g) ?? []).length).toBe(25);
  });

  it("keeps the JSON receipt complete regardless of the human cap", () => {
    const records = Array.from({ length: 25 }, (_, i) => sessionRecord(i + 1));
    const parsed = JSON.parse(formatSessionList(records, "project-a", "sess-25", true, { limit: 20 })) as {
      sessions: unknown[];
      picker: { count: number };
    };
    expect(parsed.sessions).toHaveLength(25);
    expect(parsed.picker.count).toBe(25);
  });
});
