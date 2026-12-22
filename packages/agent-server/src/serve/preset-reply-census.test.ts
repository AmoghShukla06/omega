// Every Studio operation whose answer can carry a preset is on exactly one list: the ones a reply is reduced for (the list
// mounts/preset-read.ts uses), the ones refused outright for a caller without assistants:read, or an explicit list of those
// that carry no preset content. The operations come from the protocol's OpenAPI document, not from a list written here, so a new
// operation that carries a preset fails this test until it is placed.
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { serveActionOf } from "./auth/actions.js";
import { LANGGRAPH_ROUTES } from "./mounts/langgraph/translate.js";
import { PRESET_REDUCED_MCP_METHODS, PRESET_REDUCED_OPERATIONS, PRESET_REDUCED_WIRE_ROUTES } from "./mounts/preset-read.js";

/** Refused for a caller without assistants:read: the front's decision on the operation itself (the action table), as for a missing preset. */
const REFUSED_WITHOUT_READ: Readonly<Record<string, string>> = {
  getPreset: "answers the whole preset; the action table makes it assistants:read, so the front refuses before Studio answers",
  diffPresetVersions: "answers config paths of two versions; assistants:read in the action table, so refused before Studio answers"
};

/** Carry no preset content: the answer is ids, names, a version or counts. */
const NO_PRESET_CONTENT: Readonly<Record<string, string>> = {
  deletePreset: "answers ids and counts of the deleted preset only",
  countPresets: "answers a number",
  createRun: "a run's preset is { id, name, version }",
  createRunBatch: "a run's preset is { id, name, version }",
  createThreadRun: "a run's preset is { id, name, version }",
  getRun: "a run's preset is { id, name, version }",
  joinRun: "a run's preset is { id, name, version }",
  cancelRun: "a run's preset is { id, name, version }",
  pauseRun: "a run's preset is { id, name, version }",
  rerunRun: "a run's preset is { id, name, version }",
  continueRun: "a run's preset is { id, name, version }",
  resumeRun: "a run's preset is { id, name, version }",
  updateThreadState: "a run's preset is { id, name, version }",
  forkRun: "a run's preset is { id, name, version }",
  resolveInterrupt: "a run's preset is { id, name, version }",
  sendChatMessage: "a run's preset is { id, name, version }",
  editChatMessage: "a run's preset is { id, name, version }",
  retryChatReply: "a run's preset is { id, name, version }",
  startExperiment: "a run's preset is { id, name, version }",
  importExperiment: "an imported experiment's preset is { id, name, version }",
  listExperiments: "a run's preset is { id, name, version }",
  getExperiment: "a run's preset is { id, name, version }",
  compareExperiments: "a run's preset is { id, name, version }",
  cancelExperiment: "a run's preset is { id, name, version }"
};

type Doc = { paths: Record<string, Record<string, { operationId: string; responses: Record<string, unknown> }>>; components: { schemas: Record<string, unknown> } };
const document = studioOpenApiDocument() as unknown as Doc;

/** The schemas a preset travels in: every component named for a preset that is not a request body. */
const PRESET_SCHEMAS = Object.keys(document.components.schemas).filter((name) => /Preset/.test(name) && !/Request$/.test(name));

function reachable(node: unknown, seen = new Set<string>()): Set<string> {
  if (typeof node !== "object" || node === null) return seen;
  const ref = (node as { $ref?: unknown }).$ref;
  if (typeof ref === "string") {
    const name = ref.split("/").pop()!;
    if (!seen.has(name)) { seen.add(name); reachable(document.components.schemas[name], seen); }
    return seen;
  }
  for (const value of Object.values(node)) reachable(value, seen);
  return seen;
}

/** Every operation whose 2xx answer reaches a preset schema. */
const CARRIERS: string[] = [];
for (const methods of Object.values(document.paths)) {
  for (const operation of Object.values(methods)) {
    const success = Object.entries(operation.responses).filter(([code]) => code.startsWith("2")).map(([, response]) => response);
    const names = reachable(success);
    if (PRESET_SCHEMAS.some((name) => names.has(name))) CARRIERS.push(operation.operationId);
  }
}
const ALL_OPERATIONS = new Set(Object.values(document.paths).flatMap((methods) => Object.values(methods).map((operation) => operation.operationId)));

describe("the preset reply census (Studio operations)", () => {
  it("finds the operations that carry presets from the OpenAPI document", () => {
    expect(PRESET_SCHEMAS.length).toBeGreaterThan(5);
    expect(CARRIERS).toEqual(expect.arrayContaining(["listPresets", "searchPresets", "getPreset", "createPreset", "getChat"]));
  });
  it("places every operation that carries a preset on exactly one list", () => {
    const lists = [PRESET_REDUCED_OPERATIONS, Object.keys(REFUSED_WITHOUT_READ), Object.keys(NO_PRESET_CONTENT)];
    const unplaced = CARRIERS.filter((id) => lists.filter((list) => list.includes(id)).length !== 1);
    expect(unplaced).toEqual([]);
  });
  it("names only operations that exist, and only ones that carry a preset", () => {
    for (const id of [...PRESET_REDUCED_OPERATIONS, ...Object.keys(REFUSED_WITHOUT_READ), ...Object.keys(NO_PRESET_CONTENT)]) {
      expect(ALL_OPERATIONS.has(id), `${id} is not a Studio operation`).toBe(true);
      expect(CARRIERS.includes(id), `${id} carries no preset`).toBe(true);
    }
  });
  it("gives every list entry a one-line reason", () => {
    for (const reason of [...Object.values(REFUSED_WITHOUT_READ), ...Object.values(NO_PRESET_CONTENT)]) expect(reason).toMatch(/^[^\n]{8,}$/);
  });
  it("refuses the operations on the refused list through the front's assistants:read decision", () => {
    for (const id of Object.keys(REFUSED_WITHOUT_READ)) expect(serveActionOf(id)).toEqual({ resource: "assistants", action: "read" });
  });
});

describe("the preset reply census (LangGraph, MCP and A2A answers)", () => {
  const presetOperations = new Set(CARRIERS);
  const reduced = new Set(PRESET_REDUCED_WIRE_ROUTES);
  /** Each /assistants route and what it does with a preset. */
  const WIRE: Readonly<Record<string, string>> = {
    "GET /assistants/{assistant_id}": "refused: translated to getPreset, assistants:read",
    "POST /assistants/{assistant_id}/versions": "refused: translated to getPreset, assistants:read",
    "DELETE /assistants/{assistant_id}": "answers no body",
    "GET /assistants/{assistant_id}/graph": "entry graph; no preset content",
    "GET /assistants/{assistant_id}/schemas": "entry schemas; no preset content",
    "GET /assistants/{assistant_id}/subgraphs": "entry subgraphs; no preset content",
    "GET /assistants/{assistant_id}/subgraphs/{namespace}": "entry subgraphs; no preset content",
    "POST /assistants/count": "answers a number"
  };
  const assistantRoutes = LANGGRAPH_ROUTES.filter((route) => route.pattern === "/assistants" || route.pattern.startsWith("/assistants/")).map((route) => `${route.method} ${route.pattern}`);
  it("places every LangGraph /assistants route on the reduce list or the explicit list", () => {
    expect(assistantRoutes).toEqual(expect.arrayContaining(["POST /assistants", "POST /assistants/search"]));
    expect(assistantRoutes.filter((route) => reduced.has(route) === (route in WIRE))).toEqual([]);
  });
  it("names only routes that exist", () => {
    for (const route of [...reduced, ...Object.keys(WIRE)]) expect(assistantRoutes, route).toContain(route);
  });
  it("lists the routes that build an assistant from a preset the mount itself answers", () => {
    expect([...reduced].sort()).toEqual(["PATCH /assistants/{assistant_id}", "POST /assistants", "POST /assistants/search", "POST /assistants/{assistant_id}/latest"]);
    // Each of the reduced routes reads or writes through a preset operation, or builds the list from the preset catalog.
    for (const route of LANGGRAPH_ROUTES) if (reduced.has(`${route.method} ${route.pattern}`) && route.pattern !== "/assistants/search") expect(presetOperations.has(route.operationId)).toBe(true);
  });
  it("reduces the MCP tool list, whose descriptions come from presets; tools/call and /mcp/{presetId} answer after the preset read", () => {
    expect(PRESET_REDUCED_MCP_METHODS).toEqual(["tools/list"]);
  });
});
