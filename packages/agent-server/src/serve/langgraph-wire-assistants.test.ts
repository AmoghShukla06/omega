// The LangGraph-wire mount: an assistant's graph, schemas and versions, the assistant count, and
// assistant writes (create, patch, delete, set latest), shaped as langgraph_sdk sends them, against a real
// startAgentServer on the serve fixture (real SQLite, real front admission, real auth policy).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findOperation } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import {
  fromLangGraphAssistantCount, fromLangGraphAssistantCreate, fromLangGraphAssistantPatch, fromLangGraphSubgraphsQuery, LANGGRAPH_INFO, LANGGRAPH_ROUTES, LangGraphRequestError, matchLangGraphRoute, toLangGraphGraph, toLangGraphSchemas, toLangGraphSubgraphs
} from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const AUTH_MANIFEST = { entries: [
  { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
  { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
], auth: { path: "./auth.mjs:auth" } };

async function serve(auth?: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-wire-s8-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (auth !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify(AUTH_MANIFEST));
    await writeFile(path.join(dir, "auth.mjs"), auth);
  }
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { "x-api-key": TOKEN }) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, json };
  };
  return { server, call };
}

const NEW_ROUTES = [
  ["GET", "/assistants/{assistant_id}/graph", "getEntryGraph"], ["GET", "/assistants/{assistant_id}/schemas", "getEntrySchemas"],
  ["GET", "/assistants/{assistant_id}/subgraphs", "getEntrySubgraphs"], ["GET", "/assistants/{assistant_id}/subgraphs/{namespace}", "getEntrySubgraph"],
  ["POST", "/assistants/count", "listEntries"],
  ["POST", "/assistants/{assistant_id}/versions", "getPreset"], ["POST", "/assistants/{assistant_id}/latest", "activatePresetVersion"],
  ["POST", "/assistants", "createPreset"], ["PATCH", "/assistants/{assistant_id}", "updatePreset"], ["DELETE", "/assistants/{assistant_id}", "deletePreset"]
] as const;

describe("assistant translation tables", () => {
  it("adds exactly ten routes, each mapped to an existing SERVE_ACTION_TABLE operation (drift)", () => {
    // The cron and store routes (delegated to the front's own mounts) are counted in langgraph-wire.test.ts.
    expect(LANGGRAPH_ROUTES.filter(route => route.delegate === undefined).length).toBe(44);
    for (const [method, pattern, operationId] of NEW_ROUTES) {
      const route = LANGGRAPH_ROUTES.find(candidate => candidate.method === method && candidate.pattern === pattern);
      expect(route?.operationId, `${method} ${pattern}`).toBe(operationId);
      expect(serveActionOf(operationId), operationId).toBeDefined();
      const sample = route!.studioPath.replace(/\{[^}]+\}/g, "x");
      expect(findOperation(route!.studioMethod.toLowerCase(), sample)?.operationId, pattern).toBe(operationId);
      expect(matchLangGraphRoute(method, pattern.replace(/\{[^}]+\}/g, "x"))?.route).toBe(route);
    }
    expect(matchLangGraphRoute("PUT", "/assistants/x")).toBeUndefined();
    expect(matchLangGraphRoute("GET", "/assistants/x/nope")).toBeUndefined();
  });

  it("fills config, context and state schemas from the declared ones, and never invents or inherits one", () => {
    const declared = (schema: Record<string, unknown>) => ({ source: "langgraph", schema });
    const base = { protocol: "x", entryId: "g", input: declared({ type: "object" }), output: null, tools: [] };
    expect(toLangGraphSchemas({ ...base, state: declared({ s: 1 }), config: declared({ c: 1 }), context: declared({ x: 1 }) } as never))
      .toEqual({ graph_id: "g", input_schema: { type: "object" }, output_schema: null, state_schema: { s: 1 }, config_schema: { c: 1 }, context_schema: { x: 1 } });
    expect(toLangGraphSchemas({ ...base, state: null } as never)).toMatchObject({ state_schema: null, config_schema: null, context_schema: null });
    expect(toLangGraphSchemas({ ...base, state: null, config: null, context: null } as never)).toMatchObject({ config_schema: null, context_schema: null });
    // An inherited `config` is not a declaration.
    expect(toLangGraphSchemas(Object.assign(Object.create({ config: declared({ inherited: true }) }), { ...base, state: null }))).toMatchObject({ config_schema: null });
  });

  it("no longer lists subgraphs under unsupported in /info", () => {
    expect(LANGGRAPH_INFO.unsupported).not.toContain("assistants.subgraphs");
  });

  it("reads recurse as true or false and refuses any other query", () => {
    expect(fromLangGraphSubgraphsQuery(new URLSearchParams())).toBe("recurse=false");
    for (const [value, expected] of [["true", "recurse=true"], ["True", "recurse=true"], ["false", "recurse=false"], ["False", "recurse=false"]] as const) {
      expect(fromLangGraphSubgraphsQuery(new URLSearchParams({ recurse: value })), value).toBe(expected);
    }
    for (const bad of ["recurse=yes", "recurse=1", "recurse=", "recurse=true&recurse=false", "xray=1", "recurse=true&other=1"]) {
      expect(() => fromLangGraphSubgraphsQuery(new URLSearchParams(bad)), bad).toThrow(LangGraphRequestError);
    }
  });

  it("answers subgraphs as {namespace: schemas} with `|` joined namespaces, the way Pregel.get_subgraphs selects them", () => {
    const slot = (title: string) => ({ source: "langgraph", schema: { title } });
    const item = (namespace: string, parentNamespace: string | null, state: string | null) => ({
      namespace, parentNamespace, schemas: { input: null, output: null, state: state === null ? null : slot(state), config: null, context: null }
    });
    const document = { subgraphs: [item("a", null, "A"), item("a:b", "a", "B"), item("a:b:c", "a:b", null), item("d", null, "D")] };
    const row = (state: string | null) => ({ input_schema: null, output_schema: null, state_schema: state === null ? null : { title: state }, config_schema: null, context_schema: null });
    expect(toLangGraphSubgraphs(document, false)).toEqual({ a: row("A"), d: row("D") });
    expect(toLangGraphSubgraphs(document, true)).toEqual({ a: row("A"), "a|b": row("B"), "a|b|c": row(null), d: row("D") });
    expect(Object.keys(toLangGraphSubgraphs(document, true))).toEqual(["a", "a|b", "a|b|c", "d"]);
    // A namespace picks exactly that subgraph and none of its children; a nested one needs recurse; an unknown one is {}.
    expect(toLangGraphSubgraphs(document, false, "a")).toEqual({ a: row("A") });
    expect(toLangGraphSubgraphs(document, true, "a")).toEqual({ a: row("A") });
    expect(toLangGraphSubgraphs(document, false, "a|b")).toEqual({});
    expect(toLangGraphSubgraphs(document, true, "a|b")).toEqual({ "a|b": row("B") });
    expect(toLangGraphSubgraphs(document, true, "nope")).toEqual({});
    expect(toLangGraphSubgraphs(document, true, "a:b")).toEqual({});
    expect(toLangGraphSubgraphs({ subgraphs: [] }, true)).toEqual({});
    expect(JSON.stringify(toLangGraphSubgraphs({ subgraphs: [item("__proto__", null, "P")] }, false))).toContain('"__proto__":{');
  });

  it("maps create, patch and count bodies and refuses what Studio cannot carry", () => {
    expect(fromLangGraphAssistantCreate({ graph_id: "greet", name: "Fast", config: { configurable: { a: 1 } }, context: { c: 1 }, metadata: { m: 1 } }))
      .toMatchObject({ graphId: "greet", body: { name: "Fast", config: { configurable: { a: 1 }, context: { c: 1 }, metadata: { m: 1 } } } });
    expect(fromLangGraphAssistantCreate({ graph_id: "greet" })).toMatchObject({ body: { name: "greet", config: {} } });
    // A client-chosen id is Studio's `id`; `if_exists` travels only beside it (Studio refuses it alone, LangGraph allows it).
    expect(fromLangGraphAssistantCreate({ graph_id: "greet", assistant_id: "mine", if_exists: "do_nothing" }).body).toMatchObject({ id: "mine", ifExists: "do_nothing" });
    expect(fromLangGraphAssistantCreate({ graph_id: "greet", assistant_id: null, if_exists: "raise" }).body).not.toHaveProperty("ifExists");
    expect(fromLangGraphAssistantCreate({ graph_id: "greet", if_exists: "do_nothing" }).body).not.toHaveProperty("ifExists");
    expect(fromLangGraphAssistantCreate({ graph_id: "greet", assistant_id: "mine" }).body).not.toHaveProperty("ifExists");
    for (const bad of [{}, { graph_id: "g", assistant_id: 7 }, { graph_id: "g", if_exists: "update" }, { graph_id: "g", config: { tags: ["x"] } }, { graph_id: "g", extra: 1 }]) {
      expect(() => fromLangGraphAssistantCreate(bad), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
    expect(fromLangGraphAssistantPatch({ metadata: { m: 2 } })).toEqual({ metadata: { m: 2 } });
    for (const bad of [{ name: "New" }, { description: "x" }, { graph_id: "greet" }, { config: { recursion_limit: 5 } }, { extra: 1 }]) {
      expect(() => fromLangGraphAssistantPatch(bad), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
    expect(fromLangGraphAssistantCount({ graph_id: "greet" })).toMatchObject({ graphId: "greet", limit: Infinity });
    expect(() => fromLangGraphAssistantCount({ limit: 5 })).toThrow(LangGraphRequestError);
  });
});

describe("assistants on a real agent server", () => {
  it("counts assistants with the filters search has", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const all = await call("POST", "/assistants/search", { limit: 1000 });
    const count = await call("POST", "/assistants/count", {});
    expect(count).toMatchObject({ status: 200, json: all.json.length });
    expect((await call("POST", "/assistants/count", { graph_id: "greet" })).json).toBe(1);
    expect((await call("POST", "/assistants/count", { graph_id: "none" })).json).toBe(0);
    expect((await call("POST", "/assistants/count", { limit: 1 })).status).toBe(422);
  });

  it("answers an assistant's graph and schemas, by graph id and by preset id", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const graph = await call("GET", "/assistants/greet/graph?xray=true");
    expect(graph.status).toBe(200);
    expect(graph.json.nodes.length).toBeGreaterThan(0);
    expect(graph.json.nodes[0]).toMatchObject({ id: expect.any(String), type: expect.any(String) });
    expect(Array.isArray(graph.json.edges)).toBe(true);
    for (const edge of graph.json.edges) expect(edge).toMatchObject({ source: expect.any(String), target: expect.any(String) });
    expect((await call("GET", "/assistants/greet/graph?xray=2")).status).toBe(200);
    expect((await call("GET", "/assistants/greet/graph?xray=banana")).status).toBe(422);
    expect((await call("GET", "/assistants/greet/graph?other=1")).status).toBe(422);
    expect(await call("GET", "/assistants/no-such/graph")).toMatchObject({ status: 404, json: { detail: "Assistant no-such not found" } });
    const schemas = await call("GET", "/assistants/greet/schemas");
    expect(schemas).toMatchObject({ status: 200, json: {
      graph_id: "greet", input_schema: { type: "object", required: ["name"] }, output_schema: null, state_schema: null, config_schema: null, context_schema: null
    } });
    const preset = await call("POST", "/assistants", { graph_id: "greet", name: "Fast" });
    expect(preset.status).toBe(200);
    expect((await call("GET", `/assistants/${preset.json.assistant_id}/graph`)).json).toEqual(graph.json.nodes === undefined ? undefined : (await call("GET", "/assistants/greet/graph")).json);
    expect((await call("GET", `/assistants/${preset.json.assistant_id}/schemas`)).json.graph_id).toBe("greet");
  });

  it("answers an assistant's subgraphs: {} for an entry with none, by graph id and by preset id, and refuses what it cannot carry", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    expect(await call("GET", "/assistants/greet/subgraphs")).toMatchObject({ status: 200, json: {} });
    expect(await call("GET", "/assistants/greet/subgraphs?recurse=true")).toMatchObject({ status: 200, json: {} });
    expect(await call("GET", "/assistants/greet/subgraphs/inner")).toMatchObject({ status: 200, json: {} });
    expect(await call("GET", `/assistants/greet/subgraphs/${encodeURIComponent("a|b")}?recurse=true`)).toMatchObject({ status: 200, json: {} });
    const preset = await call("POST", "/assistants", { graph_id: "greet", name: "Fast" });
    expect(await call("GET", `/assistants/${preset.json.assistant_id}/subgraphs`)).toMatchObject({ status: 200, json: {} });
    for (const query of ["?recurse=maybe", "?other=1", "?recurse=true&recurse=false"]) {
      expect((await call("GET", `/assistants/greet/subgraphs${query}`)).status, query).toBe(422);
    }
    expect(await call("GET", "/assistants/no-such/subgraphs")).toMatchObject({ status: 404, json: { detail: "Assistant no-such not found" } });
    expect(await call("GET", "/assistants/no-such/subgraphs/x")).toMatchObject({ status: 404, json: { detail: "Assistant no-such not found" } });
  });

  it("creates, versions, activates and deletes an assistant (preset) like langgraph_sdk", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const created = await call("POST", "/assistants", { graph_id: "greet", name: "Fast", description: "d", metadata: { tier: "free" }, config: {}, context: {} });
    expect(created).toMatchObject({ status: 200, json: { graph_id: "greet", name: "Fast", version: 1, metadata: { tier: "free" } } });
    const id: string = created.json.assistant_id;
    expect(id).not.toBe("greet");
    const patched = await call("PATCH", `/assistants/${id}`, { metadata: { tier: "gold" } });
    expect(patched).toMatchObject({ status: 200, json: { assistant_id: id, version: 2, metadata: { tier: "gold" } } });
    const versions = await call("POST", `/assistants/${id}/versions`, {});
    expect(versions.json.map((v: any) => v.version)).toEqual([2, 1]);
    expect((await call("POST", `/assistants/${id}/versions`, { limit: 1 })).json.map((v: any) => v.version)).toEqual([2]);
    expect((await call("POST", `/assistants/${id}/versions`, { metadata: { tier: "free" } })).json.map((v: any) => v.version)).toEqual([1]);
    expect(await call("POST", `/assistants/${id}/latest`, { version: 1 })).toMatchObject({ status: 200, json: { assistant_id: id, version: 1, metadata: { tier: "free" } } });
    expect((await call("GET", `/assistants/${id}`)).json).toMatchObject({ version: 1 });
    expect([404, 422]).toContain((await call("POST", `/assistants/${id}/latest`, { version: 99 })).status);
    expect((await call("POST", `/assistants/${id}/latest`, {})).status).toBe(422);
    // A name or description cannot change in a version, and an if_exists outside raise/do_nothing is refused.
    expect((await call("POST", "/assistants", { graph_id: "greet", if_exists: "update" })).status).toBe(422);
    expect((await call("PATCH", `/assistants/${id}`, { name: "Other" })).status).toBe(422);
    expect(await call("POST", "/assistants", { graph_id: "no-such" })).toMatchObject({ status: 404, json: { detail: "Not Found" } });
    expect((await call("POST", "/assistants/search", { graph_id: "greet" })).json.map((a: any) => a.assistant_id)).toContain(id);
    expect((await call("DELETE", `/assistants/${id}`)).status).toBe(204);
    expect((await call("GET", `/assistants/${id}`)).status).toBe(404);
    expect((await call("DELETE", `/assistants/${id}`)).status).toBe(404);
  });

  it("keeps implicit assistants read-only: one version, 409 on writes, 422 on latest", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const versions = await call("POST", "/assistants/greet/versions", {});
    expect(versions).toMatchObject({ status: 200, json: [{ assistant_id: "greet", graph_id: "greet", version: 1 }] });
    expect(await call("PATCH", "/assistants/greet", { metadata: { a: 1 } })).toMatchObject({ status: 409, json: { detail: "Conflict" } });
    expect((await call("DELETE", "/assistants/greet")).status).toBe(409);
    expect((await call("POST", "/assistants/greet/latest", { version: 1 })).status).toBe(422);
    expect((await call("PATCH", "/assistants/no-such", { metadata: { a: 1 } })).status).toBe(404);
  });

  it("refuses, with fixed {detail}, what the policy denies and what another principal owns", { timeout: 120_000 }, async () => {
    const { call } = await serve(`
      export const auth = {
        authenticate: ({ headers }) => { const id = ({ 'alice-key': 'alice', 'bob-key': 'bob', 'carol-key': 'carol' })[headers['x-api-key']]; return id ? { kind: 'user', id } : undefined; },
        auth: { '*': request => {
          const user = request.principal.id;
          if (user === 'carol' && request.operationId === 'createPreset') return { allow: false, status: 403, reason: 'secret carol reason' };
          if (user === 'bob' && ['getPreset', 'deletePreset', 'createPresetVersion', 'updatePreset', 'activatePresetVersion'].includes(request.operationId)) return { allow: false, status: 403, reason: 'secret bob reason' };
          return { allow: true };
        } }
      };
    `);
    const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" }, carol = { "x-api-key": "carol-key" };
    const denied = await call("POST", "/assistants", { graph_id: "greet", name: "X" }, carol);
    expect(denied).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
    expect(denied.text).not.toContain("secret");
    const made = await call("POST", "/assistants", { graph_id: "greet", name: "Mine" }, alice);
    expect(made.status).toBe(200);
    const id: string = made.json.assistant_id;
    for (const [method, route, body] of [["PATCH", `/assistants/${id}`, { metadata: { x: 1 } }], ["DELETE", `/assistants/${id}`, undefined],
      ["POST", `/assistants/${id}/versions`, {}], ["POST", `/assistants/${id}/latest`, { version: 1 }]] as const) {
      const answer = await call(method, route, body, bob);
      expect([403, 404], `${method} ${route}`).toContain(answer.status);
      expect(answer.text).not.toContain("secret");
    }
    expect((await call("GET", `/assistants/${id}`, undefined, alice)).json).toMatchObject({ version: 1, name: "Mine" });
  });
});

describe("assistants with a client-chosen id and per-entry authorization", () => {
  const ID = "5b0d6f2a-6f3c-4c61-9a52-0f6f7b1d2c10";

  it("creates with assistant_id and if_exists like langgraph_sdk, and never works around Studio's 409s", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const made = await call("POST", "/assistants", { graph_id: "greet", assistant_id: ID, name: "Mine", metadata: { a: 1 }, if_exists: "raise" });
    expect(made).toMatchObject({ status: 200, json: { assistant_id: ID, graph_id: "greet", name: "Mine", metadata: { a: 1 } } });
    expect((await call("GET", `/assistants/${ID}`)).json).toMatchObject({ assistant_id: ID, name: "Mine" });
    // Taken id: raise is 409 with only the fixed detail.
    const again = await call("POST", "/assistants", { graph_id: "greet", assistant_id: ID, name: "Other", if_exists: "raise" });
    expect(again).toMatchObject({ status: 409, json: { detail: "Conflict" } });
    expect(Object.keys(again.json)).toEqual(["detail"]);
    // do_nothing without authorization functions (one caller): the same assistant, unchanged.
    const quiet = await call("POST", "/assistants", { graph_id: "greet", assistant_id: ID, name: "Changed", metadata: { a: 2 }, if_exists: "do_nothing" });
    expect(quiet).toMatchObject({ status: 200, json: { assistant_id: ID, name: "Mine", metadata: { a: 1 } } });
    // if_exists without assistant_id: a new assistant.
    const alone = await call("POST", "/assistants", { graph_id: "greet", if_exists: "do_nothing" });
    expect(alone.status).toBe(200);
    expect(alone.json.assistant_id).not.toBe(ID);
    // An entry id is the entry's own implicit assistant: 409, and the entry stays itself.
    expect((await call("POST", "/assistants", { graph_id: "greet", assistant_id: "wait" })).status).toBe(409);
    expect((await call("POST", "/assistants", { graph_id: "greet", assistant_id: "greet", if_exists: "do_nothing" })).status).toBe(409);
    expect((await call("GET", "/assistants/wait")).json).toMatchObject({ assistant_id: "wait", graph_id: "wait" });
    // A preset of another entry is not this entry's: 409 for do_nothing too.
    expect((await call("POST", "/assistants", { graph_id: "wait", assistant_id: ID, if_exists: "do_nothing" })).status).toBe(409);
    expect((await call("POST", "/assistants", { graph_id: "greet", assistant_id: ID, if_exists: "update" })).status).toBe(422);
  });

  const POLICY = `
    export const auth = {
      authenticate: ({ headers }) => { const id = ({ 'alice-key': 'alice', 'bob-key': 'bob', 'carol-key': 'carol', 'dana-key': 'dana' })[headers['x-api-key']]; return id ? { kind: 'user', id } : undefined; },
      auth: { '*': request => {
        const user = request.principal.id;
        const parts = request.pathname.split('/'), entry = parts[3] === 'entries' ? parts[4] : undefined;
        if (user === 'carol' && request.operationId === 'createPreset' && entry === 'greet') return { allow: false, status: 403, reason: 'secret carol reason' };
        // bob may read an entry's graph and schemas only on entry greet, and presets always.
        if (user === 'bob' && ['getEntryGraph', 'getEntrySchemas', 'getEntrySubgraphs', 'getEntrySubgraph'].includes(request.operationId) && entry !== 'greet') return { allow: false, status: 404, reason: 'secret bob reason' };
        // dana may read entries but no presets.
        if (user === 'dana' && ['getPreset'].includes(request.operationId)) return { allow: false, status: 403, reason: 'secret dana reason' };
        // erin-like rule: an entry-only reader of the entry wait is refused its graph.
        if (user === 'alice' && ['getEntryGraph', 'getEntrySchemas', 'getEntrySubgraphs', 'getEntrySubgraph'].includes(request.operationId) && entry === 'wait') return { allow: false, status: 403, reason: 'secret alice reason' };
        return { allow: true };
      } }
    };
  `;
  const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" }, carol = { "x-api-key": "carol-key" }, dana = { "x-api-key": "dana-key" };

  it("keeps the create decision of the entry, and 409s do_nothing on a taken id under authorization functions", { timeout: 120_000 }, async () => {
    const { call } = await serve(POLICY);
    const denied = await call("POST", "/assistants", { graph_id: "greet", assistant_id: ID, name: "X" }, carol);
    expect(denied).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
    expect(denied.text).not.toContain("secret");
    expect((await call("GET", `/assistants/${ID}`, undefined, alice)).status).toBe(404);
    expect((await call("POST", "/assistants", { graph_id: "greet", assistant_id: ID, name: "Mine", metadata: { a: 1 } }, alice)).status).toBe(200);
    const quiet = await call("POST", "/assistants", { graph_id: "greet", assistant_id: ID, name: "Changed", metadata: { secret: "x" }, if_exists: "do_nothing" }, alice);
    expect(quiet.status).toBe(409);
    expect(Object.keys(quiet.json)).toEqual(["detail"]);
    expect(quiet.text).not.toContain("Mine");
  });

  it("answers versions of an implicit assistant when only the entry read is allowed (POST fallback pin)", { timeout: 120_000 }, async () => {
    const { call } = await serve(POLICY);
    const versions = await call("POST", "/assistants/greet/versions", {}, dana);
    expect(versions).toMatchObject({ status: 200, json: [{ assistant_id: "greet", version: 1 }] });
    expect(versions.json).toHaveLength(1);
    expect((await call("GET", "/assistants/greet", undefined, dana)).status).toBe(200);
  });

  it("authorizes an assistant's graph and schemas by a preset id against that preset's entry", { timeout: 120_000 }, async () => {
    const { call } = await serve(POLICY);
    const made = await call("POST", "/assistants", { graph_id: "greet", name: "P" }, bob);
    expect(made.status).toBe(200);
    const preset: string = made.json.assistant_id;
    // bob is allowed getPreset and the entry greet's graph and schemas, but not entries/<preset id>: the preset id answers.
    expect((await call("GET", `/assistants/${preset}/graph`, undefined, bob)).status).toBe(200);
    expect((await call("GET", `/assistants/${preset}/schemas`, undefined, bob)).json).toMatchObject({ graph_id: "greet" });
    expect((await call("GET", "/assistants/greet/graph", undefined, bob)).status).toBe(200);
    expect((await call("GET", "/assistants/wait/graph", undefined, bob)).status).toBe(404);
    // A caller who may not read the entry gets the 404 the graph and schemas routes give, whatever the namespace or recurse.
    expect((await call("GET", `/assistants/${preset}/subgraphs`, undefined, bob)).status).toBe(200);
    expect((await call("GET", "/assistants/greet/subgraphs?recurse=true", undefined, bob)).json).toEqual({});
    for (const route of ["/assistants/wait/subgraphs", "/assistants/wait/subgraphs?recurse=true", "/assistants/wait/subgraphs/inner"]) {
      const refused = await call("GET", route, undefined, bob);
      expect(refused, route).toMatchObject({ status: 404, json: { detail: "Not Found" } });
      expect(refused.text).not.toContain("secret");
    }
    expect((await call("GET", "/assistants/wait/subgraphs", undefined, alice)).status).toBe(404);
    // A preset whose real entry the caller may not read is refused at the mount, by that entry's own decision.
    const other = await call("POST", "/assistants", { graph_id: "wait", name: "W" }, bob);
    expect(other.status).toBe(200);
    for (const kind of ["graph", "schemas", "subgraphs"]) {
      const refused = await call("GET", `/assistants/${other.json.assistant_id}/${kind}`, undefined, bob);
      expect(refused, kind).toMatchObject({ status: 404, json: { detail: "Not Found" } });
      expect(refused.text).not.toContain("secret");
    }
    // Without the preset read, a preset id is refused for graph and schemas (dana reads entries only; the id is no entry).
    for (const kind of ["graph", "schemas", "subgraphs"]) {
      expect([403, 404], kind).toContain((await call("GET", `/assistants/${preset}/${kind}`, undefined, dana)).status);
    }
  });
});

// A Python LangGraph entry's graph document as Studio's expandBridgeTopology builds it (graph.py's `agent`): `sub` is a compiled
// subgraph whose children carry the qualified ids `sub:<node>`, with the child graph's own `__start__` and `__end__`.
// langgraph-api 0.18.4 answers xray=true for this graph with `sub:inner` only: no `sub`, no `sub:__start__`, no `sub:__end__`,
// `before -> sub:inner -> speak`, and `conditional` only on a conditional edge (checked against `langgraph dev` and get_graph(xray=True).to_json()).
function bridgeNode(id: string, parentId: string | null, expanded?: boolean) {
  const localId = parentId === null ? id : id.slice(parentId.length + 1);
  return {
    id, localId, parentId, depth: parentId === null ? 0 : parentId.split(":").length, label: localId, description: null, config: null, fingerprint: "sha256:synthetic",
    kind: localId === "__start__" ? "input" : localId === "__end__" ? "output" : "node",
    subgraph: expanded === undefined ? null : { workflowId: id, name: localId, mode: "workflow", expanded }
  };
}
const bridgeEdge = (source: string, target: string, parentId: string | null, conditional = false) => ({
  id: `${parentId ?? ""}edge.${source}.${target}`, localId: `edge.${source}.${target}`, parentId, source, target, kind: conditional ? "conditional" : "next", label: null, condition: null, config: null
});
function agentDocument(expanded: boolean) {
  const nodes = [
    bridgeNode("__start__", null), bridgeNode("before", null), bridgeNode("sub", null, expanded),
    ...(expanded ? [bridgeNode("sub:__start__", "sub"), bridgeNode("sub:inner", "sub"), bridgeNode("sub:__end__", "sub")] : []),
    bridgeNode("speak", null), bridgeNode("ask", null), bridgeNode("finish", null), bridgeNode("__end__", null)
  ];
  const edges = [
    bridgeEdge("__start__", "before", null), bridgeEdge("before", "sub", null), bridgeEdge("sub", "speak", null),
    bridgeEdge("speak", "ask", null), bridgeEdge("ask", "finish", null), bridgeEdge("finish", "__end__", null),
    ...(expanded ? [bridgeEdge("sub:__start__", "sub:inner", "sub"), bridgeEdge("sub:inner", "sub:__end__", "sub")] : [])
  ];
  return { protocol: "omega.studio.graph.v1", entryId: "agent", kind: "bridge", nodes, edges };
}
const edgePairs = (graph: any) => graph.edges.map((edge: any) => `${edge.source}>${edge.target}`).sort();
const nodeIds = (graph: any) => graph.nodes.map((node: any) => node.id).sort();

describe("get_graph xray over a Python LangGraph entry", () => {
  it("WIRE-XRAY-FLATTEN: an expanded subgraph is its inner nodes only, rewired, with no container and no child start or end", () => {
    const graph = toLangGraphGraph(agentDocument(true) as never) as any;
    expect(nodeIds(graph)).toEqual(["__end__", "__start__", "ask", "before", "finish", "speak", "sub:inner"]);
    expect(edgePairs(graph)).toEqual(["__start__>before", "ask>finish", "before>sub:inner", "finish>__end__", "speak>ask", "sub:inner>speak"]);
    for (const edge of graph.edges) expect(edge, "conditional rides only a conditional edge").not.toHaveProperty("conditional");
  });

  it("WIRE-XRAY-FLATTEN: a conditional edge keeps conditional true, and nested expanded subgraphs flatten level by level", () => {
    const document = agentDocument(true) as any;
    document.edges.push(bridgeEdge("speak", "finish", null, true));
    const graph = toLangGraphGraph(document) as any;
    expect(graph.edges.find((edge: any) => edge.source === "speak" && edge.target === "finish")).toMatchObject({ conditional: true });
    const deep = {
      kind: "bridge",
      nodes: [bridgeNode("__start__", null), bridgeNode("last", null, true), bridgeNode("last:__start__", "last"), bridgeNode("last:a", "last"), bridgeNode("last:inner", "last", true),
        bridgeNode("last:inner:__start__", "last:inner"), bridgeNode("last:inner:work", "last:inner"), bridgeNode("last:inner:__end__", "last:inner"), bridgeNode("last:__end__", "last"), bridgeNode("__end__", null)],
      edges: [bridgeEdge("__start__", "last", null), bridgeEdge("last", "__end__", null),
        bridgeEdge("last:__start__", "last:a", "last"), bridgeEdge("last:a", "last:inner", "last"), bridgeEdge("last:inner", "last:__end__", "last"),
        bridgeEdge("last:inner:__start__", "last:inner:work", "last:inner"), bridgeEdge("last:inner:work", "last:inner:__end__", "last:inner")]
    };
    const flat = toLangGraphGraph(deep as never) as any;
    expect(nodeIds(flat)).toEqual(["__end__", "__start__", "last:a", "last:inner:work"]);
    expect(edgePairs(flat)).toEqual(["__start__>last:a", "last:a>last:inner:work", "last:inner:work>__end__"]);
  });

  it("WIRE-XRAY-COLLAPSED: a subgraph the depth cut left collapsed stays one node, and the edges are as they were", () => {
    const graph = toLangGraphGraph(agentDocument(false) as never) as any;
    expect(nodeIds(graph)).toEqual(["__end__", "__start__", "ask", "before", "finish", "speak", "sub"]);
    expect(edgePairs(graph)).toEqual(["__start__>before", "ask>finish", "before>sub", "finish>__end__", "speak>ask", "sub>speak"]);
    expect(graph.nodes.find((node: any) => node.id === "sub")).toMatchObject({ type: "runnable", data: { name: "sub" } });
    for (const edge of graph.edges) expect(edge, "conditional rides only a conditional edge").not.toHaveProperty("conditional");
  });

  it("WIRE-XRAY-OMEGA-UNCHANGED: an Omega workflow graph keeps today's shape: its own entry and output nodes, conditional on every edge", () => {
    const document = {
      kind: "workflow",
      nodes: [{ id: "in", label: "In", kind: "input" }, { id: "work", label: null, kind: "node" }, { id: "out", label: "Out", kind: "output" }],
      edges: [{ source: "in", target: "work", kind: "next", label: null }, { source: "work", target: "out", kind: "conditional", label: "done" }]
    };
    expect(toLangGraphGraph(document as never)).toEqual({
      nodes: [{ id: "in", type: "runnable", data: { name: "In" }, metadata: { kind: "input" } }, { id: "work", type: "runnable", data: { name: "work" }, metadata: { kind: "node" } },
        { id: "out", type: "runnable", data: { name: "Out" }, metadata: { kind: "output" } }],
      edges: [{ source: "in", target: "work", conditional: false }, { source: "work", target: "out", data: "done", conditional: true }]
    });
  });
});
