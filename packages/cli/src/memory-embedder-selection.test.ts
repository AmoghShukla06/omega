import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { BatchMemoryEmbedder } from "@omega/core";
import {
  MEMORY_EMBEDDER_AUTO_ORDER,
  MEMORY_EMBEDDER_PROVIDERS,
  selectMemoryEmbedder,
  type MemoryEmbedderSelectionOptions
} from "./memory-embedder-selection.js";

/**
 * Which embedder the CLI picks once semantic recall is opted into, and what it tells the user. The
 * OpenAI-compatible and Azure routes run against a recording server on 127.0.0.1 named through the
 * same variables a user sets; the Vertex AI route is a stub, as model-resolver.test.ts covers it.
 */

interface Received {
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: { model?: string; input?: string[]; dimensions?: number; texts?: string[]; input_type?: string; inputText?: string };
}

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/**
 * An embeddings server that answers by path: Cohere's `/v2/embed`, Bedrock's `/model/<id>/invoke`, and
 * the OpenAI shape otherwise. Each vector is [length, 1, 0, …] at `dims`, or `status` answers every request.
 */
async function embeddingsServer(dims: number, status?: number): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const body = JSON.parse(raw) as Received["body"];
      received.push({ path: req.url ?? "", headers: req.headers, body });
      res.writeHead(status ?? 200, { "content-type": "application/json" });
      if (status !== undefined) {
        res.end(JSON.stringify({ error: { message: "model not found" } }));
        return;
      }
      const vector = (text: string) => [text.length, 1, ...new Array<number>(dims - 2).fill(0)];
      if (req.url === "/v2/embed") {
        res.end(JSON.stringify({ embeddings: { float: (body.texts ?? []).map(vector) } }));
      } else if (/^\/model\/[^/]+\/invoke$/.test(req.url ?? "")) {
        res.end(JSON.stringify({ embedding: vector(body.inputText ?? ""), inputTextTokenCount: 1 }));
      } else {
        res.end(JSON.stringify({ data: (body.input ?? []).map((text, index) => ({ index, embedding: vector(text) })) }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => { server.closeAllConnections(); server.close(); } });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

const vertexStub = { id: "vertex-embedder:text-embedding-004+task_type", dimensions: 768 } as BatchMemoryEmbedder;

function select(env: Record<string, string>, overrides: Partial<MemoryEmbedderSelectionOptions> = {}) {
  const notices: string[] = [];
  const vertexCalls: Array<{ model: string | undefined; dimensions: number | undefined }> = [];
  const embedder = selectMemoryEmbedder({
    env,
    vertex: (model, dimensions) => {
      vertexCalls.push({ model, dimensions });
      return undefined;
    },
    notice: (line) => notices.push(line),
    ...overrides
  });
  return { embedder, notices, vertexCalls };
}

describe("selectMemoryEmbedder — the provider order", () => {
  it("documents the order it tries, and every name OMEGA_EMBEDDER takes", () => {
    expect(MEMORY_EMBEDDER_AUTO_ORDER).toEqual(["vertex", "azure", "openai", "cohere", "bedrock", "gemini"]);
    expect(MEMORY_EMBEDDER_PROVIDERS).toEqual(["vertex", "azure", "openai", "cohere", "bedrock", "gemini", "ollama", "lmstudio"]);
  });

  it("builds a lazy local fallback when no hosted provider's credentials are set", () => {
    const { embedder, notices, vertexCalls } = select({});
    expect(embedder?.id).toBe("local-auto-embedder:nomic-embed-text@768");
    expect(notices).toEqual([]);
    expect(vertexCalls).toHaveLength(1);
  });

  it("detects Ollama on the first memory request and sends no hosted key", async () => {
    const requests: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      requests.push(url);
      if (url === "http://localhost:11434/v1/models") return Response.json({ data: [{ id: "nomic-embed-text" }] });
      return Response.json({ data: [{ index: 0, embedding: [1, ...new Array<number>(767).fill(0)] }] });
    };
    const { embedder, notices } = select({}, { fetch });
    expect(await embedder?.embed("paraphrased memory")).toHaveLength(768);
    expect(requests).toEqual(["http://localhost:11434/v1/models", "http://localhost:11434/v1/embeddings"]);
    expect(notices).toEqual([
      "omega: memory recall is embedding text with Ollama nomic-embed-text at http://localhost:11434/v1; " +
        "detected Ollama at http://localhost:11434/v1; memory text goes to that server. " +
        "To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("tries LM Studio after Ollama is unavailable and stays lexical when both are absent", async () => {
    const requests: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/v1/models")) return Response.json({ error: "not running" }, { status: 503 });
      throw new Error("embedding should not be sent without a local server");
    };
    const { embedder, notices } = select({}, { fetch });
    const [result] = (await embedder?.embedMany?.(["offline paraphrase"])) ?? [];
    expect(result?.degraded).toBe(true);
    expect(requests).toEqual(["http://localhost:11434/v1/models", "http://localhost:1234/v1/models"]);
    expect(notices).toEqual([
      "omega: no Ollama or LM Studio embedding server was detected; memory recall stays lexical. " +
        "Start one, or set OMEGA_EMBEDDER to choose a local server.\n"
    ]);
  });

  it("uses OpenAI when OPENAI_API_KEY is the only key", () => {
    const { embedder } = select({ OPENAI_API_KEY: "sk-test" });
    expect(embedder?.id).toBe("openai-embedder:text-embedding-3-small@1536");
  });

  it("keeps Vertex AI first, so an existing opted-in setup keeps its vectors", () => {
    const { embedder } = select({ OPENAI_API_KEY: "sk-test" }, { vertex: () => vertexStub });
    expect(embedder).toBe(vertexStub);
  });

  it("prefers an Azure embedding deployment over OPENAI_API_KEY", () => {
    const azure = {
      AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com",
      AZURE_OPENAI_API_KEY: "azure-key",
      AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "embeddings"
    };
    expect(select({ ...azure, OPENAI_API_KEY: "sk-test" }).embedder?.id).toBe("azure-openai-embedder:embeddings@1536");
    // No embedding deployment: Azure is skipped, not guessed.
    const { AZURE_OPENAI_EMBEDDING_DEPLOYMENT: _unused, ...chatOnly } = azure;
    expect(select({ ...chatOnly, OPENAI_API_KEY: "sk-test" }).embedder?.id).toBe("openai-embedder:text-embedding-3-small@1536");
  });

  it("uses Cohere after OpenAI, and Amazon Bedrock last, from a Bedrock API key and a region", () => {
    const titan = "bedrock-embedder:amazon.titan-embed-text-v2:0@1024";
    expect(select({ COHERE_API_KEY: "co" }).embedder?.id).toBe("cohere-embedder:embed-v4.0@1536");
    expect(select({ CO_API_KEY: "co" }).embedder?.id).toBe("cohere-embedder:embed-v4.0@1536");
    expect(select({ COHERE_API_KEY: "co", OPENAI_API_KEY: "sk" }).embedder?.id).toBe("openai-embedder:text-embedding-3-small@1536");
    const bedrockKey = { AWS_BEARER_TOKEN_BEDROCK: "k", AWS_DEFAULT_REGION: "eu-west-1" };
    expect(select(bedrockKey).embedder?.id).toBe(titan);
    expect(select({ ...bedrockKey, COHERE_API_KEY: "co" }).embedder?.id).toBe("cohere-embedder:embed-v4.0@1536");
    // A Bedrock API key without a region is not taken as a request for Bedrock; local recall remains available.
    expect(select({ AWS_BEARER_TOKEN_BEDROCK: "k" }).embedder?.id).toBe("local-auto-embedder:nomic-embed-text@768");
  });

  it("uses Gemini from GEMINI_API_KEY or GOOGLE_API_KEY alone, and last, so no other key changes provider", () => {
    const gemini = "gemini-embedder:gemini-embedding-001@3072";
    expect(select({ GEMINI_API_KEY: "gm" }).embedder?.id).toBe(gemini);
    expect(select({ GOOGLE_API_KEY: "gk" }).embedder?.id).toBe(gemini);
    expect(select({ OPENAI_API_KEY: "sk", GEMINI_API_KEY: "gm" }).embedder?.id).toBe("openai-embedder:text-embedding-3-small@1536");
    expect(select({ COHERE_API_KEY: "co", GOOGLE_API_KEY: "gk" }).embedder?.id).toBe("cohere-embedder:embed-v4.0@1536");
    const bedrockKey = { AWS_BEARER_TOKEN_BEDROCK: "k", AWS_DEFAULT_REGION: "eu-west-1" };
    expect(select({ ...bedrockKey, GEMINI_API_KEY: "gm" }).embedder?.id).toBe("bedrock-embedder:amazon.titan-embed-text-v2:0@1024");
    expect(select({ GEMINI_API_KEY: "gm" }, { vertex: () => vertexStub }).embedder).toBe(vertexStub);
  });

  it("does not pick Amazon Bedrock from AWS access keys, which are often set for other services, unless OMEGA_EMBEDDER names it", () => {
    const aws = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret", AWS_REGION: "us-east-1" };
    const { embedder, notices } = select(aws);
    expect(embedder?.id).toBe("local-auto-embedder:nomic-embed-text@768");
    expect(notices).toEqual([]);
    expect(select({ ...aws, OMEGA_EMBEDDER: "bedrock" }).embedder?.id).toBe("bedrock-embedder:amazon.titan-embed-text-v2:0@1024");
  });

  it("OMEGA_OFFLINE=1 picks nothing, whatever keys are set", () => {
    const { embedder, vertexCalls } = select({ OMEGA_OFFLINE: "1", OPENAI_API_KEY: "sk-test" });
    expect(embedder).toBeUndefined();
    expect(vertexCalls).toHaveLength(0);
  });
});

describe("selectMemoryEmbedder — the Vertex AI vector length", () => {
  // The Vertex AI embedder neither asks for a length nor checks the one it gets back, so the CLI must
  // build it at the length its model really returns: its fallback vectors use that length, and a store
  // holding two lengths scores every cross-length pair 0.
  function vertexBuilder() {
    const calls: Array<{ model: string | undefined; dimensions: number | undefined }> = [];
    const vertex = (model: string | undefined, dimensions: number | undefined) => {
      calls.push({ model, dimensions });
      return { id: `vertex-embedder:${model ?? "text-embedding-004"}+task_type`, dimensions: dimensions ?? 768 } as BatchMemoryEmbedder;
    };
    return { calls, vertex };
  }

  it("builds Vertex AI at the length its model returns", () => {
    for (const [model, dimensions] of [
      [undefined, 768],
      ["text-embedding-004", 768],
      ["text-embedding-005", 768],
      ["text-multilingual-embedding-002", 768],
      ["gemini-embedding-001", 3072]
    ] as const) {
      const { calls, vertex } = vertexBuilder();
      const { embedder, notices } = select(model === undefined ? {} : { OMEGA_EMBEDDING_MODEL: model }, { vertex });
      expect(calls).toEqual([{ model, dimensions }]);
      expect(embedder?.dimensions).toBe(dimensions);
      expect(notices).toEqual([]);
    }
  });

  it("accepts an OMEGA_EMBEDDING_DIMENSIONS equal to the model's length", () => {
    const { calls, vertex } = vertexBuilder();
    const { embedder } = select({ OMEGA_EMBEDDING_MODEL: "gemini-embedding-001", OMEGA_EMBEDDING_DIMENSIONS: "3072" }, { vertex });
    expect(calls).toEqual([{ model: "gemini-embedding-001", dimensions: 3072 }]);
    expect(embedder?.dimensions).toBe(3072);
  });

  it("refuses an OMEGA_EMBEDDING_DIMENSIONS that differs from the model's length, instead of mixing two lengths", () => {
    const shorter = select({ OMEGA_EMBEDDING_DIMENSIONS: "256" }, { vertex: vertexBuilder().vertex });
    expect(shorter.embedder).toBeUndefined();
    expect(shorter.notices).toEqual([
      "omega: Vertex AI text-embedding-004 returns vectors of 768 numbers, not the 256 that OMEGA_EMBEDDING_DIMENSIONS sets, " +
        "so unset it or set it to 768; memory recall stays lexical.\n"
    ]);
    const gemini = select({ OMEGA_EMBEDDING_MODEL: "gemini-embedding-001", OMEGA_EMBEDDING_DIMENSIONS: "768" }, { vertex: vertexBuilder().vertex });
    expect(gemini.embedder).toBeUndefined();
    expect(gemini.notices[0]).toContain("Vertex AI gemini-embedding-001 returns vectors of 3072 numbers, not the 768");
  });

  it("needs OMEGA_EMBEDDING_DIMENSIONS for a Vertex AI model whose length it does not know, and then builds at that length", () => {
    const missing = select({ OMEGA_EMBEDDING_MODEL: "my-tuned-embedder" }, { vertex: vertexBuilder().vertex });
    expect(missing.embedder).toBeUndefined();
    expect(missing.notices).toEqual([
      "omega: the vector length of Vertex AI embedding model my-tuned-embedder is not known; set OMEGA_EMBEDDING_DIMENSIONS to the length it returns, " +
        "or OMEGA_EMBEDDER to the provider that serves it; memory recall stays lexical.\n"
    ]);
    const { calls, vertex } = vertexBuilder();
    const given = select({ OMEGA_EMBEDDING_MODEL: "my-tuned-embedder", OMEGA_EMBEDDING_DIMENSIONS: "1024" }, { vertex });
    expect(calls).toEqual([{ model: "my-tuned-embedder", dimensions: 1024 }]);
    expect(given.embedder?.dimensions).toBe(1024);
  });

  it("checks nothing for Vertex AI without its key, so a model meant for the next provider reaches it", () => {
    const { embedder, notices } = select({ OPENAI_API_KEY: "sk-test", OMEGA_EMBEDDING_MODEL: "text-embedding-3-large" });
    expect(embedder?.id).toBe("openai-embedder:text-embedding-3-large@3072");
    expect(notices).toEqual([]);
  });

  it("a Vertex AI model set in code wins over OMEGA_EMBEDDING_MODEL, and sets the length", () => {
    const { calls, vertex } = vertexBuilder();
    select({ OMEGA_EMBEDDING_MODEL: "text-embedding-005" }, { vertex, vertexModel: "gemini-embedding-001" });
    expect(calls).toEqual([{ model: "gemini-embedding-001", dimensions: 3072 }]);
  });
});

describe("selectMemoryEmbedder — OMEGA_EMBEDDER and its settings", () => {
  it("OMEGA_EMBEDDER=openai skips Vertex AI", () => {
    const { embedder, vertexCalls } = select({ OMEGA_EMBEDDER: "openai", OPENAI_API_KEY: "sk-test" }, { vertex: () => vertexStub });
    expect(embedder?.id).toBe("openai-embedder:text-embedding-3-small@1536");
    expect(vertexCalls).toHaveLength(0);
  });


  it("explains an explicit choice it cannot build, and stays lexical", () => {
    const azure = select({ OMEGA_EMBEDDER: "azure", AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "k" });
    expect(azure.embedder).toBeUndefined();
    expect(azure.notices).toHaveLength(1);
    expect(azure.notices[0]).toMatch(/^omega: OMEGA_EMBEDDER=azure needs .*AZURE_OPENAI_EMBEDDING_DEPLOYMENT.*memory recall stays lexical\.\n$/);

    const vertex = select({ OMEGA_EMBEDDER: "vertex" });
    expect(vertex.notices[0]).toMatch(/OMEGA_EMBEDDER=vertex needs a service-account key/);

    const openai = select({ OMEGA_EMBEDDER: "openai" });
    expect(openai.notices[0]).toMatch(/OMEGA_EMBEDDER=openai needs OPENAI_API_KEY/);

    const unknown = select({ OMEGA_EMBEDDER: "bogus", OPENAI_API_KEY: "sk-test" });
    expect(unknown.embedder).toBeUndefined();
    expect(unknown.notices[0]).toContain("OMEGA_EMBEDDER=bogus is not one of vertex, azure, openai, cohere, bedrock, gemini, ollama, lmstudio");

    const cohere = select({ OMEGA_EMBEDDER: "cohere" });
    expect(cohere.notices[0]).toMatch(/OMEGA_EMBEDDER=cohere needs COHERE_API_KEY or CO_API_KEY/);

    const gemini = select({ OMEGA_EMBEDDER: "gemini", OPENAI_API_KEY: "sk-test" });
    expect(gemini.embedder).toBeUndefined();
    expect(gemini.notices).toEqual(["omega: OMEGA_EMBEDDER=gemini needs GEMINI_API_KEY or GOOGLE_API_KEY; memory recall stays lexical.\n"]);
  });

  it("needs OMEGA_EMBEDDING_DIMENSIONS for a model whose length it does not know", () => {
    const missing = select({ OMEGA_EMBEDDER: "ollama", OMEGA_EMBEDDING_MODEL: "my-embedder" });
    expect(missing.embedder).toBeUndefined();
    expect(missing.notices[0]).toContain("OMEGA_EMBEDDING_DIMENSIONS");
    const given = select({ OMEGA_EMBEDDER: "ollama", OMEGA_EMBEDDING_MODEL: "my-embedder", OMEGA_EMBEDDING_DIMENSIONS: "512" });
    expect(given.embedder?.id).toBe("openai-embedder:my-embedder@512");
    const bad = select({ OMEGA_EMBEDDER: "openai", OPENAI_API_KEY: "k", OMEGA_EMBEDDING_DIMENSIONS: "lots" });
    expect(bad.embedder).toBeUndefined();
    expect(bad.notices[0]).toContain("OMEGA_EMBEDDING_DIMENSIONS=lots is not a positive whole number");
  });

  it("OMEGA_EMBEDDER=ollama embeds on a local server with nomic-embed-text, keyless, and says where once", async () => {
    const local = await embeddingsServer(768);
    const { embedder, notices } = select({ OMEGA_EMBEDDER: "ollama", OMEGA_EMBEDDING_BASE_URL: `${local.url}/v1` });
    expect(embedder?.id).toBe("openai-embedder:nomic-embed-text@768");
    expect(notices).toEqual([]); // building sends nothing and says nothing
    await embedder?.embed("   "); // an empty text is never sent, so nothing is disclosed yet
    expect(notices).toEqual([]);
    await embedder?.embed("first memory");
    await embedder?.embed("second memory");
    expect(local.received.map((request) => request.path)).toEqual(["/v1/embeddings", "/v1/embeddings"]);
    expect(local.received[0]!.headers).not.toHaveProperty("authorization");
    expect(local.received[0]!.body).toEqual({ model: "nomic-embed-text", input: ["first memory"] });
    expect(notices).toEqual([
      `omega: memory recall is embedding text with Ollama nomic-embed-text at ${local.url}/v1; memory text goes to that server. ` +
        "To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("OMEGA_EMBEDDER=lmstudio defaults to LM Studio's port and its bundled embedding model", () => {
    const { embedder } = select({ OMEGA_EMBEDDER: "lmstudio" });
    expect(embedder?.id).toBe("openai-embedder:text-embedding-nomic-embed-text-v1.5@768");
  });

  it("sends OPENAI_API_KEY to OPENAI_BASE_URL when OpenAI is picked from the order", async () => {
    const gateway = await embeddingsServer(1536);
    const { embedder } = select({ OPENAI_API_KEY: "sk-test", OPENAI_BASE_URL: `${gateway.url}/v1` });
    await embedder?.embed("hello");
    expect(gateway.received).toHaveLength(1);
    expect(gateway.received[0]!.headers.authorization).toBe("Bearer sk-test");
  });

  it("uses OMEGA_EMBEDDING_BASE_URL only for the provider OMEGA_EMBEDDER names, where it wins over OPENAI_BASE_URL", async () => {
    const gateway = await embeddingsServer(1536);
    const other = await embeddingsServer(1536);
    const named = select({ OMEGA_EMBEDDER: "openai", OPENAI_API_KEY: "sk-test", OPENAI_BASE_URL: `${gateway.url}/v1`, OMEGA_EMBEDDING_BASE_URL: `${other.url}/v1` });
    await named.embedder?.embed("hello");
    expect(gateway.received).toHaveLength(0);
    expect(other.received).toHaveLength(1);
  });

  it("never sends a hosted key to OMEGA_EMBEDDING_BASE_URL when no provider is named: recall stays lexical and says why", async () => {
    const lanBox = await embeddingsServer(768);
    const notice =
      "omega: OMEGA_EMBEDDING_BASE_URL is used only with OMEGA_EMBEDDER naming the provider that serves it, such as OMEGA_EMBEDDER=ollama; " +
      "memory recall stays lexical.\n";
    for (const keys of [
      { OPENAI_API_KEY: "sk-test" },
      { COHERE_API_KEY: "co-test" },
      { AWS_BEARER_TOKEN_BEDROCK: "bedrock-key", AWS_REGION: "us-east-1" },
      {}
    ]) {
      const { embedder, notices, vertexCalls } = select({ ...keys, OMEGA_EMBEDDING_BASE_URL: `${lanBox.url}/v1` });
      expect(embedder).toBeUndefined();
      expect(notices).toEqual([notice]);
      expect(vertexCalls).toHaveLength(0);
    }
    expect(lanBox.received).toHaveLength(0);
  });

  it("discloses OpenAI once, naming the model, the server and the key variable", async () => {
    const local = await embeddingsServer(1536);
    const { embedder, notices } = select({ OMEGA_EMBEDDER: "openai", OPENAI_API_KEY: "sk-test", OMEGA_EMBEDDING_BASE_URL: `${local.url}/v1` });
    await embedder?.embed("a");
    await embedder?.embed("b");
    expect(notices).toEqual([
      `omega: memory recall is embedding text with OpenAI text-embedding-3-small at ${local.url}/v1 using OPENAI_API_KEY; ` +
        "this bills the account that key belongs to. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("embeds on an Azure deployment named by AZURE_OPENAI_EMBEDDING_DEPLOYMENT, and says so once", async () => {
    const local = await embeddingsServer(3072);
    const { embedder, notices } = select({
      AZURE_OPENAI_ENDPOINT: local.url,
      AZURE_OPENAI_API_KEY: "azure-key",
      AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "big-embeddings",
      OMEGA_EMBEDDING_MODEL: "text-embedding-3-large"
    });
    expect(embedder?.id).toBe("azure-openai-embedder:big-embeddings/text-embedding-3-large@3072");
    await embedder?.embed("hello");
    expect(local.received[0]!.path).toBe("/openai/deployments/big-embeddings/embeddings?api-version=2024-10-21");
    expect(local.received[0]!.headers["api-key"]).toBe("azure-key");
    expect(local.received[0]!.body).toEqual({ input: ["hello"], dimensions: 3072 });
    expect(notices).toEqual([
      `omega: memory recall is embedding text with Azure OpenAI deployment big-embeddings at ${local.url} using AZURE_OPENAI_API_KEY; ` +
        "this bills that Azure subscription. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("embeds with Cohere, records as search_document, and says so once", async () => {
    const local = await embeddingsServer(1024);
    const { embedder, notices } = select({
      OMEGA_EMBEDDER: "cohere",
      CO_API_KEY: "co-test",
      OMEGA_EMBEDDING_MODEL: "embed-multilingual-v3.0",
      OMEGA_EMBEDDING_BASE_URL: local.url
    });
    expect(embedder?.id).toBe("cohere-embedder:embed-multilingual-v3.0@1024");
    await embedder?.embed("hello", "document");
    expect(local.received[0]!.path).toBe("/v2/embed");
    expect(local.received[0]!.headers.authorization).toBe("Bearer co-test");
    expect(local.received[0]!.body).toMatchObject({ model: "embed-multilingual-v3.0", texts: ["hello"], input_type: "search_document" });
    expect(notices).toEqual([
      `omega: memory recall is embedding text with Cohere embed-multilingual-v3.0 at ${local.url} using CO_API_KEY; ` +
        "this bills the account that key belongs to. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("embeds with Gemini at OMEGA_EMBEDDING_BASE_URL, sends OMEGA_EMBEDDING_DIMENSIONS, and says so once", async () => {
    const local = await embeddingsServer(768);
    const { embedder, notices } = select({
      OMEGA_EMBEDDER: "Gemini",
      GOOGLE_API_KEY: "google-test",
      OMEGA_EMBEDDING_DIMENSIONS: "768",
      OMEGA_EMBEDDING_BASE_URL: `${local.url}/v1beta/openai/`
    });
    expect(embedder?.id).toBe("gemini-embedder:gemini-embedding-001@768");
    await embedder?.embed("hello", "document");
    expect(local.received[0]!.path).toBe("/v1beta/openai/embeddings");
    expect(local.received[0]!.headers.authorization).toBe("Bearer google-test");
    expect(local.received[0]!.body).toEqual({ model: "gemini-embedding-001", input: ["hello"], dimensions: 768 });
    expect(notices).toEqual([
      `omega: memory recall is embedding text with Gemini gemini-embedding-001 at ${local.url}/v1beta/openai using GOOGLE_API_KEY; ` +
        "this bills the account that key belongs to. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("names GEMINI_API_KEY and Google's endpoint when Gemini is picked from the order", async () => {
    const urls: string[] = [];
    const recording: typeof fetch = async (input) => {
      urls.push(String(input));
      return Response.json({ error: { message: "stand-in" } }, { status: 503 });
    };
    const { embedder, notices } = select({ GEMINI_API_KEY: "gm", GOOGLE_API_KEY: "gk" }, { fetch: recording });
    expect(embedder?.id).toBe("gemini-embedder:gemini-embedding-001@3072");
    await embedder?.embed("hello");
    expect(urls).toEqual(["https://generativelanguage.googleapis.com/v1beta/openai/embeddings"]);
    expect(notices[0]).toBe(
      "omega: memory recall is embedding text with Gemini gemini-embedding-001 at https://generativelanguage.googleapis.com/v1beta/openai using GEMINI_API_KEY; " +
        "this bills the account that key belongs to. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    );
    expect(notices[1]).toMatch(/^omega: memory recall could not embed with Gemini gemini-embedding-001 \(gemini embed failed: 503 /);
  });

  it("embeds with Titan on Amazon Bedrock, signed with the AWS keys, and says so once", async () => {
    const local = await embeddingsServer(512);
    const { embedder, notices } = select({
      OMEGA_EMBEDDER: "bedrock",
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_REGION: "us-east-1",
      OMEGA_EMBEDDING_DIMENSIONS: "512",
      OMEGA_EMBEDDING_BASE_URL: local.url
    });
    expect(embedder?.id).toBe("bedrock-embedder:amazon.titan-embed-text-v2:0@512");
    await embedder?.embed("hello");
    expect(local.received[0]!.path).toBe("/model/amazon.titan-embed-text-v2%3A0/invoke");
    expect(String(local.received[0]!.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\//);
    expect(local.received[0]!.body).toEqual({ inputText: "hello", dimensions: 512 });
    expect(notices).toEqual([
      "omega: memory recall is embedding text with Amazon Bedrock amazon.titan-embed-text-v2:0 in us-east-1 using AWS_ACCESS_KEY_ID; " +
        "this bills that AWS account. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("OMEGA_EMBEDDER=bedrock reads the AWS profile when no key variable is set, and says what is missing at the first request", async () => {
    const { embedder, notices } = select({ OMEGA_EMBEDDER: "bedrock", HOME: "/nonexistent-home-for-test" });
    expect(embedder?.id).toBe("bedrock-embedder:amazon.titan-embed-text-v2:0@1024");
    const [result] = (await embedder?.embedMany?.(["hello"])) ?? [];
    expect(result?.degraded).toBe(true);
    // Nothing was sent, so nothing is disclosed: the one line says why the text could not be embedded.
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^omega: memory recall could not embed with Amazon Bedrock amazon\.titan-embed-text-v2:0 \(bedrock embed: no AWS region: set AWS_REGION/);
  });

  it("says once when requests fail and recall falls back to lexical vectors", async () => {
    const local = await embeddingsServer(768, 404);
    const { embedder, notices } = select({ OMEGA_EMBEDDER: "ollama", OMEGA_EMBEDDING_BASE_URL: `${local.url}/v1` });
    const [first] = (await embedder?.embedMany?.(["one"])) ?? [];
    await embedder?.embedMany?.(["two"]);
    expect(first?.degraded).toBe(true);
    expect(local.received).toHaveLength(2);
    expect(notices).toHaveLength(2); // the disclosure, then one fallback line
    expect(notices[1]).toMatch(/^omega: memory recall could not embed with Ollama nomic-embed-text \(openai embed failed: 404 .*model not found.*\); it ranks with lexical vectors until a request succeeds\.\n$/);
  });
});
