import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAzureSearchFetchClient } from "./backends/memory-azure-ai-search.js";
import { createChromaFetchClient } from "./backends/memory-chroma.js";
import { createDatabricksVectorSearchFetchClient } from "./backends/memory-databricks-vector-search.js";
import { createElasticFetchClient } from "./backends/memory-elastic.js";
import { createKuzuFetchClient } from "./backends/memory-kuzu.js";
import { createMilvusFetchClient } from "./backends/memory-milvus.js";
import { createMochowFetchClient } from "./backends/memory-mochow.js";
import { createNeo4jQueryClient } from "./backends/memory-neo4j.js";
import { createNeptuneAnalyticsFetchClient } from "./backends/memory-neptune-analytics.js";
import { createNeptuneFetchClient } from "./backends/memory-neptune.js";
import { createOpenSearchFetchClient } from "./backends/memory-opensearch.js";
import { createPineconeFetchClient } from "./backends/memory-pinecone.js";
import { createQdrantFetchClient } from "./backends/memory-qdrant.js";
import { createS3VectorsFetchClient } from "./backends/memory-s3-vectors.js";
import { createTurbopufferFetchClient } from "./backends/memory-turbopuffer.js";
import { createUpstashVectorFetchClient } from "./backends/memory-upstash-vector.js";
import { createWeaviateFetchClient } from "./backends/memory-weaviate.js";
import {
  createGeminiMultimodalAdapters,
  createGeminiMultimodalEmbedder,
  createOpenRouterMultimodalAdapters,
} from "./multimodal/gateway-adapters.js";
import { createHttpLateInteractionEncoder } from "./multimodal/late-interaction.js";
import {
  createGeminiVisualListwiseScorer,
  createOpenRouterVisualListwiseScorer,
} from "./multimodal/visual-reranker.js";
import { OmegaRemoteMemoryBackend } from "./remote-memory-backend.js";

const KEY = "stub-credential";

interface Seen {
  readonly method: string;
  readonly headerKey: boolean;
  readonly body: number;
}

let status = 307;
let toOther = true;
let first: Seen[] = [];
let moved: Seen[] = [];
let other: Seen[] = [];
let home: Server;
let elsewhere: Server;
let base = "";
let otherBase = "";

async function seen(request: IncomingMessage): Promise<Seen> {
  let body = 0;
  for await (const chunk of request) body += (chunk as Buffer).length;
  return {
    method: request.method ?? "",
    headerKey: JSON.stringify(request.headers).includes(KEY),
    body,
  };
}

beforeAll(async () => {
  home = createServer(async (request, response) => {
    const what = await seen(request);
    if (request.url?.startsWith("/moved") === true) {
      moved.push(what);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    first.push(what);
    response.writeHead(status, { location: `${toOther ? otherBase : base}/moved` }).end();
  });
  elsewhere = createServer(async (request, response) => {
    other.push(await seen(request));
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((done) => home.listen(0, "127.0.0.1", done));
  await new Promise<void>((done) => elsewhere.listen(0, "localhost", done));
  base = `http://127.0.0.1:${(home.address() as AddressInfo).port}`;
  otherBase = `http://localhost:${(elsewhere.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const server of [home, elsewhere]) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/** Every address and key option the clients take; each reads the ones it knows. */
const at = (): never =>
  ({
    url: base,
    baseUrl: base,
    endpoint: base,
    workspaceUrl: base,
    host: base,
    indexHost: base,
    apiKey: KEY,
    authToken: KEY,
    authorization: KEY,
    token: KEY,
    password: KEY,
    username: "u",
    user: "u",
    region: "us-east-1",
    graphIdentifier: "g",
    database: "d",
    credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: KEY },
  }) as never;

const picture = { bytes: new Uint8Array([1]), mediaType: "image/png" } as never;
const candidates = {
  query: "q",
  candidates: [{ recordId: "1", citation: "c", textPreview: "t" }],
} as never;

const clients: Record<string, () => unknown> = {
  "azure ai search": () => createAzureSearchFetchClient(at()).request("POST", "/x", { a: 1 }),
  chroma: () => createChromaFetchClient(at()).request("POST", "/x", { a: 1 }),
  databricks: () => createDatabricksVectorSearchFetchClient(at()).request("POST", "/x", { a: 1 }),
  elastic: () => createElasticFetchClient(at()).request("POST", "/x", { a: 1 }),
  mochow: () => createMochowFetchClient(at()).request("POST", "/x", { a: 1 }),
  opensearch: () => createOpenSearchFetchClient(at()).request("POST", "/x", { a: 1 }),
  pinecone: () => createPineconeFetchClient(at()).request("POST", "/x", { a: 1 }),
  qdrant: () => createQdrantFetchClient(at()).request("POST", "/x", { a: 1 }),
  turbopuffer: () => createTurbopufferFetchClient(at()).request("POST", "/x", { a: 1 }),
  upstash: () => createUpstashVectorFetchClient(at()).request("POST", "/x", { a: 1 }),
  weaviate: () => createWeaviateFetchClient(at()).request("POST", "/x", { a: 1 }),
  kuzu: () => createKuzuFetchClient(at()).cypher("RETURN 1"),
  milvus: () => createMilvusFetchClient(at()).request("/x", { a: 1 }),
  neo4j: () => createNeo4jQueryClient(at()).run("RETURN 1"),
  neptune: () => createNeptuneFetchClient(at()).openCypher("RETURN 1"),
  "neptune analytics": () => createNeptuneAnalyticsFetchClient(at()).executeQuery("RETURN 1"),
  "s3 vectors": () => createS3VectorsFetchClient(at()).request("ListIndexes", { a: 1 }),
  "remote memory": () =>
    new OmegaRemoteMemoryBackend({ baseUrl: base, token: KEY }).retrieve("q", 1),
  "gemini embedder": () =>
    createGeminiMultimodalEmbedder({ apiKey: KEY, baseUrl: base } as never).embed("hi"),
  "gemini adapters": () =>
    createGeminiMultimodalAdapters({ apiKey: KEY, baseUrl: base }).visionExtractor.extractImage(
      picture,
    ),
  "openrouter adapters": () =>
    createOpenRouterMultimodalAdapters({ apiKey: KEY, baseUrl: base }).visionExtractor.extractImage(
      picture,
    ),
  "gemini visual scorer": () =>
    createGeminiVisualListwiseScorer({ apiKey: KEY, baseUrl: base } as never).scoreBatch(
      candidates,
    ),
  "openrouter visual scorer": () =>
    createOpenRouterVisualListwiseScorer({ apiKey: KEY, baseUrl: base } as never).scoreBatch(
      candidates,
    ),
  "late interaction encoder": () =>
    createHttpLateInteractionEncoder({
      apiKey: KEY,
      baseUrl: base,
      modelId: "m",
      embeddingDim: 2,
    }).encodeQuery({ query: "q" } as never),
};

async function send(
  name: string,
  next: { readonly status: number; readonly toOther: boolean },
): Promise<string> {
  ({ status, toOther } = next);
  first = [];
  moved = [];
  other = [];
  let result: string;
  try {
    result = `answer ${JSON.stringify(await clients[name]!())}`;
  } catch (error) {
    result = `error ${error instanceof Error ? error.message : String(error)}`;
  }
  expect(first.length, `${name} sent nothing: ${result}`).toBeGreaterThan(0);
  return result;
}

/** These answer with an empty result when a request fails, as they did before. */
const quiet = new Set<string>(["remote memory"]);

describe.each(Object.keys(clients))("%s", (name) => {
  it.each([307, 302])("sends nothing to another host (%s)", async (code) => {
    const result = await send(name, { status: code, toOther: true });
    expect(other).toEqual([]);
    expect(result).not.toContain(KEY);
    if (!quiet.has(name))
      expect(result).toContain(`${base} redirected the request to ${otherBase}, so Omega stopped`);
  });

  it("follows a redirect on its own host", async () => {
    await send(name, { status: 307, toOther: false });
    expect(moved[0]).toEqual(first[0]);
    await send(name, { status: 302, toOther: false });
    expect(moved[0]).toEqual(
      first[0]!.method === "POST"
        ? { method: "GET", headerKey: first[0]!.headerKey, body: 0 }
        : first[0],
    );
  });
});

describe("a server that needs no key", () => {
  it.each<[string, () => unknown]>([
    [
      "chroma",
      () => createChromaFetchClient({ url: base } as never).request("POST", "/x", { a: 1 }),
    ],
    [
      "weaviate",
      () => createWeaviateFetchClient({ url: base } as never).request("POST", "/x", { a: 1 }),
    ],
    ["milvus", () => createMilvusFetchClient({ url: base } as never).request("/x", { a: 1 })],
  ])("may redirect to another host, as before: %s", async (_name, call) => {
    ({ status, toOther } = { status: 307, toOther: true });
    first = [];
    other = [];
    await call();
    expect(other).toEqual([{ method: "POST", headerKey: false, body: first[0]!.body }]);
  });
});
