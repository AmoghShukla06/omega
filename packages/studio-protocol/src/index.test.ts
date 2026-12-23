import { describe, expect, it } from "vitest";
import {
  parseStudioCheckpoint,
  parseStudioGraph,
  parseStudioManifest,
  parseStudioResumeRequest,
  parseStudioRunRequest,
  StudioProtocolError,
  isJsonValue
} from "./index.js";

describe("Studio protocol", () => {
  it("accepts JSON-safe run input and rejects non-JSON values", () => {
    expect(parseStudioRunRequest({ input: { prompt: "hello", count: 2 } }).input).toEqual({ prompt: "hello", count: 2 });
    expect(isJsonValue({ ok: true, nested: [null, "x"] })).toBe(true);
    expect(isJsonValue({ bad: BigInt(1) })).toBe(false);
    expect(() => parseStudioRunRequest({ input: undefined })).toThrow(StudioProtocolError);
  });

  it("rejects unknown top-level resume fields with the Continue-style error shape", () => {
    for (const field of ["model", "extra"]) {
      expect(() => parseStudioResumeRequest({ checkpointId: "cp-1", [field]: "x" })).toThrow(expect.objectContaining({
        name: "StudioProtocolError",
        code: "invalid_run",
        status: 400,
        details: { field },
        message: expect.stringContaining(`resume request cannot set ${field}`)
      }));
    }
  });

  it("accepts valid resume bodies with every supported field unchanged", () => {
    const request = {
      checkpointId: "cp-1",
      approval: { nodeId: "review", approved: true },
      input: { model: "ordinary user data" },
      sessionId: "session-1",
      userId: "user-1",
      workspaceId: "workspace-1",
      traceParent: { traceId: "1234567890abcdef1234567890abcdef", spanId: "1234567890abcdef", sampled: true },
      metadata: { model: "ordinary metadata", workflowResumes: { answer: "yes" } }
    };
    expect(parseStudioResumeRequest(request)).toEqual(request);
    expect(parseStudioResumeRequest({ checkpointId: "cp-1" })).toEqual({ checkpointId: "cp-1" });
  });

  it("refuses reserved top-level control metadata at intake with a 400 that names the key", () => {
    const refusal = (parse: () => unknown) => {
      try { parse(); } catch (error) { return error as StudioProtocolError; }
      throw new Error("expected the request to be refused");
    };
    const forged = { claimId: "forged", claimedAt: "2026-10-13T00:00:00Z" };
    const shape = (error: StudioProtocolError) => ({ code: error.code, status: error.status, details: error.details });
    const reserved = (field: string) => ({ code: "invalid_run", status: 400, details: { field, reserved: true } });
    for (const key of ["workflowApprovals", "workflowResumes", "studioBoundApprovals", "workflowRunClaim"]) {
      const metadata = { keep: true, [key]: key === "workflowRunClaim" ? forged : { x: true } };
      const error = refusal(() => parseStudioRunRequest({ input: "hello", metadata }));
      expect(error).toBeInstanceOf(StudioProtocolError);
      expect(shape(error)).toEqual(reserved(`metadata.${key}`));
      expect(error.message).toContain(`metadata.${key}`);
    }
    const approval = { nodeId: "review", approved: true };
    const resume = refusal(() => parseStudioResumeRequest({ checkpointId: "cp-1", approval, metadata: { workflowRunClaim: forged } }));
    expect(shape(resume)).toEqual(reserved("metadata.workflowRunClaim"));
    expect(resume.message).toContain("metadata.workflowRunClaim");
    // Legacy resume control bags stay accepted at intake; the server validates them against the waiting run.
    const legacy = { workflowResumes: { answer: "yes" } };
    expect(parseStudioResumeRequest({ checkpointId: "cp-1", metadata: legacy }).metadata).toEqual(legacy);
  });

  it("accepts the reserved names as ordinary user data in input and nested metadata, unchanged", () => {
    const input = { workflowRunClaim: "user-value", keep: 1 };
    const metadata = { context: { workflowRunClaim: "mine", workflowApprovals: { note: true } } };
    expect(parseStudioRunRequest({ input, metadata })).toEqual({ input, metadata });
    expect(parseStudioResumeRequest({ checkpointId: "cp-1", input, metadata })).toEqual({ checkpointId: "cp-1", input, metadata });
  });

  it("accepts core-supported multimodal ContentPart arrays and validates their shapes", () => {
    const request = parseStudioRunRequest({
      input: [
        { type: "text", text: "inspect this" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png", imageDetail: "high" },
        { type: "event", name: "ticket", payload: { id: "T-1" } }
      ]
    });
    expect(request.input).toHaveLength(3);
    expect(() => parseStudioRunRequest({ input: [{ type: "text" }] })).toThrow("valid ContentPart");
    expect(() => parseStudioRunRequest({ input: [{ type: "image", data: "x", url: 42 }] })).toThrow("valid ContentPart");
    expect(parseStudioRunRequest({ input: [{ type: "custom", value: true }] }).input).toEqual([{ type: "custom", value: true }]);
  });

  it("strictly validates manifest capabilities and metadata", () => {
    const manifest = {
      protocol: "omega-studio",
      protocolVersion: "1.0",
      workflowId: "w",
      workflowName: "Workflow",
      capabilities: { graph: true, runs: true, events: true, resume: false },
      metadata: { owner: "local" }
    };
    expect(parseStudioManifest(manifest)).toEqual(manifest);
    expect(() => parseStudioManifest({ ...manifest, capabilities: { graph: true, runs: true, events: true } })).toThrow(StudioProtocolError);
    expect(() => parseStudioManifest({ ...manifest, capabilities: { ...manifest.capabilities, graph: false } })).toThrow(StudioProtocolError);
    expect(() => parseStudioManifest({ ...manifest, metadata: [] })).toThrow(StudioProtocolError);
    expect(() => parseStudioManifest({ ...manifest, extra: true })).toThrow(StudioProtocolError);
  });

  it("strictly validates graph node and edge object shapes", () => {
    const graph = {
      id: "w",
      name: "Workflow",
      entryNodeIds: ["input"],
      nodes: [{ id: "input", kind: "input", config: { mode: "raw" } }],
      edges: [{ id: "e", source: "input", target: "input", kind: "next", condition: { truthy: true } }]
    };
    expect(parseStudioGraph(graph)).toEqual(graph);
    expect(() => parseStudioGraph({ ...graph, nodes: [{ id: "input", kind: "bogus" }] })).toThrow(StudioProtocolError);
    expect(() => parseStudioGraph({ ...graph, edges: [{ id: "e", source: "input", target: "input", condition: { equals: BigInt(1) } }] })).toThrow(StudioProtocolError);
    expect(() => parseStudioGraph({ ...graph, edges: [{ id: "e", source: "input", target: "input", extra: true }] })).toThrow(StudioProtocolError);
  });

  it("strictly validates checkpoint phase, arrays and timestamps", () => {
    const checkpoint = {
      id: "cp-1",
      phase: "waiting",
      superstep: 1,
      createdAt: "2026-10-12T00:00:00.000Z",
      completedNodeIds: ["input"],
      scheduledNodeIds: ["approval"],
      matchedEdgeIds: ["e"],
      nextNodeIds: ["approval"],
      state: { values: {} }
    } as const;
    expect(parseStudioCheckpoint(checkpoint)).toEqual(checkpoint);
    expect(() => parseStudioCheckpoint({ ...checkpoint, phase: "parked" })).toThrow(StudioProtocolError);
    expect(() => parseStudioCheckpoint({ ...checkpoint, completedNodeIds: [1] })).toThrow(StudioProtocolError);
    expect(() => parseStudioCheckpoint({ ...checkpoint, createdAt: "not-a-date" })).toThrow(StudioProtocolError);
    expect(() => parseStudioCheckpoint({ ...checkpoint, state: [] })).toThrow(StudioProtocolError);
  });
});
