import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "../runtime.js";
import { ProviderRegistry } from "../models.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { AgentSpec, JsonObject, JsonValue, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

// Loaded by name so that, before the connector exists, every test fails by its own name.
const connector: Record<string, unknown> = await import("./confluence.js").catch(() => ({}));
function createConfluenceTools(options: Record<string, unknown>): ToolDefinition[] {
  const factory = connector.createConfluenceTools;
  if (typeof factory !== "function") throw new Error("createConfluenceTools is not exported from ./confluence.js");
  return (factory as (options: Record<string, unknown>) => ToolDefinition[])(options);
}
function loadConfluencePages(options: Record<string, unknown>): Promise<{ pageContent: string; metadata: Record<string, unknown> }[]> {
  const loader = connector.loadConfluencePages;
  if (typeof loader !== "function") throw new Error("loadConfluencePages is not exported from ./confluence.js");
  return (loader as (options: Record<string, unknown>) => Promise<{ pageContent: string; metadata: Record<string, unknown> }[]>)(options);
}
function syncConfluencePages(options: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sync = connector.syncConfluencePages;
  if (typeof sync !== "function") throw new Error("syncConfluencePages is not exported from ./confluence.js");
  return (sync as (options: Record<string, unknown>) => Promise<Record<string, unknown>>)(options);
}

const TOKEN = "test-confluence-token";
const EMAIL = "reader@example.test";
const SITE = "https://example.atlassian.net";
const GATEWAY = "https://api.atlassian.com/ex/confluence/cloud-1";
const READ_TOOLS = ["confluence_search", "confluence_list_spaces", "confluence_list_pages", "confluence_get_page", "confluence_get_page_children"];
const WRITE_TOOLS = ["confluence_create_page", "confluence_update_page"];

interface Recorded { readonly url: string; readonly method: string; readonly headers: Record<string, string>; readonly body: unknown }
type Reply = { status?: number; json?: unknown; text?: string };

function fakeFetch(reply: (call: Recorded) => Reply | Promise<Reply>) {
  const calls: Recorded[] = [];
  const fetch = vi.fn(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) => {
    const call: Recorded = { url, method: init.method ?? "GET", headers: { ...(init.headers ?? {}) }, body: init.body === undefined ? undefined : JSON.parse(init.body) };
    calls.push(call);
    const answer = await reply(call);
    return new Response(answer.text ?? JSON.stringify(answer.json ?? {}), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return { fetch, calls };
}

const STORAGE = "<p>Hello <b>team</b></p><ac:structured-macro ac:name=\"info\"><ac:rich-text-body><p>Careful with launch dates</p></ac:rich-text-body></ac:structured-macro>";
function page(id = "123", title = "Launch plan", extra: Record<string, unknown> = {}) {
  return {
    id, title, spaceId: "456", status: "current", version: { number: 3, createdAt: "2026-11-01T09:00:00.000Z" },
    body: { storage: { representation: "storage", value: STORAGE } }, _links: { webui: `/spaces/ENG/pages/${id}/Launch+plan` }, ...extra
  };
}

function tools(options: Record<string, unknown> = {}, reply: (call: Recorded) => Reply | Promise<Reply> = () => ({ json: {} })) {
  const fake = fakeFetch(reply);
  const list = createConfluenceTools({ siteUrl: SITE, email: EMAIL, token: TOKEN, fetch: fake.fetch, ...options });
  const byName = (name: string) => {
    const tool = list.find((item) => item.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return tool;
  };
  const call = async (name: string, input: JsonObject, context: Partial<ToolExecutionContext> = {}) =>
    await byName(name).execute(input, context as ToolExecutionContext) as JsonValue;
  return { list, byName, call, ...fake };
}
/** What a call rejected with, as a plain record of its public fields. */
async function failure(work: Promise<unknown>) {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error, "expected a rejection").toBeInstanceOf(Error);
  const record = error as Error & { code?: string; status?: number };
  expect(record.name).toBe("ConfluenceToolError");
  return record;
}
const searchHit = (id: string) => ({ content: { id, type: "page", title: `Page ${id}` }, title: `Page ${id}`, url: `/spaces/ENG/pages/${id}/Page`, excerpt: "a @@@hl@@@match@@@endhl@@@", lastModified: "2026-11-01T09:00:00.000Z" });

describe("createConfluenceTools", () => {
  it("returns five read tools and two write tools, and only read tools with readOnly", () => {
    expect(tools().list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(tools({ readOnly: true }).list.map((tool) => tool.name)).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    const base = { siteUrl: SITE, email: EMAIL };
    expect(() => createConfluenceTools({ ...base })).toThrow(/exactly one of token and getToken/);
    expect(() => createConfluenceTools({ ...base, token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one of token and getToken/);
    expect(() => createConfluenceTools({ ...base, token: "" })).toThrow(/token/);
    expect(() => createConfluenceTools({ ...base, getToken: "not a function" })).toThrow(/getToken/);
    for (const options of [{ ...base, token: TOKEN, getToken: () => TOKEN }, { ...base, token: 42 }]) {
      try { createConfluenceTools(options); } catch (error) { expect(String(error)).not.toContain(TOKEN); }
    }
  });

  it("sends an API token in a Basic header with email and a bearer token through the cloudId gateway", async () => {
    const basic = tools({}, () => ({ json: { results: [], _links: {} } }));
    await basic.call("confluence_list_spaces", {});
    expect(basic.calls[0]!.url.startsWith(`${SITE}/wiki/api/v2/spaces`)).toBe(true);
    expect(basic.calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`);
    const gateway = tools({ email: undefined, cloudId: "cloud-1", token: undefined, getToken: async () => TOKEN }, () => ({ json: { results: [], _links: {} } }));
    await gateway.call("confluence_list_spaces", {});
    expect(gateway.calls[0]!.url.startsWith(`${GATEWAY}/wiki/api/v2/spaces`)).toBe(true);
    expect(gateway.calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(() => createConfluenceTools({ siteUrl: SITE, token: TOKEN })).toThrow(/cloudId/);
    expect(JSON.stringify(basic.calls[0]!.url)).not.toContain(TOKEN);
  });

  it("refuses a siteUrl that is not https (http only on loopback)", () => {
    const make = (siteUrl: unknown) => () => createConfluenceTools({ siteUrl, email: EMAIL, token: TOKEN });
    expect(make("http://example.atlassian.net")).toThrow(/https/);
    expect(make("ftp://example.atlassian.net")).toThrow();
    expect(make("https://user:pass@example.atlassian.net")).toThrow(/credentials/);
    expect(make("https://example.atlassian.net?x=1")).toThrow(/query/);
    expect(make("not a url")).toThrow();
    expect(make(undefined)).toThrow();
    expect(make("http://127.0.0.1:8080")).not.toThrow();
    expect(make("http://localhost:8080")).not.toThrow();
    expect(make("https://example.atlassian.net/")).not.toThrow();
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { byName } = tools();
    for (const name of READ_TOOLS) {
      const annotations = byName(name).annotations!;
      expect(annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive).not.toBe(true);
      expect(annotations.auth).toEqual([expect.objectContaining({ type: "http", scheme: "basic" })]);
    }
    for (const name of WRITE_TOOLS) {
      const annotations = byName(name).annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(annotations.readOnly).not.toBe(true);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.dataClasses?.length).toBeGreaterThan(0);
    }
    expect(tools({ email: undefined, cloudId: "cloud-1" }).byName("confluence_search").annotations!.auth).toEqual([expect.objectContaining({ scheme: "bearer" })]);
  });

  it("search sends length-capped CQL and follows same-origin next links up to maxPages and maxResults", async () => {
    const { call, calls } = tools({ maxPages: 2, maxResults: 3 }, (request) => request.url.includes("cursor=a")
      ? { json: { results: [searchHit("3"), searchHit("4")], _links: { next: "/rest/api/search?cql=type%3Dpage&cursor=b" } } }
      // Confluence Cloud's v1 search returns its next link relative to /wiki.
      : { json: { results: [searchHit("1"), searchHit("2")], _links: { next: "/rest/api/search?cql=type%3Dpage&cursor=a" } } });
    const answer = await call("confluence_search", { cql: "type = page AND text ~ \"launch\"" }) as { results: { id: string; url: string; excerpt: string }[]; truncated: boolean };
    expect(calls).toHaveLength(2);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url.startsWith(`${SITE}/wiki/rest/api/search?cql=${encodeURIComponent("type = page AND text ~ \"launch\"")}`)).toBe(true);
    expect(calls[1]!.url).toBe(`${SITE}/wiki/rest/api/search?cql=type%3Dpage&cursor=a`);
    expect(answer.results.map((hit) => hit.id)).toEqual(["1", "2", "3"]);
    expect(answer.results[0]!.url).toBe(`${SITE}/wiki/spaces/ENG/pages/1/Page`);
    expect(answer.results[0]!.excerpt).not.toContain("@@@");
    expect(answer.truncated).toBe(true);
    const capped = tools({}, () => ({ json: { results: [], _links: {} } }));
    const refused = await failure(capped.call("confluence_search", { cql: "x".repeat(2001) }));
    expect(refused.code).toBe("invalid_input");
    expect(capped.calls).toHaveLength(0);
    expect((await failure(capped.call("confluence_search", { cql: "" }))).code).toBe("invalid_input");
  });

  it("refuses a next link on another origin or outside /wiki/", async () => {
    for (const next of ["https://evil.example/wiki/api/v2/spaces?cursor=x", "//evil.example/wiki/api/v2/spaces", "/other/api/v2/spaces", "/wiki/../admin", "wiki/api/v2/spaces", "/wiki\\evil", `${SITE}/wiki/api/v2/spaces?cursor=x`, "/rest/api/search?cursor=x"]) {
      const { call, calls } = tools({}, () => ({ json: { results: [{ id: "1", key: "ENG", name: "Engineering" }], _links: { next } } }));
      const error = await failure(call("confluence_list_spaces", {}));
      expect(error.code, next).toBe("invalid_response");
      expect(calls, next).toHaveLength(1);
      expect(error.message).not.toContain("evil");
    }
  });

  it("search accepts the v1 next link through the cloudId gateway, still accepts a /wiki/ link, and refuses other /rest/ paths", async () => {
    const gateway = tools({ email: undefined, cloudId: "cloud-1", maxPages: 2, maxResults: 3 }, (request) => request.url.includes("cursor=a")
      ? { json: { results: [searchHit("3")], _links: {} } }
      : { json: { results: [searchHit("1"), searchHit("2")], _links: { next: "/rest/api/search?cql=type%3Dpage&cursor=a" } } });
    const answer = await gateway.call("confluence_search", { cql: "type = page" }) as { results: { id: string }[]; truncated: boolean };
    expect(gateway.calls[1]!.url).toBe(`${GATEWAY}/wiki/rest/api/search?cql=type%3Dpage&cursor=a`);
    expect(answer).toMatchObject({ results: [{ id: "1" }, { id: "2" }, { id: "3" }], truncated: false });
    const wiki = tools({ maxResults: 3 }, (request) => request.url.includes("cursor=a")
      ? { json: { results: [searchHit("3")], _links: {} } }
      : { json: { results: [searchHit("1")], _links: { next: "/wiki/rest/api/search?cql=type%3Dpage&cursor=a" } } });
    await wiki.call("confluence_search", { cql: "type = page" });
    expect(wiki.calls[1]!.url).toBe(`${SITE}/wiki/rest/api/search?cql=type%3Dpage&cursor=a`);
    for (const next of ["/rest/api/content?cursor=a", "/rest/api/search/../admin", "/rest/api/search%2e%2e?x"]) {
      const other = tools({ maxResults: 3 }, () => ({ json: { results: [searchHit("1")], _links: { next } } }));
      expect((await failure(other.call("confluence_search", { cql: "type = page" }))).code, next).toBe("invalid_response");
      expect(other.calls, next).toHaveLength(1);
    }
  });

  it("a list that already has enough results reports truncated without following or checking its next link", async () => {
    for (const next of ["/other/api/v2/spaces?cursor=x", "/wiki/api/v2/spaces?cursor=x"]) {
      const { call, calls } = tools({ maxResults: 1 }, () => ({ json: { results: [{ id: "1", key: "ENG", name: "Engineering" }], _links: { next } } }));
      const answer = await call("confluence_list_spaces", {}) as { spaces: { id: string }[]; truncated: boolean };
      expect(answer, next).toMatchObject({ spaces: [{ id: "1" }], truncated: true });
      expect(calls, next).toHaveLength(1);
    }
    const search = tools({}, () => ({ json: { results: [searchHit("1")], _links: { next: "/rest/api/search?cql=x&cursor=a" } } }));
    const found = await search.call("confluence_search", { cql: "type = page", limit: 1 }) as { truncated: boolean };
    expect(found.truncated).toBe(true);
    expect(search.calls).toHaveLength(1);
  });

  it("createConfluenceTools refuses a readOnly that is not true or false, without echoing it", () => {
    for (const readOnly of ["yes-secret-value", 1, 0, null, "true"]) {
      let thrown: unknown;
      try { createConfluenceTools({ siteUrl: SITE, email: EMAIL, token: TOKEN, readOnly }); } catch (error) { thrown = error; }
      expect(thrown, String(readOnly)).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe("createConfluenceTools: readOnly must be true or false.");
    }
    expect(tools({ readOnly: false }).list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(tools({ readOnly: undefined }).list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
  });

  it("refuses a siteUrl with a path such as /wiki, without echoing it", () => {
    for (const siteUrl of [`${SITE}/wiki`, `${SITE}/wiki/`, `${SITE}/secret-path`]) {
      let thrown: unknown;
      try { createConfluenceTools({ siteUrl, email: EMAIL, token: TOKEN }); } catch (error) { thrown = error; }
      expect(thrown, siteUrl).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toContain("siteUrl must be the site root");
      expect((thrown as Error).message).not.toContain("secret-path");
    }
  });

  it("get_page returns the storage body as text without markup", async () => {
    const { call, calls } = tools({}, () => ({ json: page() }));
    const answer = await call("confluence_get_page", { pageId: "123" }) as Record<string, unknown>;
    expect(calls[0]!.url).toBe(`${SITE}/wiki/api/v2/pages/123?body-format=storage`);
    expect(answer).toMatchObject({ id: "123", title: "Launch plan", spaceId: "456", version: 3, url: `${SITE}/wiki/spaces/ENG/pages/123/Launch+plan`, truncated: false });
    expect(answer.text).toContain("Hello team");
    expect(answer.text).toContain("Careful with launch dates");
    expect(String(answer.text)).not.toMatch(/[<>]/);
    const short = tools({ maxTextChars: 5 }, () => ({ json: page() }));
    const cut = await short.call("confluence_get_page", { pageId: "123" }) as { text: string; truncated: boolean };
    expect(cut.text.length).toBeLessThanOrEqual(5);
    expect(cut.truncated).toBe(true);
  });

  it("update_page sends the next version number and maps 409 to conflict", async () => {
    const { call, calls } = tools({}, () => ({ json: page("123", "New title", { version: { number: 4 } }) }));
    const answer = await call("confluence_update_page", { pageId: "123", title: "New title", body: "<p>Updated</p>", versionNumber: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "PUT", url: `${SITE}/wiki/api/v2/pages/123` });
    expect(calls[0]!.body).toEqual({ id: "123", status: "current", title: "New title", body: { representation: "storage", value: "<p>Updated</p>" }, version: { number: 4 } });
    expect(answer).toMatchObject({ id: "123", title: "New title", version: 4 });
    // Without a title, the current one is read first and kept.
    const keep = tools({}, (request) => request.method === "GET" ? { json: page() } : { json: page("123", "Launch plan", { version: { number: 4 } }) });
    await keep.call("confluence_update_page", { pageId: "123", body: "<p>Updated</p>", versionNumber: 3 });
    expect(keep.calls.map((item) => item.method)).toEqual(["GET", "PUT"]);
    expect((keep.calls[1]!.body as { title: string }).title).toBe("Launch plan");
    const clash = tools({}, () => ({ status: 409, json: { message: "secret page text" } }));
    const error = await failure(clash.call("confluence_update_page", { pageId: "123", title: "T", body: "<p>x</p>", versionNumber: 3 }));
    expect(error).toMatchObject({ code: "conflict", status: 409 });
    expect(clash.calls).toHaveLength(1);
  });

  it("refuses a page id, space id or title that could change the request path, without calling Confluence", async () => {
    const { call, calls } = tools({}, () => ({ json: page() }));
    const bad = ["", "abc", "12/../3", "1?x=2", "1#2", "-1", "1 2", "1".repeat(33), "١٢٣"];
    for (const id of bad) {
      expect((await failure(call("confluence_get_page", { pageId: id }))).code, id).toBe("invalid_input");
      expect((await failure(call("confluence_get_page_children", { pageId: id }))).code, id).toBe("invalid_input");
      expect((await failure(call("confluence_list_pages", { spaceId: id }))).code, id).toBe("invalid_input");
      expect((await failure(call("confluence_create_page", { spaceId: id, title: "T", body: "<p>x</p>" }))).code, id).toBe("invalid_input");
      expect((await failure(call("confluence_update_page", { pageId: id, title: "T", body: "<p>x</p>", versionNumber: 1 }))).code, id).toBe("invalid_input");
    }
    for (const title of ["", "t".repeat(256), 7, null]) {
      expect((await failure(call("confluence_create_page", { spaceId: "456", title: title as never, body: "<p>x</p>" }))).code).toBe("invalid_input");
    }
    expect((await failure(call("confluence_create_page", { spaceId: "456", title: "T", body: "" }))).code).toBe("invalid_input");
    expect((await failure(call("confluence_create_page", { spaceId: "456", title: "T", body: "x".repeat(1_000_001) }))).code).toBe("invalid_input");
    expect((await failure(call("confluence_create_page", { spaceId: "456", title: "T", body: "<p>x</p>", parentId: "../1" }))).code).toBe("invalid_input");
    expect((await failure(call("confluence_update_page", { pageId: "1", body: "<p>x</p>", versionNumber: 0 }))).code).toBe("invalid_input");
    expect(calls).toHaveLength(0);
    // A good id is sent as one path segment.
    const children = tools({}, () => ({ json: { results: [{ id: "124", title: "Child" }], _links: {} } }));
    await children.call("confluence_get_page_children", { pageId: "123" });
    expect(children.calls[0]!.url.startsWith(`${SITE}/wiki/api/v2/pages/123/children`)).toBe(true);
  });

  it("errors carry status and code only, never the body, CQL or token", async () => {
    const secret = "never-print-this-sentence";
    for (const [status, code] of [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"]] as const) {
      const { call } = tools({}, () => ({ status, json: { message: `${secret} ${TOKEN}` } }));
      const error = await failure(call("confluence_search", { cql: `text ~ "${secret}"` }));
      expect(error).toMatchObject({ code, status });
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(new RegExp(`${secret}|${TOKEN}|example.atlassian`));
    }
    const broken = tools({}, () => { throw new Error(`${secret} ${TOKEN}`); });
    const network = await failure(broken.call("confluence_list_spaces", {}));
    expect(network.code).toBe("http_error");
    expect(network.message).not.toContain(secret);
    const garbled = tools({}, () => ({ text: `<html>${secret}</html>` }));
    const invalid = await failure(garbled.call("confluence_list_spaces", {}));
    expect(invalid.code).toBe("invalid_response");
    expect(invalid.message).not.toContain(secret);
    const none = tools({ token: undefined, getToken: () => { throw new Error(`${secret} ${TOKEN}`); } });
    const noToken = await failure(none.call("confluence_list_spaces", {}));
    expect(noToken.code).toBe("credential_unavailable");
    expect(noToken.message).not.toContain(secret);
    expect(none.calls).toHaveLength(0);
    const slow = tools({ timeoutMs: 20 }, () => new Promise<Reply>(() => undefined));
    // The fake ignores the abort signal, so the deadline itself must end the call.
    expect((await failure(slow.call("confluence_list_spaces", {}))).code).toBe("timeout");
  });
});

describe("loadConfluencePages", () => {
  const auth = { siteUrl: SITE, email: EMAIL, token: TOKEN };
  it("loadConfluencePages returns one document per page with source, pageId, title and version metadata", async () => {
    const { fetch, calls } = fakeFetch((request) => {
      if (request.url.includes("/spaces/456/pages")) return { json: { results: [{ id: "123" }, { id: "124" }], _links: {} } };
      return { json: page(request.url.includes("/124") ? "124" : "123", request.url.includes("/124") ? "Roadmap" : "Launch plan") };
    });
    const documents = await loadConfluencePages({ ...auth, fetch, spaceId: "456" });
    expect(documents).toHaveLength(2);
    expect(documents[0]!.pageContent).toContain("Hello team");
    expect(documents[0]!.pageContent).not.toMatch(/[<>]/);
    expect(documents[0]!.metadata).toMatchObject({ source: `${SITE}/wiki/spaces/ENG/pages/123/Launch+plan`, pageId: "123", title: "Launch plan", spaceId: "456", version: 3, lastModified: "2026-11-01T09:00:00.000Z" });
    expect(documents[1]!.metadata).toMatchObject({ pageId: "124", title: "Roadmap" });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    const byIds = await loadConfluencePages({ ...auth, fetch, pageIds: ["123"] });
    expect(byIds.map((doc) => doc.metadata.pageId)).toEqual(["123"]);
    const byCql = await loadConfluencePages({ ...auth, fetch: fakeFetch((request) => request.url.includes("/search") ? { json: { results: [searchHit("123"), { content: { id: "9", type: "attachment" } }], _links: {} } } : { json: page() }).fetch, cql: "type = page" });
    expect(byCql.map((doc) => doc.metadata.pageId)).toEqual(["123"]);
    const capped = await loadConfluencePages({ ...auth, fetch, spaceId: "456", maxPages: 1 });
    expect(capped).toHaveLength(1);
  });

  it("loadConfluencePages by cql follows the v1 search next link relative to /wiki", async () => {
    const { fetch, calls } = fakeFetch((request) => {
      if (request.url.includes("cursor=a")) return { json: { results: [searchHit("125")], _links: {} } };
      if (request.url.includes("/search")) return { json: { results: [searchHit("123"), searchHit("124")], _links: { next: "/rest/api/search?cql=type%3Dpage&cursor=a" } } };
      const id = request.url.includes("/125") ? "125" : request.url.includes("/124") ? "124" : "123";
      return { json: page(id) };
    });
    const documents = await loadConfluencePages({ ...auth, fetch, cql: "type = page", maxPages: 3 });
    expect(calls[1]!.url).toBe(`${SITE}/wiki/rest/api/search?cql=type%3Dpage&cursor=a`);
    expect(documents.map((doc) => doc.metadata.pageId)).toEqual(["123", "124", "125"]);
  });

  it("syncConfluencePages incrementally upserts changed pages and removes deleted pages", async () => {
    const target = { upsert: vi.fn(), remove: vi.fn() };
    const { fetch, calls } = fakeFetch((request) => {
      if (request.url.includes("/spaces/456/pages")) return { json: { results: [page("123"), page("125", "New"), page("126", "Unchanged")], _links: {} } };
      return { json: page(request.url.includes("/125") ? "125" : "123", request.url.includes("/125") ? "New" : "Launch plan") };
    });
    const result = await syncConfluencePages({ ...auth, fetch, spaceId: "456", state: {
      cursor: "old", lastSyncedAt: "old", status: "success", pages: { "123": "version:2", "124": "version:3", "126": "version:3" }
    }, target, now: () => "2026-12-20T12:00:00.000Z" });
    expect(result).toMatchObject({ status: "success", changedPageIds: ["123", "125"], removedPageIds: ["124"], state: {
      cursor: "2026-12-20T12:00:00.000Z", lastSyncedAt: "2026-12-20T12:00:00.000Z", pages: { "123": "version:3", "125": "version:3", "126": "version:3" }
    } });
    expect(target.upsert).toHaveBeenCalledTimes(2);
    expect(target.remove).toHaveBeenCalledWith("124");
    expect(calls.filter((call) => call.url.includes("/pages/123?") || call.url.includes("/pages/125?"))).toHaveLength(2);
  });

  it("does not delete when a capped source listing is incomplete", async () => {
    const target = { upsert: vi.fn(), remove: vi.fn() };
    const { fetch } = fakeFetch((request) => request.url.includes("/spaces/456/pages")
      ? { json: { results: [page("123")], _links: { next: "/wiki/api/v2/spaces/456/pages?cursor=next" } } }
      : { json: page() });
    await expect(syncConfluencePages({ ...auth, fetch, spaceId: "456", maxPages: 1, state: {
      cursor: "old", lastSyncedAt: "old", status: "success", pages: { "124": "version:3" }
    }, target })).rejects.toMatchObject({ code: "invalid_response" });
    expect(target.remove).not.toHaveBeenCalled();
  });

  it("loadConfluencePages refuses an includeChildren that is not true or false, without echoing it", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: page() }));
    for (const includeChildren of ["yes-secret-value", 1, null]) {
      const error = await loadConfluencePages({ ...auth, fetch, pageIds: ["123"], includeChildren }).then(() => undefined, (e: unknown) => e);
      expect(error, String(includeChildren)).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe("loadConfluencePages: includeChildren must be true or false.");
    }
    expect(calls).toHaveLength(0);
  });

  it("loadConfluencePages refuses a signal that is not an AbortSignal before any request", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: page() }));
    const error = await loadConfluencePages({ ...auth, fetch, pageIds: ["123"], signal: { aborted: false } }).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("loadConfluencePages: signal must be an AbortSignal.");
    expect(calls).toHaveLength(0);
  });

  it("loadConfluencePages requires exactly one of spaceId, pageIds and cql", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: page() }));
    for (const selector of [{}, { spaceId: "456", pageIds: ["123"] }, { spaceId: "456", cql: "type = page" }, { pageIds: [] }, { pageIds: ["../1"] }, { spaceId: "x" }, { cql: "" }]) {
      const error = await loadConfluencePages({ ...auth, fetch, ...selector }).then(() => undefined, (e: unknown) => e) as Error & { code?: string } | undefined;
      expect(error, JSON.stringify(selector)).toBeInstanceOf(Error);
      expect(error!.code ?? "").toBe("invalid_input");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("edge cases", () => {
  it("ignores options and inputs inherited from an Object.create base", async () => {
    const keys = { token: TOKEN, email: EMAIL, readOnly: true, pageId: "999", cql: "type = page", maxResults: 1 };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    try {
      for (const [key, value] of Object.entries(keys)) {
        previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
        Object.defineProperty(Object.prototype, key, { value, writable: true, configurable: true });
      }
      const fake = fakeFetch(() => ({ json: page() }));
      expect(() => createConfluenceTools({ siteUrl: SITE, fetch: fake.fetch })).toThrow(/token/);
      const own = createConfluenceTools({ siteUrl: SITE, email: "own@example.test", token: "own-token-value", fetch: fake.fetch });
      expect(own.map((tool) => tool.name)).toContain("confluence_create_page");
      const get = own.find((tool) => tool.name === "confluence_get_page")!;
      const error = await get.execute({}, {} as ToolExecutionContext).then(() => undefined, (e: unknown) => e) as Error & { code?: string };
      expect(error.code).toBe("invalid_input");
      expect(fake.calls).toHaveLength(0);
      await get.execute({ pageId: "5" }, {} as ToolExecutionContext);
      expect(fake.calls[0]!.url).toContain("/pages/5");
      expect(fake.calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from("own@example.test:own-token-value").toString("base64")}`);
      const loaded = await loadConfluencePages({ siteUrl: SITE, email: "own@example.test", token: "own-token-value", fetch: fake.fetch, pageIds: ["5"] });
      expect(loaded).toHaveLength(1);
      const noSelector = await loadConfluencePages({ siteUrl: SITE, email: "own@example.test", token: "own-token-value", fetch: fake.fetch }).then(() => undefined, (e: unknown) => e) as Error & { code?: string };
      expect(noSelector.code).toBe("invalid_input");
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { call, calls } = tools({}, () => ({ json: page() }));
    const controller = new AbortController(); controller.abort();
    const error = await failure(call("confluence_get_page", { pageId: "123" }, { signal: controller.signal }));
    expect(error.code).toBe("aborted");
    expect(calls).toHaveLength(0);
    const loader = await loadConfluencePages({ siteUrl: SITE, email: EMAIL, token: TOKEN, fetch: fakeFetch(() => ({ json: page() })).fetch, pageIds: ["1"], signal: controller.signal })
      .then(() => undefined, (e: unknown) => e) as Error & { code?: string };
    expect(loader.code).toBe("aborted");
  });
});

describe("approval through the runtime", () => {
  const agent: AgentSpec = { id: "confluence-agent", name: "Confluence agent", model: "scripted", instructions: "Use Confluence.", tools: ["confluence_get_page", "confluence_create_page"], sandbox: { mode: "none" } };
  function runtimeFor(call: { name: string; arguments: JsonObject }, approveTool?: (request: ToolApprovalRequest) => { approved: boolean; reviewerId?: string }) {
    const fake = fakeFetch((request) => request.method === "POST" ? { json: page("200", "Notes") } : { json: page() });
    const registry = new ToolRegistry();
    for (const tool of createConfluenceTools({ siteUrl: SITE, email: EMAIL, token: TOKEN, fetch: fake.fetch })) registry.register(tool);
    let turns = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: "scripted", supports: ["text"], async generate() { return ++turns === 1 ? { content: "", toolCalls: [{ id: "call-1", ...call }] } : { content: "Done." }; } }),
      tools: registry, trace: new InMemoryTraceSink(), maxTurns: 3, ...(approveTool === undefined ? {} : { approveTool })
    });
    return { ...fake, run: () => runtime.run(agent, { input: "Write the notes." }) };
  }
  const create = { name: "confluence_create_page", arguments: { spaceId: "456", title: "Notes", body: "<p>Notes</p>" } };

  it("refuses a write when no approveTool handler is configured, and Confluence is never called", async () => {
    const fixture = runtimeFor(create);
    const output = await fixture.run();
    expect(output.toolResults[0]).toMatchObject({ name: "confluence_create_page", ok: false, content: { approval: "rejected" } });
    expect(fixture.calls).toHaveLength(0);
  });

  it("runs a write once approveTool approves it, and a read without asking", async () => {
    const approveTool = vi.fn((_request: ToolApprovalRequest) => ({ approved: true, reviewerId: "reviewer-1" }));
    const written = await runtimeFor(create, approveTool).run();
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(approveTool.mock.calls[0]![0]).toMatchObject({ toolName: "confluence_create_page", risk: "high" });
    expect(written.toolResults[0]).toMatchObject({ ok: true, content: { id: "200", title: "Notes" } });
    const reader = vi.fn((_request: ToolApprovalRequest) => ({ approved: false }));
    const read = await runtimeFor({ name: "confluence_get_page", arguments: { pageId: "123" } }, reader).run();
    expect(reader).not.toHaveBeenCalled();
    expect(read.toolResults[0]).toMatchObject({ ok: true });
  });
});
