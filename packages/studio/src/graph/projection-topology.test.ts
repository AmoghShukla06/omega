import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { bridgeWorkflow, parseDescription } from "@omega/studio-adapter-bridge";
import { assertStudioGraphWords, checkResponse, studioOpenApiDocument, withStudioToken } from "@omega/studio-protocol";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { projectStudioGraph } from "./projection.js";

// Same native get_graph(xray=False) contract as test_langgraph_topology.py.
// Emitted by sdks/python/omega_bridge/adapters/langgraph.py:41-74 and forwarded
// unchanged by sdks/python/omega_bridge/bootstrap.py:209-220.
const topology = {
  schema: "langgraph-root/1",
  nodes: ["__start__", "first", "last", "__end__"].map(id => ({ id, label: id })),
  edges: [
    { source: "__start__", target: "first", conditional: false, label: null },
    { source: "first", target: "last", conditional: true, label: "finish" },
    { source: "first", target: "__end__", conditional: true, label: "stop" },
    { source: "last", target: "__end__", conditional: false, label: null }
  ]
};
const described = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
  id: "chosen", label: "LangGraph", framework: "langgraph", state: "native", streams: ["message", "update", "custom"],
  interrupts: true, requiredEnv: [], graph: topology
}] }).entries[0]!;
const workflow = bridgeWorkflow(described);
const entry: StudioProjectEntry = { id: "chosen", kind: "bridge", label: "LangGraph", source: { module: "langgraph.json", export: "chosen" } };
const body: StudioEntryBody = { workflow, agents: [], tools: [] };

describe("Python LangGraph root projection", () => {
  it("R25-PROJECTION shows native root nodes, conditional routing labels, and no xray", () => {
    const graph = projectStudioGraph(entry, body, 16);
    expect(graph.nodes.map(node => [node.id, node.kind, node.parentId, node.depth]))
      .toEqual([["__start__", "input", null, 0], ["first", "node", null, 0], ["last", "node", null, 0], ["__end__", "output", null, 0]]);
    expect(graph.edges.map(edge => [edge.source, edge.target, edge.kind, edge.label, edge.condition]))
      .toEqual(topology.edges.map(edge => [edge.source, edge.target, edge.conditional ? "conditional" : "next", edge.label, null]));
    expect(graph.entryNodeIds).toEqual(["__start__"]);
    expect(graph.outputNodeId).toBe("__end__");
    expect(graph.xray).toEqual({ requested: 16, available: 0 });
    expect(graph.nodes.every(node => node.subgraph === null && node.config === null)).toBe(true);
    expect(graph.issues).toEqual([]);
    expect(() => assertStudioGraphWords(graph)).not.toThrow();
    expect(workflow.nodes.map(node => node.id)).toEqual(["agent"]);
  });

  it("R25-FINGERPRINT follows topology changes without changing the execution envelope", () => {
    const changed = bridgeWorkflow({ ...described, graph: { ...topology, edges: topology.edges.map(edge =>
      edge.label === "finish" ? { ...edge, label: "continue" } : edge) } });
    const before = projectStudioGraph(entry, body, 0);
    const after = projectStudioGraph(entry, { ...body, workflow: changed }, 0);
    expect(after.edges.find(edge => edge.kind === "conditional")?.label).toBe("continue");
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.nodes.map(node => node.fingerprint)).toEqual(before.nodes.map(node => node.fingerprint));
    expect(changed.nodes).toEqual(workflow.nodes);
    expect(changed.edges).toEqual([]);
  });

  it("R25-ENDPOINT serves the sanitized topology through the authenticated graph route", async () => {
    const token = "studio_topology_test_token_0000000000000000";
    const server = await startStudioServer({ token, store: new InMemoryWorkflowRunStore(), project: {
      name: "topology-test", root: tmpdir(), source: "manifest", secretValues: [], entries: [{ ...entry, body }]
    } });
    try {
      const response = await fetch(`${server.url}/studio/v1/entries/chosen/graph?xray=true`, withStudioToken(token));
      expect(response.status).toBe(200);
      const graph = await response.json();
      expect(graph.nodes.map((node: { id: string }) => node.id)).toEqual(topology.nodes.map(node => node.id));
      expect(graph.edges.filter((edge: { kind: string }) => edge.kind === "conditional")).toHaveLength(2);
      expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}/graph", 200,
        response.headers.get("content-type")!, JSON.stringify(graph)).ok).toBe(true);
      expect(workflow.nodes.map(node => node.id)).toEqual(["agent"]);
    } finally { await server.close(); }
  });

  it("draws a looping graph: the tools step returns to the agent step, and the loop edge is kept", () => {
    // The native get_graph(xray=False) of START -> first, first -> last or END, last -> first.
    const loop = {
      schema: "langgraph-root/1",
      nodes: ["__start__", "first", "last", "__end__"].map(id => ({ id, label: id })),
      edges: [
        { source: "__start__", target: "first", conditional: false, label: null },
        { source: "first", target: "__end__", conditional: true, label: "stop" },
        { source: "first", target: "last", conditional: true, label: "finish" },
        { source: "last", target: "first", conditional: false, label: null }
      ]
    };
    const looping = bridgeWorkflow(parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
      id: "chosen", label: "LangGraph", framework: "langgraph", state: "native", streams: ["message", "update", "custom"],
      interrupts: true, requiredEnv: [], graph: loop
    }] }).entries[0]!);
    const graph = projectStudioGraph(entry, { ...body, workflow: looping }, 0);
    expect(graph.nodes.map(node => node.id)).toEqual(["__start__", "first", "last", "__end__"]);
    expect(graph.edges.map(edge => [edge.source, edge.target, edge.kind, edge.label]))
      .toEqual(loop.edges.map(edge => [edge.source, edge.target, edge.conditional ? "conditional" : "next", edge.label]));
    expect(graph.issues).toEqual([]);
    expect(() => assertStudioGraphWords(graph)).not.toThrow();
    expect(looping.nodes.map(node => node.id)).toEqual(["agent"]);
  });

  it("draws a loop whose end the SDK infers and a join reached at two depths, as get_graph(xray=False) lists them", () => {
    // Native edges (langgraph 1.2.22) of: START -> agent, agent -> tools (no declared end), tools -> agent;
    // and START -> a, a -> b -> c, a -> d, [c, d] -> e, e -> END. Both used to be left off the picture.
    const cases = [
      { nodes: ["__start__", "agent", "tools", "__end__"], edges: [
        { source: "__start__", target: "agent", conditional: false, label: null },
        { source: "agent", target: "__end__", conditional: true, label: "__end__" },
        { source: "agent", target: "tools", conditional: true, label: "tools" },
        { source: "tools", target: "agent", conditional: false, label: null }
      ] },
      { nodes: ["__start__", "a", "b", "c", "d", "e", "__end__"], edges: [
        { source: "__start__", target: "a", conditional: false, label: null },
        { source: "a", target: "b", conditional: false, label: null },
        { source: "a", target: "d", conditional: false, label: null },
        { source: "b", target: "c", conditional: false, label: null },
        { source: "c", target: "e", conditional: false, label: null },
        { source: "d", target: "e", conditional: false, label: null },
        { source: "e", target: "__end__", conditional: false, label: null }
      ] }
    ];
    for (const drawn of cases) {
      const picture = { schema: "langgraph-root/1", nodes: drawn.nodes.map(id => ({ id, label: id })), edges: drawn.edges };
      const flowing = bridgeWorkflow(parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
        id: "chosen", label: "LangGraph", framework: "langgraph", state: "native", streams: ["message", "update", "custom"],
        interrupts: true, requiredEnv: [], graph: picture
      }] }).entries[0]!);
      const graph = projectStudioGraph(entry, { ...body, workflow: flowing }, 0);
      expect(graph.nodes.map(node => node.id)).toEqual(drawn.nodes);
      expect(graph.edges.map(edge => [edge.source, edge.target, edge.kind, edge.label]))
        .toEqual(drawn.edges.map(edge => [edge.source, edge.target, edge.conditional ? "conditional" : "next", edge.label]));
      expect(graph.issues).toEqual([]);
    }
  });

  it("R25-CONTROL keeps fallback envelopes, native workflows and agents unchanged", () => {
    const { graph: _graph, ...without } = described;
    const fallback = { ...body, workflow: bridgeWorkflow(without) };
    expect(projectStudioGraph(entry, fallback, 1).nodes.map(node => node.id)).toEqual(["agent"]);
    const native = { ...workflow, metadata: {} };
    expect(projectStudioGraph({ ...entry, kind: "workflow" }, { ...body, workflow: native }, 0).nodes.map(node => node.id)).toEqual(["agent"]);
    const agent = { id: "helper", name: "Helper", model: "echo", instructions: "Help.", tools: [] };
    expect(projectStudioGraph({ ...entry, kind: "agent" }, { agent, agents: [], tools: [] }, 0).nodes.map(node => node.id)).toEqual(["helper"]);
  });

  it("projects bridgeWorkflow entries with kind='bridge' and non-boundary nodes as kind='node'", () => {
    const projected = projectStudioGraph(entry, body, 0);
    expect(projected.kind).toBe("bridge");
    expect(projected.nodes.map((node) => ({ id: node.id, kind: node.kind }))).toEqual([
      { id: "__start__", kind: "input" },
      { id: "first", kind: "node" },
      { id: "last", kind: "node" },
      { id: "__end__", kind: "output" }
    ]);
  });
});
