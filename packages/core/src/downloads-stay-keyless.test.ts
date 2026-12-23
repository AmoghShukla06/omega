import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EnterpriseConnectorRegistry } from "./connector-catalog/index.js";
import { createFigmaTools } from "./connectors/figma.js";
import { createPipedriveTools } from "./connectors/pipedrive.js";
import { createSupabaseTools } from "./connectors/supabase.js";
import { createYouTubeTools } from "./connectors/youtube.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { loadGcsDocuments } from "./object-storage-loaders.js";
import { importOpenApiTools } from "./openapi.js";
import { staysPublic } from "./public-url-guard.js";
import { sameHostFetch } from "./same-host-fetch.js";

const KEY = "stub-credential";
const FILES = "https://files.example";

interface Seen {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** Two servers: the tool's own service, and every other host. Each logs all it is sent. */
let servers: Server[] = [];
let own: Seen[] = [];
let other: Seen[] = [];
/** What a host and path answer with a redirect; anything else answers 200. */
let moves: Record<string, [status: number, location: string]> = {};
let service = "";
let native: typeof fetch;

beforeAll(async () => {
  native = globalThis.fetch;
  servers = [0, 1].map((index) =>
    createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const host = String(request.headers["x-stub-host"]);
      const path = request.url ?? "";
      const { "x-stub-host": _host, ...headers } = request.headers;
      (index === 0 ? own : other).push({ host, method: request.method ?? "", path, headers, body });
      const move = moves[`${host}${path.split("?")[0]}`] ?? moves[host];
      if (move !== undefined) response.writeHead(move[0], { location: move[1] }).end();
      else
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(index === 0 ? '{"from":"home"}' : '{"from":"files"}');
    }),
  );
  for (const server of servers)
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});

beforeEach(() => {
  own = [];
  other = [];
  moves = {};
  // The runtime's own fetch, with the names below standing for the two servers.
  vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const { port } = servers[url.origin === service ? 0 : 1]!.address() as AddressInfo;
    const headers = new Headers(init?.headers);
    headers.set("x-stub-host", url.origin);
    const at = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
    const response = await native(at, { ...init, headers });
    Object.defineProperty(response, "url", { value: url.href });
    return response;
  }) as typeof fetch);
});

afterEach(() => vi.unstubAllGlobals());

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

type Scheme = "bearer" | "x-api-key" | "query";
const openApiTool = (
  scheme: Scheme,
  options: {
    method?: string;
    baseUrl?: string;
    query?: string;
    pagination?: object;
    fetch?: typeof fetch;
  } = {},
) => {
  service = options.baseUrl ?? "https://api.example";
  const schemes = {
    bearer: { type: "http", scheme: "bearer" },
    "x-api-key": { type: "apiKey", in: "header", name: "x-api-key" },
    query: { type: "apiKey", in: "query", name: "team" },
  };
  return importOpenApiTools(
    {
      openapi: "3.0.0",
      info: { title: "t", version: "1" },
      components: { securitySchemes: { k: schemes[scheme] } },
      security: [{ k: [] }],
      paths: {
        "/jobs/1/logs": {
          [options.method ?? "get"]: {
            operationId: "logs",
            responses: {},
            ...(options.query === undefined
              ? {}
              : { parameters: [{ name: options.query, in: "query", schema: { type: "string" } }] }),
            ...(options.method === "post"
              ? { requestBody: { content: { "application/json": { schema: { type: "object" } } } } }
              : {}),
          },
        },
      },
    } as never,
    {
      baseUrl: service,
      credentials: { k: KEY },
      defaultHeaders: { "x-team-key": KEY, cookie: `a=${KEY}`, range: "bytes=0-9" },
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.pagination === undefined ? {} : { pagination: options.pagination }),
    } as never,
  )[0]!;
};
const logs =
  (scheme: Scheme, options?: Parameters<typeof openApiTool>[1]) =>
  (args: object = {}) =>
    openApiTool(scheme, options).execute(args as never, {} as never);
const at = <T>(base: string, call: () => T) => {
  service = base;
  return call();
};

const outcome = async (run: () => unknown): Promise<string> => {
  try {
    return `answer ${JSON.stringify(await run())}`;
  } catch (error) {
    return `error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
  }
};

/** What Node itself adds to every request. */
const FROM_NODE = [
  "host",
  "connection",
  "accept-encoding",
  "accept-language",
  "accept",
  "user-agent",
  "sec-fetch-mode",
];

const catalogTool = () => {
  const registry = new EnterpriseConnectorRegistry();
  return registry.executeTool("github.list_issues", { owner: "o", repo: "r" }, {
    auth: { accessToken: KEY, apiKey: KEY },
    dryRun: false,
  } as never);
};

const tools: Record<string, () => unknown> = {
  "openapi, bearer": logs("bearer"),
  "openapi, key header": logs("x-api-key"),
  "connector catalog": () => at("https://api.github.com", catalogTool),
  figma: () =>
    at("https://api.figma.com", () =>
      createFigmaTools({ token: KEY } as never)
        .find((tool) => /file/.test(tool.name))!
        .execute({ fileKey: "abcdefghijkl" } as never, {} as never),
    ),
  supabase: () =>
    at("https://abcdefghijklmnopqrst.supabase.co", () =>
      createSupabaseTools({
        token: KEY,
        projectUrl: "https://abcdefghijklmnopqrst.supabase.co",
      } as never)
        .find((tool) => tool.name === "supabase_select")!
        .execute({ table: "t" } as never, {} as never),
    ),
  pipedrive: () =>
    at("https://abc.pipedrive.com", () =>
      createPipedriveTools({ token: KEY, companyDomain: "abc" } as never)
        .find((tool) => /search|list/.test(tool.name))!
        .execute({ term: "abc", query: "abc" } as never, {} as never),
    ),
  youtube: () =>
    at("https://www.googleapis.com", () =>
      createYouTubeTools({ apiKey: KEY } as never)
        .find((tool) => /search/.test(tool.name))!
        .execute({ q: "abc" } as never, {} as never),
    ),
  "storage documents": () =>
    at("https://storage.googleapis.com", () =>
      loadGcsDocuments({ bucket: "bucket", accessToken: KEY } as never),
    ),
};

describe.each(Object.keys(tools))("%s", (name) => {
  it("follows a GET to a file on another host and leaves its headers behind", async () => {
    // The base address is only known once the tool runs.
    const target: [number, string] = [302, `${FILES}/file?signature=for-this-file`];
    moves = new Proxy({}, { get: (_all, host) => (host === service ? target : undefined) });
    const result = await outcome(tools[name]!);
    expect(own.length, result).toBeGreaterThan(0);
    expect(other[0]).toMatchObject({ method: "GET", path: "/file?signature=for-this-file" });
    for (const one of other) {
      expect(JSON.stringify(one)).not.toContain(KEY);
      expect(Object.keys(one.headers).filter((key) => !FROM_NODE.includes(key))).toEqual(
        name.startsWith("openapi") ? ["range"] : [],
      );
    }
    expect(result).not.toContain("redirected the request");
  });
});

describe("a download on another host", () => {
  const path = "https://api.example/jobs/1/logs";
  const refused = async (call: () => unknown, why: string) => {
    const result = await outcome(call);
    expect(own.length, result).toBeGreaterThan(0);
    expect(other).toEqual([]);
    expect(result).toContain(why);
    expect(result).not.toContain(KEY);
  };

  it("comes back as the tool's answer", async () => {
    moves = { [path]: [302, `${FILES}/log`] };
    expect(await outcome(logs("bearer"))).toContain('{"from":"files"}');
    expect(JSON.stringify(own[0]!.headers)).toContain(KEY);
  });

  it("does not get the key back on a way back to the first host", async () => {
    moves = {
      [path]: [302, `${FILES}/log`],
      [`${FILES}/log`]: [302, "https://api.example/again"],
    };
    expect(await outcome(logs("x-api-key"))).toContain('{"from":"home"}');
    expect(own.map((one) => [one.path, JSON.stringify(one.headers).includes(KEY)])).toEqual([
      ["/jobs/1/logs", true],
      ["/again", false],
    ]);
  });

  it("stops when the address repeats the key of the query, wherever it puts it", async () => {
    const nested = encodeURIComponent(`https://c.example/?a=${encodeURIComponent(KEY)}`);
    const encoded = [...KEY].map((one) => `%${one.charCodeAt(0).toString(16)}`).join("");
    for (const to of [
      `log?team=${KEY}`,
      `log?other=${KEY}`,
      `log?other=${encoded}`,
      `log?to=${nested}`,
      `${KEY}/log`,
    ]) {
      own = [];
      moves = { [path]: [302, `${FILES}/${to}`] };
      await refused(
        logs("query"),
        `redirected the request to ${FILES} and repeated a key from its query there`,
      );
    }
  });

  it("stops when the address repeats the key of the query on the next page", async () => {
    // The stub's answer names the next page: {"from":"home"}.
    const next = "https://api.example/jobs/1/home";
    moves = { [next]: [302, `${FILES}/${KEY}/log`] };
    const pagination = { nextUrlJsonPath: "from" };
    await refused(logs("query", { pagination }), "and repeated a key from its query there");
    expect(own.map((one) => one.path)).toEqual([`/jobs/1/logs?team=${KEY}`, "/jobs/1/home"]);
  });

  it("knows a key that changes with the page", async () => {
    // The second page is asked for with ?team=home, which its server sends on.
    let asked = 0;
    const paging = { nextCursorJsonPath: "from", cursorQueryParam: "team" };
    Object.defineProperty(moves, path, {
      get: () => (asked++ === 0 ? undefined : [302, `${FILES}/home/log`]),
    });
    await refused(logs("query", { pagination: paging }), "and repeated a key from its query there");
    expect(own.map((one) => one.path)).toEqual([
      `/jobs/1/logs?team=${KEY}`,
      "/jobs/1/logs?team=home",
    ]);
  });

  it("stops when the address repeats a parameter named like a key", async () => {
    for (const name of ["api_key", "accesstoken", "accessToken", "X-Amz-Signature", "password"]) {
      own = [];
      moves = { [path]: [302, `${FILES}/log?again=${KEY}`] };
      const call = logs("bearer", { query: name });
      await refused(
        () => call({ query: { [name]: KEY } }),
        "and repeated a key from its query there",
      );
    }
  });

  it("follows when the address repeats what the person asked for", async () => {
    for (const [name, value, to] of [
      ["q", "hello world", "get?q=hello%20world"],
      ["page", "2", "get?page=2"],
      ["file", "report-2026.pdf", "bucket/report-2026.pdf?sig=for-this-file"],
      ["keyword", "author-design", "get?keyword=author-design"],
      ["session_id", "s-1234", "sessions/s-1234.log"],
      ["session_id", "ab", "lab/log.txt"],
      ["page_token", "2", "log?sig=a2c"],
    ] as const) {
      other = [];
      moves = { [path]: [301, `${FILES}/${to}`] };
      const call = logs("bearer", { query: name });
      expect(await outcome(() => call({ query: { [name]: value } }))).toContain('{"from":"files"}');
      expect(other).toMatchObject([{ path: `/${to}` }]);
    }
  });

  it("knows the key a catalog connector puts in the query", async () => {
    const registry = new EnterpriseConnectorRegistry();
    const connector = registry.get("github")!;
    const before = { ...connector };
    Object.assign(connector, { authScheme: "api_key", authSpec: { queryParam: "team" } });
    service = "https://api.github.com";
    moves = { [service]: [302, `${FILES}/x?again=${KEY}`] };
    const args = { owner: "o", repo: "r" };
    const options = { auth: { apiKey: KEY }, dryRun: false };
    const result = await registry.executeTool("github.list_issues", args, options as never);
    Object.assign(connector, before);
    expect(own).toMatchObject([{ path: expect.stringContaining(`team=${KEY}`) }]);
    expect(other).toEqual([]);
    expect(result.error).toContain("and repeated a key from its query there");
    expect(result.error).not.toContain(KEY);
  });

  it("stops with a fetch of the caller's own, which may add its key again", async () => {
    moves = { [path]: [302, `${FILES}/log`] };
    const adding = (async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("x-own-key", KEY);
      return fetch(input, { ...init, headers });
    }) as typeof fetch;
    const wayOut =
      'Leave that option out, or follow the redirect in your own `fetch` (send with `redirect: "follow"`). Your `fetch` then has to keep the keys on their host.';
    await refused(logs("bearer", { fetch: adding }), wayOut);
    // That way out works: the caller's fetch then decides where its requests go.
    const following = ((input: string, init?: RequestInit) =>
      fetch(input, { ...init, redirect: "follow" })) as typeof fetch;
    moves = { [path]: [302, "/log"] };
    expect(await outcome(logs("bearer", { fetch: following }))).toContain('{"from":"home"}');
  });

  it("goes on to an unencrypted address without the key, which a service call does not", async () => {
    for (const to of ["http://files.example", "http://api.example"]) {
      own = [];
      other = [];
      moves = { [path]: [302, `${to}/log`] };
      expect(await outcome(logs("bearer"))).toContain('{"from":"files"}');
      expect(other).toMatchObject([{ host: to, method: "GET", path: "/log" }]);
      expect(JSON.stringify(other)).not.toContain(KEY);
      own = [];
      other = [];
      await refused(
        () => sameHostFetch(fetch)(path, { headers: { "x-api-key": KEY } }),
        `redirected the request to ${to}, so Omega stopped`,
      );
    }
  });

  it("stops at a private address, also on a later redirect", async () => {
    for (const to of [
      "https://127.0.0.1",
      "https://localhost",
      "https://10.0.0.1",
      "https://169.254.169.254",
      "https://[::1]",
    ]) {
      own = [];
      moves = { [path]: [302, `${to}/log`] };
      await refused(logs("bearer"), `redirected the request to ${to}, so Omega stopped: this tool`);
      own = [];
      moves = { "https://api.github.com": [302, `${to}/log`] };
      await refused(tools["connector catalog"]!, `so Omega stopped: this tool may not call`);
    }
    own = [];
    moves = { [path]: [302, `${FILES}/log`], [`${FILES}/log`]: [302, "https://10.0.0.1/log"] };
    expect(await outcome(logs("bearer"))).toContain("this tool may not call that address");
    expect(other.map((one) => one.host)).toEqual([FILES]);
  });

  it("may go from one private address to another", async () => {
    moves = { "https://10.0.0.1/jobs/1/logs": [302, "https://10.0.0.2/log"] };
    expect(await outcome(logs("bearer", { baseUrl: "https://10.0.0.1" }))).toContain(
      '{"from":"files"}',
    );
    expect(JSON.stringify(other)).not.toContain(KEY);
  });

  it("is only for a GET or HEAD: a request with a body stops, also when a 303 would make it a GET", async () => {
    for (const status of [302, 303, 307]) {
      own = [];
      moves = { [path]: [status, `${FILES}/log`] };
      await refused(
        () => logs("bearer", { method: "post" })({ body: { a: 1 } }),
        `redirected the request to ${FILES}, so Omega stopped`,
      );
    }
    // A POST that its own host answers with "read the result there" is a GET by the time it leaves.
    moves = {
      [path]: [303, "/results/1"],
      "https://api.example/results/1": [302, `${FILES}/result`],
    };
    expect(await outcome(() => logs("bearer", { method: "post" })({ body: { a: 1 } }))).toContain(
      '{"from":"files"}',
    );
    expect(other).toMatchObject([{ method: "GET", body: "" }]);
    expect(JSON.stringify(other)).not.toContain(KEY);
  });

  it("is refused by a fetch that is kept to its host already", async () => {
    service = "https://api.example";
    moves = { [path]: [302, `${FILES}/log`] };
    const download = { allowed: staysPublic };
    const headers = { "x-api-key": KEY };
    for (const call of [
      sameHostFetch(sameHostFetch(fetch), { download }),
      sameHostFetch(sameHostFetch(fetch, { download })),
    ])
      await refused(() => call(path, { headers }), "so Omega stopped");
  });
});

it("a model call follows its own host until the answer is there", async () => {
  service = "https://model.example";
  let left = 12;
  const answer = { choices: [{ message: { role: "assistant", content: "done" } }] };
  const native = globalThis.fetch;
  vi.stubGlobal("fetch", (async (input: string, init?: RequestInit) => {
    left -= 1;
    moves = left < 0 ? {} : { [service]: [303, "/v1/result"] };
    const response = await native(input, init);
    return left < 0 ? Response.json(answer) : response;
  }) as typeof fetch);
  const provider = new ChatCompletionsCompatibleProvider({
    id: "x",
    model: "m",
    baseUrl: `${service}/v1`,
    apiKey: KEY,
  } as never);
  const result = await outcome(() =>
    provider.generate({ messages: [{ role: "user", content: "hello" }], tools: [] } as never),
  );
  expect(result).toContain("done");
  expect(own).toHaveLength(13);
  expect(own.slice(1).every((one) => one.method === "GET" && one.path === "/v1/result")).toBe(true);
});
