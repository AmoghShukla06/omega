import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { createProviderFromModel } from "./models.js";
import { createAnthropicFiles } from "./anthropic-files.js";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
} from "./models.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createCohereChatProvider } from "./cohere-chat.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { createSapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { createWatsonxChatProvider } from "./watsonx-chat.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { createVoyageEmbedder } from "./voyage-embedder.js";
import { createCohereEmbedder } from "./cohere-embedder.js";
import { createAzureOpenAIEmbedder } from "./azure-openai-embedder.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { createCloudflareEmbedder } from "./cloudflare-embedder.js";
import { createVertexEmbedder } from "./vertex-embedder.js";
import { createNomicEmbedder } from "./nomic-embedder.js";
import { createMistralEmbedder } from "./mistral-embedder.js";
import { createJinaEmbedder } from "./jina-embedder.js";
import { createHuggingFaceInferenceEmbedder, createTeiEmbedder } from "./huggingface-embedder.js";
import { createOllamaEmbedder } from "./ollama-embedder.js";
import { createGeminiEmbedder } from "./gemini-embedder.js";
import { createVertexMultimodalEmbedder } from "./multimodal-retrieval.js";
import {
  createJinaReranker,
  createPineconeReranker,
  createVoyageReranker,
} from "./hosted-rerankers.js";
import { createCohereReranker } from "./rerankers.js";
import {
  createBraveSearchPort,
  createExaSearchPort,
  createFirecrawlSearchPort,
  createParallelSearchPort,
  createYouSearchPort,
} from "./web-research.js";
import {
  createGoogleSearchPort,
  createPerplexitySearchPort,
  createTavilySearchPort,
} from "./web-search-providers.js";
import { createSerpApiSearchPort, createSerperSearchPort } from "./serp-search-providers.js";
import { createContextSearchPort } from "./context-search-provider.js";
import { QdrantVectorStore } from "./qdrant-vector-store.js";
import { createOmegaOpenAISpeechProvider } from "./speech.js";
import { createOmegaGoogleSpeechProvider } from "./speech-google.js";
import { createVertexImagenProvider } from "./vertex-imagen.js";
import { createVertexVeoProvider } from "./vertex-veo.js";
import { createVertexTtsProvider } from "./vertex-tts.js";
import { openAIModerationClient } from "./moderation-middleware.js";
import { OmegaRemoteLedger } from "./remote-ledger.js";
import { OmegaRemoteModelPool } from "./remote-model-pool.js";
import { OmegaRemoteCapabilityPlane } from "./remote-capability-plane.js";
import { OmegaRemoteCapabilityRegistry } from "./remote-capability-registry.js";
import { createVertexVectorSearchFetchTransport } from "./memory-vertex-vector-search-client.js";
import { OpenAiFineTuneTrainer } from "./trainer.js";
import { importOpenApiTools } from "./openapi.js";
import { McpHttpClient } from "./mcp.js";
import { A2AHttpClient } from "./a2a-client.js";
import { createS3ArtifactFs } from "./harness-os/artifact/s3-store.js";
import { loadS3Documents } from "./object-storage-loaders.js";
import { createFigmaTools } from "./connectors/figma.js";
import { createSupabaseTools } from "./connectors/supabase.js";
import { createPipedriveTools } from "./connectors/pipedrive.js";
import { createYouTubeTools } from "./connectors/youtube.js";
import { routedFetch } from "./harness-os/tenant-lease/routed-fetch.js";
import { markKeepsToHost, sameHostFetch } from "./same-host-fetch.js";
import {
  createOmegaRuntimeAdapterManifest,
  dispatchOmegaRuntimeAdapterBridge,
} from "./runtime-adapters.js";

const KEY = "stub-credential";

type Mode = "other-307" | "other-302" | "same-307" | "same-302";
interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headerKey: boolean;
  readonly body: number;
}

let mode: Mode = "other-307";
let first: Seen[] = [];
let moved: Seen[] = [];
let other: Seen[] = [];
let home: Server;
let elsewhere: Server;
let base = "";
let otherBase = "";

async function seen(request: IncomingMessage): Promise<Seen> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  return {
    method: request.method ?? "",
    url: request.url ?? "",
    body: body.length,
    headerKey: JSON.stringify(request.headers).includes(KEY),
  };
}

beforeAll(async () => {
  home = createServer(async (request, response) => {
    const what = await seen(request);
    if (what.url.startsWith("/moved")) {
      moved.push(what);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    first.push(what);
    const [where, status] = mode.split("-") as [string, string];
    response
      .writeHead(Number(status), {
        // The address on the other host repeats the query.
        location: `${where === "other" ? otherBase : base}/moved${where === "other" ? what.url : what.url.split("?")[0]}`,
      })
      .end();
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

/** For a client whose address is fixed: the same request, sent to the stub instead of the vendor. */
const mapped: typeof fetch = (input, init) => {
  const url = new URL(String(input));
  return fetch(`${base}${url.pathname}${url.search}`, init);
};

const ask = { messages: [{ role: "user", content: "hello" }], tools: [] } as never;
const drain = async (stream: AsyncIterable<unknown> | undefined): Promise<void> => {
  for await (const _ of stream!) {
    /* read to the end */
  }
};
const token = async (): Promise<string> => KEY;
const documents = [
  { id: "1", pageContent: "one", metadata: {} },
  { id: "2", pageContent: "two", metadata: {} },
] as never;
const embed = {
  id: "stub",
  dimensions: 1,
  embedBatch: async (texts: readonly string[]) => texts.map(() => [1]),
} as never;
const google = {
  project: "p",
  location: "us-central1",
  serviceAccount: {} as never,
  tokenSource: token,
  fetch: mapped,
};

const clients: Record<string, () => unknown> = {
  "chat completions": () =>
    new ChatCompletionsCompatibleProvider({
      id: "x",
      model: "m",
      baseUrl: base,
      apiKey: KEY,
    } as never).generate(ask),
  "chat completions, own headers": () =>
    new ChatCompletionsCompatibleProvider({
      id: "x",
      model: "m",
      baseUrl: base,
      defaultHeaders: { "x-team-key": KEY },
    } as never).generate(ask),
  "chat completions, stream": () =>
    drain(
      new ChatCompletionsCompatibleProvider({
        id: "x",
        model: "m",
        baseUrl: base,
        defaultHeaders: { "api-key": KEY },
      } as never).stream!(ask),
    ),
  responses: () =>
    new StructuredResponsesProvider({
      id: "x",
      model: "m",
      baseUrl: base,
      apiKey: KEY,
      defaultHeaders: { "api-key": KEY },
    } as never).generate(ask),
  "anthropic messages": () =>
    new AnthropicMessagesProvider({
      id: "x",
      model: "m",
      authMode: "apiKey",
      baseUrl: base,
      token,
    } as never).generate(ask),
  "anthropic messages, stream": () =>
    drain(
      new AnthropicMessagesProvider({
        id: "x",
        model: "m",
        authMode: "apiKey",
        baseUrl: base,
        token,
      } as never).stream!(ask),
    ),
  "anthropic files": () =>
    createAnthropicFiles(
      new AnthropicMessagesProvider({
        id: "x",
        model: "m",
        authMode: "apiKey",
        baseUrl: base,
        token,
      } as never),
    ).list(),
  "azure openai": () =>
    createAzureOpenAIProvider({ endpoint: base, deployment: "d", apiKey: KEY } as never).generate(
      ask,
    ),
  bedrock: () =>
    createBedrockProvider({
      model: "m",
      region: "us-east-1",
      endpoint: base,
      apiKey: KEY,
    }).generate(ask),
  "bedrock, signed": () =>
    createBedrockProvider({
      model: "m",
      region: "us-east-1",
      endpoint: base,
      credentials: { accessKeyId: "a", secretAccessKey: "b", sessionToken: KEY },
    }).generate(ask),
  cohere: () => createCohereChatProvider({ model: "m", baseUrl: base, apiKey: KEY }).generate(ask),
  ollama: () =>
    createOllamaChatProvider({
      model: "m",
      baseUrl: base,
      apiKey: KEY,
      defaultHeaders: { "x-team-key": KEY },
    }).generate(ask),
  "sap ai core": () =>
    createSapAiCoreChatProvider({
      model: "m",
      apiUrl: base,
      deploymentId: "d",
      token,
      defaultHeaders: { "x-team-key": KEY },
    }).generate(ask),
  watsonx: () =>
    createWatsonxChatProvider({
      model: "m",
      baseUrl: base,
      projectId: "p",
      token,
      defaultHeaders: { "x-team-key": KEY },
    }).generate(ask),
  "vertex anthropic": () =>
    createVertexAnthropicProvider({
      project: "p",
      location: "us-east5",
      model: "m",
      tokenSource: token,
      baseUrl: base,
    }).generate(ask),
  "vertex gemini": () =>
    createVertexGeminiStreamingProvider({
      project: "p",
      location: "us-central1",
      model: "m",
      tokenSource: token,
      fetch: mapped,
    } as never).generate(ask),
  "openai: route": () =>
    createProviderFromModel("openai:gpt-4.1", {
      env: { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: base },
    } as never).generate(ask),
  "openai embeddings": () =>
    createOpenAIEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "voyage embeddings": () =>
    createVoyageEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "cohere embeddings": () =>
    createCohereEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "azure openai embeddings": () =>
    createAzureOpenAIEmbedder({ endpoint: base, deployment: "d", apiKey: KEY } as never).embedBatch(
      ["hello"],
    ),
  "bedrock embeddings": () =>
    createBedrockEmbedder({ region: "us-east-1", endpoint: base, apiKey: KEY }).embedBatch([
      "hello",
    ]),
  "cloudflare embeddings": () =>
    createCloudflareEmbedder({ apiToken: KEY, accountId: "a", baseUrl: base }).embedBatch([
      "hello",
    ]),
  "vertex embeddings": () =>
    createVertexEmbedder({ getToken: token, project: "p", fetch: mapped }).embedBatch(["hello"]),
  "nomic embeddings": () =>
    createNomicEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "mistral embeddings": () =>
    createMistralEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "jina embeddings": () => createJinaEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "tei embeddings": () => createTeiEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "hugging face embeddings": () =>
    createHuggingFaceInferenceEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "ollama embeddings": () =>
    createOllamaEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "gemini embeddings": () =>
    createGeminiEmbedder({ apiKey: KEY, baseUrl: base }).embedBatch(["hello"]),
  "vertex multimodal embeddings": () =>
    createVertexMultimodalEmbedder({ getToken: token, project: "p", fetch: mapped }).embedTexts([
      "hello",
    ]),
  "voyage rerank": () =>
    createVoyageReranker({ apiKey: KEY, baseUrl: base }).compress(documents, "q"),
  "jina rerank": () => createJinaReranker({ apiKey: KEY, baseUrl: base }).compress(documents, "q"),
  "pinecone rerank": () =>
    createPineconeReranker({ apiKey: KEY, baseUrl: base }).compress(documents, "q"),
  "cohere rerank": () =>
    createCohereReranker({ apiKey: KEY, baseUrl: base }).compress(documents, "q"),
  "brave search": () =>
    createBraveSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "parallel search": () =>
    createParallelSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "firecrawl search": () =>
    createFirecrawlSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "exa search": () =>
    createExaSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "you search": () =>
    createYouSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "google search": () =>
    createGoogleSearchPort({ apiKey: KEY, cx: "c", endpoint: `${base}/s` } as never).search(
      "q",
      {} as never,
    ),
  "tavily search": () =>
    createTavilySearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "perplexity search": () =>
    createPerplexitySearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "serper search": () =>
    createSerperSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "serpapi search": () =>
    createSerpApiSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "context search": () =>
    createContextSearchPort({ apiKey: KEY, endpoint: `${base}/s` }).search("q", {} as never),
  "qdrant vector store": () =>
    new QdrantVectorStore({
      url: base,
      apiKey: KEY,
      collectionName: "c",
      embedder: embed,
    }).addDocuments(documents),
  "openai speech": () =>
    createOmegaOpenAISpeechProvider({
      baseUrl: base,
      apiKey: KEY,
      defaultHeaders: { "x-team-key": KEY },
    } as never).synthesize({ text: "hi" }),
  "google speech": () =>
    createOmegaGoogleSpeechProvider({ project: "p", tokenSource: token, fetch: mapped }).synthesize(
      { text: "hi" },
    ),
  "vertex imagen": () =>
    createVertexImagenProvider({ ...google, model: "m" }).generateImages("a cat"),
  "vertex veo": () => createVertexVeoProvider({ ...google, model: "m" }).generateVideo("a cat"),
  "vertex tts": () => createVertexTtsProvider(google).generateAudio("hi", { kind: "speech" }),
  "openai moderation": () =>
    openAIModerationClient({ apiKey: KEY, baseUrl: base }).moderate("hi" as never),
  "remote ledger": () => new OmegaRemoteLedger({ baseUrl: base, token: KEY }).summary(),
  "remote model pool": () => new OmegaRemoteModelPool({ baseUrl: base, token: KEY }).rankings(),
  "remote capability plane": () =>
    new OmegaRemoteCapabilityPlane({ baseUrl: base, token: KEY }).recall(1),
  "remote capability registry": () =>
    new OmegaRemoteCapabilityRegistry({ baseUrl: base, token: KEY }).list(),
  "vertex vector search": () =>
    createVertexVectorSearchFetchTransport({ tokenSource: token }).request("POST", `${base}/v`, {
      a: 1,
    }),
  "fine-tune trainer": () =>
    new OpenAiFineTuneTrainer({ fetch: fetch as never, apiKey: KEY, baseUrl: base }).train({
      jsonl: "{}",
      baseModel: "m",
    } as never),
  "openapi tool": () =>
    importOpenApiTools(
      {
        openapi: "3.0.0",
        info: { title: "t", version: "1" },
        components: { securitySchemes: { k: { type: "apiKey", in: "header", name: "x-api-key" } } },
        security: [{ k: [] }],
        paths: {
          "/thing": {
            post: {
              operationId: "thing",
              requestBody: { content: { "application/json": { schema: { type: "object" } } } },
              responses: {},
            },
          },
        },
      } as never,
      { baseUrl: base, credentials: { k: KEY } } as never,
    )[0]!.execute({ body: { a: 1 } } as never, {} as never),
  "mcp over http": () =>
    new McpHttpClient({ url: `${base}/mcp`, headers: { "x-api-key": KEY } } as never).listTools(),
  "routed tenant request": () =>
    routedFetch({ a: base } as never, "t", { headers: { "x-api-key": KEY }, body: "{}" } as never),
  "runtime adapter": () =>
    dispatchOmegaRuntimeAdapterBridge(
      createOmegaRuntimeAdapterManifest({
        id: "a",
        endpoint: base,
        runtimeProtocols: ["custom"],
        capabilities: ["agent_run"],
      } as never),
      { operation: "invoke", objective: "o" } as never,
      { headers: { "x-api-key": KEY } },
    ),
  "a2a client": () =>
    new A2AHttpClient({
      endpointUrl: `${base}/a2a`,
      headers: { "x-api-key": KEY },
    } as never).sendMessage({
      message: { role: "user", parts: [{ kind: "text", text: "hi" }], messageId: "1" },
    } as never),
  "s3 artifacts": () =>
    createS3ArtifactFs({
      endpoint: base,
      bucket: "b",
      accessKeyId: "a",
      secretAccessKey: "s",
      sessionToken: KEY,
    } as never).put("x", { contentType: "text/plain" } as never),
  "s3 documents": () =>
    loadS3Documents({
      bucket: "bucket",
      region: "us-east-1",
      credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: KEY },
      fetch: mapped,
    }),
  "figma tools": () =>
    createFigmaTools({ token: KEY, fetch: mapped } as never)
      .find((tool) => /file/.test(tool.name))!
      .execute({ fileKey: "abcdefghijkl" } as never, {} as never),
  "supabase tools": () =>
    createSupabaseTools({
      token: KEY,
      projectUrl: "https://abcdefghijklmnopqrst.supabase.co",
      fetch: mapped,
    } as never)
      .find((tool) => tool.name === "supabase_select")!
      .execute({ table: "t" } as never, {} as never),
  "pipedrive tools": () =>
    createPipedriveTools({ token: KEY, companyDomain: "abc", fetch: mapped } as never)
      .find((tool) => /search|list/.test(tool.name))!
      .execute({ term: "abc", query: "abc" } as never, {} as never),
  "youtube tools": () =>
    createYouTubeTools({ apiKey: KEY, fetch: mapped } as never)
      .find((tool) => /search/.test(tool.name))!
      .execute({ q: "abc" } as never, {} as never),
};

const outcome = async (run: () => unknown): Promise<string> => {
  try {
    return `answer ${JSON.stringify(await run())?.slice(0, 60)}`;
  } catch (error) {
    return `error ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
  }
};

/** These refuse every redirect, on their own host too, as they did before. */
const refuseEveryRedirect = new Set(["mcp over http"]);

async function send(name: string, next: Mode): Promise<string> {
  mode = next;
  first = [];
  moved = [];
  other = [];
  const result = await outcome(clients[name]!);
  expect(first.length, `${name} sent nothing: ${result}`).toBeGreaterThan(0);
  return result;
}

describe.each(Object.keys(clients))("%s", (name) => {
  it.each(["other-307", "other-302"] as const)(
    "sends nothing to another host (%s)",
    async (next) => {
      const result = await send(name, next);
      expect(other).toEqual([]);
      expect(result).not.toContain(KEY);
    },
  );

  it("follows a redirect on its own host", async () => {
    await send(name, "same-307");
    if (refuseEveryRedirect.has(name)) {
      expect(moved).toEqual([]);
      return;
    }
    expect(moved[0]).toMatchObject({
      method: first[0]!.method,
      headerKey: first[0]!.headerKey,
      body: first[0]!.body,
    });
    await send(name, "same-302");
    expect(moved[0]).toMatchObject(
      first[0]!.method === "POST"
        ? { method: "GET", headerKey: first[0]!.headerKey, body: 0 }
        : { method: first[0]!.method, headerKey: first[0]!.headerKey, body: first[0]!.body },
    );
  });
});

describe("a key the client cannot see in a header", () => {
  const adding: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-api-key", KEY);
    return fetch(input, { ...init, headers });
  };
  const keyInQuery = (name: string) => () =>
    importOpenApiTools(
      {
        openapi: "3.0.0",
        info: { title: "t", version: "1" },
        components: { securitySchemes: { k: { type: "apiKey", in: "query", name } } },
        security: [{ k: [] }],
        paths: { "/thing": { get: { operationId: "thing", responses: {} } } },
      } as never,
      { baseUrl: base, credentials: { k: KEY } } as never,
    )[0]!.execute({} as never, {} as never);
  const post: RequestInit = { method: "POST", body: JSON.stringify({ api_key: KEY }) };

  it.each<[string, () => unknown]>([
    [
      "added by the caller's own fetch: chat",
      () =>
        createOllamaChatProvider({ model: "m", baseUrl: base, fetch: adding } as never).generate(
          ask,
        ),
    ],
    [
      "added by the caller's own fetch: embeddings",
      () => createOllamaEmbedder({ baseUrl: base, fetch: adding }).embedBatch(["hello"]),
    ],
    [
      "added by the caller's own fetch: vector store",
      () =>
        new QdrantVectorStore({
          url: base,
          collectionName: "c",
          embedder: embed,
          fetch: adding,
        } as never).addDocuments(documents),
    ],
    [
      "added by the caller's own fetch: a2a",
      () =>
        new A2AHttpClient({ endpointUrl: `${base}/a2a`, fetch: adding } as never).sendMessage({
          message: { role: "user", parts: [{ kind: "text", text: "hi" }], messageId: "1" },
        } as never),
    ],
    ["in the body", () => sameHostFetch(fetch, { keyInBody: true })(`${base}/s`, post)],
    [
      "in the body, over a fetch that is kept to its host already",
      () => sameHostFetch(sameHostFetch(fetch), { keyInBody: true })(`${base}/s`, post),
    ],
    [
      "in the body, over a transport marked as kept",
      () =>
        sameHostFetch(
          markKeepsToHost((...sent: Parameters<typeof fetch>) => sameHostFetch(fetch)(...sent)),
          { keyInBody: true },
        )(`${base}/s`, post),
    ],
    ["in the query: code", keyInQuery("code")],
    ["in the query: a name of the caller's own", keyInQuery("team")],
    ["the query itself", () => sameHostFetch(fetch)(`${base}/s?${KEY}`)],
  ])("%s", async (_name, call) => {
    for (const next of ["other-307", "other-302"] as const) {
      mode = next;
      first = [];
      other = [];
      const result = await outcome(call);
      expect(first.length, result).toBeGreaterThan(0);
      expect(other).toEqual([]);
      expect(result).not.toContain(KEY);
    }
    mode = "same-307";
    moved = [];
    await outcome(call);
    expect(moved.length).toBeGreaterThan(0);
  });
});

describe("a server that needs no key", () => {
  it.each<[string, () => unknown]>([
    [
      "ollama",
      () => createOllamaChatProvider({ model: "m", baseUrl: base } as never).generate(ask),
    ],
    [
      "chat completions",
      () =>
        new ChatCompletionsCompatibleProvider({
          id: "x",
          model: "m",
          baseUrl: base,
          apiKey: "",
        } as never).generate(ask),
    ],
    ["ollama embeddings", () => createOllamaEmbedder({ baseUrl: base }).embedBatch(["hello"])],
    [
      "qdrant vector store",
      () =>
        new QdrantVectorStore({ url: base, collectionName: "c", embedder: embed }).addDocuments(
          documents,
        ),
    ],
  ])("may redirect to another host, as before: %s", async (_name, call) => {
    mode = "other-307";
    first = [];
    other = [];
    await outcome(call);
    expect(first.length).toBeGreaterThan(0);
    expect(other[0]).toMatchObject({
      method: first[0]!.method,
      headerKey: false,
      body: first[0]!.body,
    });
  });
});
