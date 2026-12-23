import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { describe, expect, it, onTestFinished } from "vitest";
import { resolveAzureOpenAIEndpoint } from "./azure-openai-endpoint.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { BedrockConverseProvider } from "./bedrock-provider.js";
import { createCloudflareEmbedder } from "./cloudflare-embedder.js";
import {
  ConnectorValidationError,
  getEnterpriseConnectorCatalog,
} from "./connector-catalog/index.js";
import { createWikipediaTools } from "./connectors/wikipedia-arxiv.js";
import { llamaParseParser } from "./document-parsers.js";
import { createGatewayClient } from "./gateway-client.js";
import {
  createGitHubAppProvider,
  createGitHubPullRequestPort,
} from "./harness-os/forge/github-app.js";
import { routedFetch } from "./harness-os/tenant-lease/routed-fetch.js";
import { StructuredResponsesProvider } from "./models.js";
import { createVertexMultimodalEmbedder } from "./multimodal-retrieval.js";
import {
  azureBlobObjectStorageClient,
  gcsObjectStorageClient,
  s3ObjectStorageClient,
} from "./object-storage-loaders.js";
import { vertexPath } from "./path-segment.js";
import { createRequestsToolkit } from "./requests-toolkit.js";
import { pollOmegaRuntimeAdapterInvocationStatus } from "./runtime-adapters.js";
import { createSapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { createOmegaSdkCodegenPlan, renderOmegaSdkCodegenFiles } from "./sdk-codegen.js";
import { OpenAiFineTuneTrainer } from "./trainer.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import { createVertexEmbedder } from "./vertex-embedder.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createVertexImagenProvider } from "./vertex-imagen.js";
import { createVertexTtsProvider } from "./vertex-tts.js";
import { createVertexVeoProvider } from "./vertex-veo.js";

// A URL parser drops a "." or ".." path segment, so an id with that value would send the request to a parent route.
// Each row makes one real call with a recording fetch: a usable id keeps its URL, and "", "." and ".." send nothing.

interface Wire {
  /** `METHOD /pathname` of every request, as the server would receive it. */
  readonly sent: string[];
  readonly fetch: typeof fetch;
}

function wire(answer: (method: string, url: URL) => unknown): Wire {
  const sent: string[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? "GET";
    sent.push(`${method} ${url.pathname}`);
    return Response.json(answer(method, url));
  };
  return { sent, fetch: fake as typeof fetch };
}

const agent = { id: "a", name: "a", instructions: "x", model: "m", sandbox: { mode: "none" } };
const modelRequest = {
  agent,
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
} as never;
const signal = new AbortController().signal;
const asked = { maxBytes: 1000, signal };
const awsKeys = { accessKeyId: "test-id", secretAccessKey: "test-value" };
const privateKeyPem = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).privateKey;

interface Row {
  readonly name: string;
  /** The last request a call with the id `id-1` sends. */
  readonly request: string;
  /** Requests that carry no id and are sent before it is known (an upload that answers with the id). */
  readonly before?: readonly string[];
  readonly answer?: (id: string, method: string, url: URL) => unknown;
  call(id: string, fetch: typeof globalThis.fetch): unknown;
}

const requestsTool = (fetch: typeof globalThis.fetch) =>
  createRequestsToolkit({
    allowedDomains: ["https://api.example.test"],
    fetch,
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
  }).find((tool) => tool.name === "http_delete")!;
const githubApp = (fetch: typeof globalThis.fetch, installationId = "555") =>
  createGitHubAppProvider({
    credentials: { appId: "1", privateKeyPem },
    connectedRepos: [
      { installationId, owner: "acme", repo: "id-1" },
      { installationId, owner: "id-1", repo: "widgets" },
      ...["", ".", ".."].flatMap((bad) => [
        { installationId, owner: "acme", repo: bad },
        { installationId, owner: bad, repo: "widgets" },
      ]),
    ],
    fetch,
  });
const refused = async (result: Promise<{ readonly ok: boolean }>): Promise<unknown> => {
  const answer = await result;
  if (!answer.ok) throw new Error("refused");
  return answer;
};
const openPullRequest = (fetch: typeof globalThis.fetch, target: object) =>
  refused(
    createGitHubPullRequestPort(githubApp(fetch), { fetch }).openDraftPullRequest({
      title: "t",
      head: "h",
      base: "b",
      ...target,
    }),
  );
const pullRequestAnswer = (_id: string, _method: string, url: URL): unknown =>
  url.pathname.endsWith("/access_tokens")
    ? { token: "installation-token", expires_at: "2030-01-01T00:00:00Z" }
    : { number: 1, html_url: "https://github.com/acme/widgets/pull/1" };
const pollAdapter = (
  fetch: typeof globalThis.fetch,
  manifestId: string,
  invocationId: string,
  statusEndpoint: string,
) =>
  pollOmegaRuntimeAdapterInvocationStatus(
    {
      id: manifestId,
      name: "n",
      statusEndpoint,
      credentialBindings: [],
      capabilities: [],
      runtimeProtocols: [],
      evidenceRefs: [],
    } as never,
    { id: invocationId, adapterId: manifestId, status: "running" } as never,
    { fetch: fetch as never },
  );
const gateway = (fetch: typeof globalThis.fetch) =>
  createGatewayClient({ apiKey: "test-key", baseUrl: "https://gateway.example.test/v1", fetch });

const rows: readonly Row[] = [
  {
    name: "requests toolkit pathParams",
    request: "DELETE /v1/teams/id-1/members",
    call: (id, fetch) =>
      requestsTool(fetch).execute(
        { url: "https://api.example.test/v1/teams/{team}/members", pathParams: { team: id } },
        {} as never,
      ),
  },
  {
    name: "routedFetch tenant id",
    request: "POST /tenants/id-1/work",
    call: (id, fetch) =>
      routedFetch({ a: "http://node-a.example.test" } as never, id, { fetchImpl: fetch }),
  },
  {
    name: "GitHub App installation id",
    request: "POST /app/installations/id-1/access_tokens",
    answer: pullRequestAnswer,
    call: (id, fetch) =>
      refused(githubApp(fetch, id).mintScopedToken({ owner: "acme", repo: "id-1" })),
  },
  {
    name: "GitHub pull request owner",
    request: "POST /repos/id-1/widgets/pulls",
    answer: pullRequestAnswer,
    call: (id, fetch) => openPullRequest(fetch, { owner: id, repo: "widgets" }),
  },
  {
    name: "GitHub pull request repo",
    request: "POST /repos/acme/id-1/pulls",
    answer: pullRequestAnswer,
    call: (id, fetch) => openPullRequest(fetch, { owner: "acme", repo: id }),
  },
  {
    name: "GitHub pull request remote URL",
    request: "POST /repos/acme/id-1/pulls",
    answer: pullRequestAnswer,
    call: (id, fetch) => openPullRequest(fetch, { remoteUrl: `https://github.com/acme/${id}` }),
  },
  {
    name: "LlamaParse job id",
    request: "GET /api/v2/parse/id-1",
    before: ["POST /api/v2/parse/upload"],
    answer: (id, method) =>
      method === "POST"
        ? { id }
        : {
            job: { status: "COMPLETED" },
            markdown: { pages: [{ page_number: 1, markdown: "One", success: true }] },
          },
    call: (_id, fetch) =>
      llamaParseParser({ apiKey: "test-key", fetch, sleep: async () => undefined } as never).parse({
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mimeType: "image/png",
      }),
  },
  {
    name: "Responses background id",
    request: "GET /v1/responses/id-1",
    before: ["POST /v1/responses"],
    answer: (id, method) => ({
      id,
      object: "response",
      status: method === "POST" ? "queued" : "completed",
      model: "m",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      ],
    }),
    call: (_id, fetch) =>
      new StructuredResponsesProvider({
        id: "p",
        model: "gpt-5-mini",
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "k",
        background: true,
        backgroundPoll: { intervalMs: 1 },
        fetch,
      } as never).generate(modelRequest),
  },
  {
    name: "fine-tune job id",
    request: "GET /v1/fine_tuning/jobs/id-1",
    before: ["POST /v1/files", "POST /v1/fine_tuning/jobs"],
    answer: (id, method, url) =>
      url.pathname.endsWith("/files")
        ? { id: "file-abc" }
        : { id, status: method === "GET" ? "succeeded" : "queued", fine_tuned_model: "ft:m:1" },
    call: (_id, fetch) =>
      new OpenAiFineTuneTrainer({
        fetch: fetch as never,
        apiKey: "test-key",
        waitForCompletion: { intervalMs: 1 },
        sleep: async () => undefined,
      } as never).train({ jsonl: '{"messages":[]}\n', baseModel: "m" }),
  },
  {
    name: "runtime adapter {invocationId}",
    request: "GET /adapters/a-1/invocations/id-1",
    answer: () => ({ status: "succeeded" }),
    call: (id, fetch) =>
      pollAdapter(
        fetch,
        "a-1",
        id,
        "https://runtime.example.test/adapters/{adapterId}/invocations/{invocationId}",
      ),
  },
  {
    name: "runtime adapter :adapterId",
    request: "GET /adapters/id-1/invocations/i-1",
    answer: () => ({ status: "succeeded" }),
    call: (id, fetch) =>
      pollAdapter(
        fetch,
        id,
        "i-1",
        "https://runtime.example.test/adapters/:adapterId/invocations/:invocationId",
      ),
  },
  {
    name: "Bedrock model id",
    request: "POST /model/id-1/converse",
    answer: () => ({
      output: { message: { role: "assistant", content: [{ text: "ok" }] } },
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }),
    call: (id, fetch) =>
      new BedrockConverseProvider({
        model: id,
        region: "us-east-1",
        apiKey: "k",
        fetch,
      } as never).generate(modelRequest),
  },
  {
    name: "Bedrock embedding model",
    request: "POST /model/id-1/invoke",
    answer: () => ({ embedding: [1, 0], inputTextTokenCount: 1 }),
    call: (id, fetch) =>
      createBedrockEmbedder({
        model: id,
        dimensions: 2,
        region: "us-east-1",
        apiKey: "k",
        env: {},
        fetch,
      }).embed("hi"),
  },
  {
    name: "Cloudflare account id",
    request: "POST /client/v4/accounts/id-1/ai/run/@cf/baai/bge-m3",
    answer: () => ({ success: true, result: { data: [[1, 0]] } }),
    call: (id, fetch) =>
      createCloudflareEmbedder({
        apiToken: "t",
        accountId: id,
        model: "@cf/baai/bge-m3",
        dimensions: 2,
        fetch,
      }).embed("hi"),
  },
  {
    name: "Cloudflare model part",
    request: "POST /client/v4/accounts/acc/ai/run/@cf/id-1/bge-m3",
    answer: () => ({ success: true, result: { data: [[1, 0]] } }),
    call: (id, fetch) =>
      createCloudflareEmbedder({
        apiToken: "t",
        accountId: "acc",
        model: `@cf/${id}/bge-m3`,
        dimensions: 2,
        fetch,
      }).embed("hi"),
  },
  {
    name: "SAP AI Core deployment id",
    request: "POST /v2/inference/deployments/id-1/v2/completion",
    before: ["POST /oauth/token", "GET /v2/lm/deployments"],
    answer: (id, _method, url) =>
      url.pathname === "/oauth/token"
        ? { access_token: "t", token_type: "bearer", expires_in: 4000 }
        : url.pathname === "/v2/lm/deployments"
          ? { count: 1, resources: [{ id, scenarioId: "orchestration", status: "RUNNING" }] }
          : {
              final_result: {
                id: "c",
                object: "chat.completion",
                created: 1,
                model: "m",
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "ok" },
                    finish_reason: "stop",
                  },
                ],
              },
            },
    call: (_id, fetch) =>
      createSapAiCoreChatProvider({
        model: "gpt-5-mini",
        fetch,
        serviceKey: JSON.stringify({
          clientid: "c",
          clientsecret: "s",
          url: "https://auth.example.test",
          serviceurls: { AI_API_URL: "https://api.example.test" },
        }),
      }).generate(modelRequest),
  },
  {
    name: "S3 object key",
    request: "GET /b/docs/id-1",
    call: (id, fetch) =>
      s3ObjectStorageClient({
        bucket: "b",
        region: "us-east-1",
        credentials: awsKeys,
        endpoint: "https://s3.example.test",
        fetch,
      } as never).get(id === "" ? "" : `docs/${id}`, asked),
  },
  {
    name: "GCS object key",
    request: "GET /storage/v1/b/b/o/id-1",
    call: (id, fetch) =>
      gcsObjectStorageClient({ bucket: "b", accessToken: "t", fetch } as never).get(id, asked),
  },
  {
    name: "Azure Blob object key",
    request: "GET /c/docs/id-1",
    call: (id, fetch) =>
      azureBlobObjectStorageClient({
        account: "acct",
        container: "c",
        accessToken: "t",
        fetch,
      } as never).get(id === "" ? "" : `docs/${id}`, asked),
  },
  {
    name: "gateway batches.get",
    request: "GET /v1/batches/id-1",
    answer: (id) => ({ id, status: "completed" }),
    call: (id, fetch) => gateway(fetch).batches.get(id),
  },
  {
    name: "gateway batches.cancel",
    request: "POST /v1/batches/id-1/cancel",
    answer: (id) => ({ id, status: "cancelled" }),
    call: (id, fetch) => gateway(fetch).batches.cancel(id),
  },
  {
    name: "wikipedia_summary title",
    request: "GET /api/rest_v1/page/summary/id-1",
    answer: () => ({ title: "t", extract: "e" }),
    call: (id, fetch) =>
      createWikipediaTools({ fetch: fetch as never })
        .find((tool) => tool.name === "wikipedia_summary")!
        .execute({ title: id }, {} as never),
  },
];

describe("ids in request paths", () => {
  it.each(rows)(
    "$name: a usable id keeps its URL",
    async ({ request, before = [], answer, call }) => {
      const { sent, fetch } = wire((method, url) => answer?.("id-1", method, url) ?? {});
      await Promise.resolve(call("id-1", fetch)).catch(() => undefined);
      expect(sent.slice(0, before.length)).toEqual(before);
      expect(sent.at(-1)).toBe(request);
    },
  );

  it.each(rows.flatMap((row) => ["", ".", ".."].map((id) => ({ ...row, id }))))(
    '$name: "$id" is refused before the request is sent',
    async ({ before = [], answer, call, id }) => {
      const { sent, fetch } = wire((method, url) => answer?.(id, method, url) ?? {});
      await expect((async () => call(id, fetch))()).rejects.toThrow();
      expect(sent).toEqual(before);
    },
  );

  it.each(
    rows.filter(
      (row) =>
        row.name !== "gateway batches.get" &&
        row.name !== "gateway batches.cancel" &&
        row.name !== "Cloudflare model part",
    ),
  )(
    "$name: an id that is already percent-encoded is encoded again",
    async ({ request, answer, call }) => {
      const { sent, fetch } = wire((method, url) => answer?.("%2e%2e", method, url) ?? {});
      await Promise.resolve(call("%2e%2e", fetch)).catch(() => undefined);
      if (request.includes("/repos/") && sent.length === 0) return; // the fixture connects no repository of that name
      expect(sent.at(-1)).toBe(request.replace("id-1", "%252e%252e"));
    },
  );

  it('refuses an Azure OpenAI deployment name of "." or ".."', () => {
    const at = (deployment: string) =>
      resolveAzureOpenAIEndpoint({ endpoint: "https://r.openai.azure.com", deployment }, "test")
        .baseUrl;
    expect(at("id-1")).toBe("https://r.openai.azure.com/openai/deployments/id-1");
    for (const id of ["", ".", "..", " .. "]) expect(() => at(id)).toThrow();
  });
});

describe("Vertex AI project and location", () => {
  type Place = { project: string; location: string; model: string; fetch: typeof fetch };
  const token = { tokenSource: async () => "t", getToken: async () => "t" };
  const at = "https://us-east1-aiplatform.googleapis.com/v1/projects/P/locations/us-east1";
  const calls: readonly (readonly [string, string, (place: Place) => unknown])[] = [
    [
      "embedder",
      `${at}/publishers/google/models/m:predict`,
      (p) => createVertexEmbedder({ ...p, ...token }).embed("x"),
    ],
    [
      "multimodal embedder",
      `${at}/publishers/google/models/m:predict`,
      (p) => createVertexMultimodalEmbedder({ ...p, ...token } as never).embedTexts(["x"]),
    ],
    [
      "Imagen",
      `${at}/publishers/google/models/m:predict`,
      (p) => createVertexImagenProvider({ ...p, ...token } as never).generateImages("x"),
    ],
    [
      "Veo",
      `${at}/publishers/google/models/m:predictLongRunning`,
      (p) => createVertexVeoProvider({ ...p, ...token } as never).generateVideo("x"),
    ],
    [
      "music",
      `${at}/publishers/google/models/m:predict`,
      (p) =>
        createVertexTtsProvider({ ...p, ...token, musicModel: p.model } as never).generateAudio(
          "x",
          { kind: "music" },
        ),
    ],
    [
      "Gemini",
      `${at}/endpoints/openapi/chat/completions`,
      (p) => createVertexGeminiProvider({ ...p, ...token } as never).generate(modelRequest),
    ],
    [
      "Gemini streaming",
      `${at}/publishers/google/models/m:generateContent`,
      (p) =>
        createVertexGeminiStreamingProvider({ ...p, ...token } as never).generate(modelRequest),
    ],
    [
      "Anthropic",
      `${at}/publishers/anthropic/models/m:rawPredict`,
      (p) => createVertexAnthropicProvider({ ...p, ...token } as never).generate(modelRequest),
    ],
    [
      "Anthropic token count",
      `${at}/publishers/anthropic/models/count-tokens:rawPredict`,
      (p) => createVertexAnthropicProvider({ ...p, ...token } as never).countTokens(modelRequest),
    ],
  ];
  const sentBy = async (call: (place: Place) => unknown, project: string, location: string) => {
    const sent: string[] = [];
    const fake = async (input: string | URL | Request): Promise<Response> => {
      sent.push(input instanceof Request ? input.url : String(input));
      return Response.json({}, { status: 400 });
    };
    let error: unknown;
    try {
      await call({ project, location, model: "m", fetch: fake as typeof fetch });
    } catch (caught) {
      error = caught;
    }
    return { sent, error };
  };
  it.each(calls)("%s: a usual project keeps its URL", async (_name, url, call) => {
    for (const project of ["my-project-1", "example.com:my-project"])
      expect((await sentBy(call, project, "us-east1")).sent[0]).toBe(url.replace("P", project));
  });
  it.each(calls.filter(([name]) => !name.startsWith("Anthropic")))(
    "%s: a tab or line break is dropped, as a URL parser drops it",
    async (name, url, call) => {
      const places = name === "multimodal embedder" ? ["us-east1"] : ["us-east1", "us-east1\r\n"]; // it has its own pattern
      for (const project of ["my-project-1\n", "my-project-1\r", "\tmy-project-1\r\n"])
        for (const location of places) {
          const { sent } = await sentBy(call, project, location);
          expect(new URL(sent[0]!).href).toBe(url.replace("P", "my-project-1"));
        }
    },
  );
  // The other two check the project themselves when they are created.
  it.each(calls.filter(([name]) => !/^Anthropic|^multimodal/.test(name)))(
    "%s: a project read from an unset variable does not stop its creation",
    async (_name, url, call) => {
      const unset = undefined as unknown as string;
      expect((await sentBy(call, unset, "us-east1")).sent[0]).toBe(url.replace("P", "undefined"));
    },
  );
  it("an embedder that is only created, never called, accepts an unset project", () => {
    const project = undefined as unknown as string;
    expect(vertexPath(project, "us-east1")).toBe("projects/undefined/locations/us-east1");
    expect(() => createVertexEmbedder({ project, getToken: async () => "token" })).not.toThrow();
    expect(() => createVertexEmbedder({ project: "", getToken: async () => "token" })).toThrow(
      "project must not be empty",
    );
  });
  it.each(calls)(
    "%s: refuses a project or location that is no segment",
    async (_name, _url, call) => {
      for (const bad of ["", ".", "..", "\n", "..\r\n"])
        for (const [project, location] of [
          [bad, "us-east1"],
          ["my-project-1", bad],
        ] as const) {
          const { sent, error } = await sentBy(call, project, location);
          expect(sent).toEqual([]);
          expect(error).toBeInstanceOf(Error);
        }
    },
  );
});
describe("object storage bucket", () => {
  it('refuses "", "." and ".." when the client is made', () => {
    const options = {
      region: "us-east-1",
      credentials: awsKeys,
      account: "acct",
      accessToken: "t",
    };
    const make = (name: string) => [
      () => s3ObjectStorageClient({ ...options, bucket: name } as never),
      () => gcsObjectStorageClient({ ...options, bucket: name } as never),
      () => azureBlobObjectStorageClient({ ...options, container: name } as never),
    ];
    for (const build of make("a.b")) expect(build).not.toThrow();
    for (const bad of ["", ".", ".."]) for (const build of make(bad)) expect(build).toThrow();
  });
});
describe("requests toolkit pathParams", () => {
  const send = async (url: string, x: string) => {
    const { sent, fetch } = wire(() => ({}));
    const done = await Promise.resolve(
      requestsTool(fetch).execute(
        { url: `https://api.example.test${url}`, pathParams: { x } },
        {} as never,
      ),
    ).then(
      () => "sent",
      (error: { code?: string }) => error.code,
    );
    return done === "sent" ? sent[0] : done;
  };

  it("refuses a value that completes a dot segment", async () => {
    for (const url of [
      "/v1/a/{x}",
      "/v1/a/{x}/b",
      "/v1/a/.{x}",
      "/v1/a/%2e{x}",
      "/v1/a\\{x}\\b",
      "/v1/a/{x}?q=1",
    ])
      expect(await send(url, ".")).toBe("invalid_input");
  });

  it("keeps a dot inside a longer segment or in the query", async () => {
    expect(await send("/v1/a/{x}.json", "..")).toBe("DELETE /v1/a/...json");
    expect(await send("/v1/a?q=/{x}/b", "..")).toBe("DELETE /v1/a");
  });
});

describe("connector catalog path parameters", () => {
  const catalog = getEnterpriseConnectorCatalog();
  const inputFor = (
    tool: (typeof catalog.tools)[number],
    name: string,
    value: string,
  ): Record<string, unknown> => {
    const args: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of tool.inputSchema.required) {
      const type = (tool.inputSchema.properties[key] as { readonly type?: string } | undefined)
        ?.type;
      args[key] =
        type === "number" || type === "integer"
          ? 1
          : type === "boolean"
            ? true
            : type === "array"
              ? []
              : type === "object"
                ? {}
                : "id-1";
    }
    if (typeof args[name] === "string") args[name] = value;
    return args;
  };

  it('keeps every tool\'s path under its own route for "." and ".."', () => {
    let refusals = 0;
    for (const tool of catalog.tools) {
      for (const [, name] of tool.http.path.matchAll(/\{([a-zA-Z0-9_.-]+)\}/g)) {
        const usual = new URL(
          catalog.compileRequest(tool, inputFor(tool, name!, "id-1")).url,
        ).pathname.split("/").length;
        for (const value of [".", ".."]) {
          const args = inputFor(tool, name!, value);
          if (args[name!] !== value) continue;
          let url: string;
          try {
            url = catalog.compileRequest(tool, args).url;
          } catch (error) {
            expect(error).toBeInstanceOf(ConnectorValidationError);
            refusals += 1;
            continue;
          }
          expect(new URL(url).pathname.split("/").length, `${tool.fullName} ${name}`).toBe(usual);
        }
      }
    }
    expect(refusals).toBeGreaterThan(2000);
  });

  it("names the parameter, and double-encodes an encoded one", () => {
    const tool = catalog.tools.find(
      (item) => item.http.method === "DELETE" && /\/\{[a-z_]+\}$/.test(item.http.path),
    )!;
    const name = /\{([a-z_]+)\}$/.exec(tool.http.path)![1]!;
    expect(() => catalog.compileRequest(tool, inputFor(tool, name, ".."))).toThrow(
      `parameter "${name}" must not be empty, "." or ".."`,
    );
    expect(catalog.compileRequest(tool, inputFor(tool, name, "%2e%2e")).url).toContain(
      "/%252e%252e",
    );
  });
});

describe("generated SDK clients", () => {
  const generate = (languages: ("typescript" | "python" | "go")[]): string => {
    const root = mkdtempSync(join(tmpdir(), "omega-path-segments-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const plan = createOmegaSdkCodegenPlan({
      languages,
      openApiDocument: {
        openapi: "3.1.0",
        info: { title: "Tickets", version: "1.0.0" },
        paths: {
          "/tickets/{id}": {
            delete: {
              operationId: "deleteTicket",
              parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "204": { description: "deleted" } },
            },
          },
        },
      },
    });
    for (const file of renderOmegaSdkCodegenFiles(plan)) {
      mkdirSync(dirname(join(root, file.path)), { recursive: true });
      writeFileSync(join(root, file.path), file.content);
    }
    return root;
  };
  /** The generated file under `root` whose source has `text`. */
  const find = (root: string, text: string): string =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((file) => join(root, file))
      .find((file) => statSync(file).isFile() && readFileSync(file, "utf8").includes(text))!;

  it("TypeScript", async () => {
    const file = find(generate(["typescript"]), "export function buildOmegaClientRequest(");
    const script = transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
    }).outputText;
    const { buildOmegaClientRequest: build } = (await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(script).toString("base64")}`
    )) as { buildOmegaClientRequest: (id: string, input: unknown) => { path: string } };
    expect(build("deleteTicket", { path: { id: "a b" } }).path).toBe("/tickets/a%20b");
    for (const id of ["", ".", ".."])
      expect(() => build("deleteTicket", { path: { id } }), JSON.stringify(id)).toThrow(
        'Path parameter id must not be empty, "." or ".."',
      );
  });

  it.skipIf(spawnSync("python3", ["--version"]).status !== 0)("Python", () => {
    const file = find(generate(["python"]), "def build_omega_client_request(");
    const script =
      "import sys, importlib\nsys.path.insert(0, sys.argv[1])\nbuild = importlib.import_module('omega_generated_sdk.generated_client').build_omega_client_request\n" +
      "print(build('deleteTicket', path={'id': 'a b'}))\nfor bad in ('', '.', '..'):\n    try:\n        print('SENT', build('deleteTicket', path={'id': bad}))\n    except ValueError as error:\n        print(error)\n";
    const run = spawnSync("python3", ["-B", "-c", script, dirname(dirname(file))], {
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("/tickets/a%20b");
    expect(run.stdout.match(/Path parameter id must not be empty, '\.' or '\.\.'\./g)).toHaveLength(
      3,
    );
    expect(run.stdout).not.toContain("SENT");
  });

  it("Go", () => {
    const source = readFileSync(find(generate(["go"]), "func BuildOmegaClientRequest("), "utf8");
    expect(source).toContain('if segment == "" || segment == "." || segment == ".." {');
    expect(source).toContain("url.PathEscape(segment)");
  });
});

describe("request paths in the source", () => {
  type Listed = Readonly<Record<string, readonly string[]>>;
  /** A path as written in a template: its text and `${...}` values, up to a space, quote, bracket, comma or "?". */
  const PATH = /(?:[^\s`"'${}<>()|,;?]|\$\{[^{}`]*\})+/g;
  /** It starts with an http(s) address or a base-like variable, or has a route word before a value. */
  const REQUEST =
    /^https?:|\/[\w.:-]+\/\$\{|^\$\{(?:[^}]*(?:base|url|origin|server|endpoint)[^}]*|\w*(?:collection|route|path|api))\}\//i;
  const LOCAL = /^(?!\$\{|\/|https?:)|^\/(?:proc|tmp|run|mnt)\//;
  const HELPER = /^(?:pathSegment|vertexPath)\(/;
  /**
   * What builds a path without the helper: a template path with a value after "/", a string that ends in "/" joined with
   * "+", and any other `encodeURIComponent` that is not a `name=` query value. An `omega://` style reference and a
   * "GET /path" message are not requests. A plain value after some other variable (`${prefix}/${id}`) is not seen.
   */
  function unguarded(source: string): string[] {
    const code = source
      .split("\n")
      .map((line) => line.replace(/\/\*.*?\*\//g, "").trim())
      .filter((line) => !/^(?:\/\/|\/?\*)/.test(line))
      .join("\n")
      .replace(/[\w.-]+=\$\{encodeURIComponent\(/g, "${query(")
      .replace(/\b(?:GET|POST|PUT|PATCH|DELETE) \/[^`"'\n]*/g, "");
    const found = new Set<string>();
    let rest = code;
    for (const [path] of code.matchAll(PATH)) {
      const values = [...path.matchAll(/(?<!:\/)\/\$\{([^{}]*)\}/g)].map(([, value]) =>
        value!.trim(),
      );
      if (values.every((value) => HELPER.test(value))) continue;
      const reference = /^(?!https?:)[\w+.-]+:\/\//.test(path);
      if (
        !reference &&
        !path.includes("encodeURIComponent(") &&
        (LOCAL.test(path) || !REQUEST.test(path))
      )
        continue;
      if (!reference) found.add(path);
      rest = rest.replace(path, "");
    }
    for (const [call] of rest.matchAll(/encodeURIComponent(?:\([^()]*\)?)?/g)) found.add(call);
    for (const [joined] of code.matchAll(/["'`](?:\/|https?:)[^"'`\n]*\/["'`]\s*\+\s*[\w.]+/g))
      found.add(joined);
    return [...found];
  }
  /** Test support that ships in src. */
  const TEST_SUPPORT = new Set([
    "memory-hosted-live-conformance.ts",
    "memory-vertex-vector-search-fake.ts",
    "model-list-prices.fixture.ts",
    "office-package.fixture.ts",
  ]);
  /** A path whose own check or encoder refuses "." and "..", or whose value is a fixed word or a number. */
  const CHECKED: Listed = {
    "a2a-client.ts": [
      '/tasks/${segment("id")}',
      '/tasks/${segment("id")}:cancel',
      '/tasks/${segment("id")}:subscribe',
      '/tasks/${segment("taskId")}/pushNotificationConfigs',
      '/tasks/${segment("taskId")}/pushNotificationConfigs/${segment("id")}',
      "encodeURIComponent(value)",
    ],
    "anthropic-files.ts": [
      "/v1/files/${fileIdOf(fileId)}",
      "/v1/files/${fileIdOf(meta.id)}/content",
    ],
    "anthropic-message-batches.ts": [
      "${this.route.baseUrl}/v1/messages/batches/${id}/results",
      "/v1/messages/batches/${encodeBatchId(batchId)}",
      "/v1/messages/batches/${encodeBatchId(batchId)}/cancel",
    ],
    "bedrock-embedder.ts": ["${base}/model/${modelSegment}/invoke"],
    "bedrock-provider.ts": [
      '${base}/model/${pathSegment(this.options.model, "The Bedrock model id")}/${operation}',
    ],
    "cloudflare-embedder.ts": [
      '${base}/accounts/${pathSegment(accountId, "createCloudflareEmbedder: accountId")}/ai/run/${model}',
    ],
    "connector-catalog/index.ts": ["encodeURIComponent(val)"],
    "document-parsers.ts": [
      "${base}/api/v2/parse/${encodeURIComponent(id)}",
      "${root}/documentintelligence/documentModels/${encodeURIComponent(modelId)}:analyze",
    ],
    "firestore-stores.ts": [
      '${head}/messages/${position(nonNegativeInteger(docField(row, "seq"), "clear"))}',
      "${head}/messages/${position(seen + index + 1)}",
    ],
    "gateway-client.ts": [
      "${apiV1Base}/batches/${encodeURIComponent(id)}",
      "${apiV1Base}/batches/${encodeURIComponent(id)}/cancel",
    ],
    "harness-os/forge/github-app.ts": [
      "${apiBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls",
    ],
    "huggingface-embedder.ts": [
      "${base}/${path}/pipeline/feature-extraction",
      "encodeURIComponent(segment)",
    ],
    "object-storage-loaders.ts": [
      "${base}/${encodePath(key, awsUriEncode)}",
      "${base}/${encodePath(key, encodeURIComponent)}",
      "${base}/${encodeURIComponent(key)}",
      "${endpoint}/${bucket}",
      "https://s3.${region}.amazonaws.com/${bucket}",
      "https://storage.googleapis.com/storage/v1/b/${bucket}/o",
    ],
    "openapi.ts": ["encodeURIComponent(value)"],
    "path-segment.ts": ["encodeURIComponent(value)"],
    "qdrant-vector-store.ts": [
      '${parsed.origin}${parsed.pathname.replace(/\\/+$/, "")}/collections/${encodeURIComponent(name)}',
    ],
    "requests-toolkit.ts": ["encodeURIComponent(value)"],
    "sdk-codegen.ts": [
      '${options.baseUrl.replace(/\\\\/+$/, \\"\\")}/${request.path.replace(/^\\\\/+/, \\"\\")}',
      "encodeURIComponent(segment)",
    ],
    "vertex-anthropic-chat.ts": [
      "${target.root}/projects/${project}${tail}",
      "${target.root}/projects/${project}/locations/${target.location}/publishers/anthropic/models/count-tokens:${action}",
      '/locations/${checked("location", target.location)}/publishers/anthropic/models/${checked("model", target.model)}',
    ],
    "web-site-loaders.ts": ["${root}/crawl/${encodeURIComponent(target)}"],
  };
  /** Not a request path: a query, cookie, header or masked value, a file, a store key, a JSON pointer, a link or a message. */
  const NOT_A_REQUEST_PATH: Listed = {
    "anthropic-mcp-deny.ts": ["${server}/${name}"],
    "aws-sigv4.ts": ["encodeURIComponent(value)"],
    "capability-pack-url.ts": ["${url.protocol}//${url.hostname}:"],
    "chat-completions-reasoning.ts": ["${url.protocol}//${url.host}${path}"],
    "code-interpreter-tool.ts": ["${trimTrailingSlashes(base)}/${child}"],
    "gateway-client.ts": ["encodeURIComponent(secret)"],
    "harness-os/deliverables/viz/render.ts": ["encodeURIComponent(txt)"],
    "harness-os/sandbox/session-task-script.ts": ["'/proc/'+str"],
    "harness-os/sdk/workspace-ledger.ts": ["encodeURIComponent(processId)"],
    "heavy-swarm.ts": [
      "${callerSession}/heavy-swarm/${derived}",
      "${callerSession}/heavy-swarm/${session}",
    ],
    "malt-swarm.ts": ["${callerSession}/malt-swarm/${session}"],
    "mcp.ts": ["encodeURIComponent(secret)"],
    "memory-files-tool.ts": ['${path}/${parts.slice(0, depth).join("/")}'],
    "mongodb-workflow-run-store.ts": ["encodeURIComponent(id)"],
    "openai-responses-mcp.ts": ["${request.server}/${request.tool}", "${server}/${tool}"],
    "openapi.ts": [
      "encodeURIComponent(String",
      "encodeURIComponent(credential)",
      "encodeURIComponent(key)",
      "encodeURIComponent(parameterName)",
    ],
    "protected-subgoal-sanitizer.ts": ["/app/_omega_work/${name}"],
    "provider-file-reference.ts": [
      '${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}',
      "${path}/${key}",
    ],
    "provider-secret-mask.ts": ["encodeURIComponent(value)"],
    "runs.ts": ['${ownField(journal, "epochId") ?? "runtime"}/durable/${claimed.id}/${generation}'],
    "runtime-tool-journal-checkpoint.ts": ['${journal.epochId ?? "runtime"}/run/${scope}'],
    "runtime.ts": ["${server}/${tool}"],
    "saas-document-loaders.ts": [
      "encodeURIComponent",
      'https://github.com/${encoded(owner)}/${encoded(repo)}/blob/${encoded(ref ?? "HEAD")}/${encoded(path)}',
    ],
    "sandbox-apple-tool-lookup.ts": ["/usr/bin/${name}"],
    "sdk-codegen.ts": [
      "${model.pointer}/properties/${escapeJsonPointer(fieldName)}",
      "encodeURIComponent(String",
      "encodeURIComponent(key)",
    ],
    "shell-line-paths.ts": ["${base}/${candidate}"],
    "society-durable-queue-file.ts": ["encodeURIComponent(societyId)"],
    "society-runtime.ts": [
      "encodeURIComponent(culled.entityId)",
      "encodeURIComponent(dependencyId)",
    ],
    "society-work-directory.ts": ["encodeURIComponent(subtaskId)"],
    "spec-grounded-verify.ts": ['/app/${t.replace(/^\\.?\\//, "")}'],
    "store-encryption.ts": ["encodeURIComponent(context.label)"],
    "subagents.ts": ["${baseline.profile.id}/${baseline.profile.runtime}"],
    "token-endpoint-error-body.ts": ["encodeURIComponent(value)"],
    "tool-contract.ts": ["${path}/${index}", "${path}/${i}", "${path}/${key}", "${path}/${other}"],
    "watsonx-embedder.ts": [
      "encodeURIComponent(options.apiVersion ?? WATSONX_EMBEDDING_DEFAULT_API_VERSION)",
    ],
    "workflow-nested.ts": [
      "${sessionId}#${encodeURIComponent(workflowId)}/${encodeURIComponent(scope)}",
    ],
    "workflow-node-cache.ts": ["encodeURIComponent(text)"],
    "workflow.ts": ['${stepJournal.journal.epochId ?? "runtime"}/workflow/${scope}'],
  };
  /**
   * Request paths with an unchecked value that the program itself sets: an API version, a full resource name, the rest of a
   * tenant path, an S3 bucket or prefix, an account id from the environment. Vertex model names are followed by ":method".
   */
  const FROM_CONFIGURATION: Listed = {
    "harness-os/artifact/s3-store.ts": ["${base}/${encoded}", "encodeURIComponent(value)"],
    "harness-os/tenant-lease/routed-fetch.ts": [
      '${base.href.replace(/\\/+$/u, "")}/tenants/${tenantSegment}/${init.path ?? "work"}',
    ],
    "memory-vertex-vector-search.ts": [
      "${control}/v1/${options.indexName}:${verb}",
      "${query}/v1/${options.endpointName}:${verb}",
    ],
    "model-registry/models-dev-providers.ts": [
      "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1",
      "https://api.infomaniak.com/2/ai/${INFOMANIAK_PRODUCT_ID}/openai/v1",
    ],
    "model-registry/registry-vendor-routes.ts": [
      "https://api.runpod.ai/v2/${RUNPOD_ENDPOINT_ID}/openai/v1",
    ],
    "multimodal-retrieval.ts": [
      "https://${host}/${apiVersion}/${vertexPath(project, location)}/publishers/google/models/${model}:predict",
    ],
    "vertex-auth.ts": [
      "https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/endpoints/openapi",
    ],
    "vertex-embedder.ts": [
      "https://${host}/${apiVersion}/${vertexPath(options.project, location)}/publishers/google/models/${model}:predict",
    ],
    "vertex-gemini-stream.ts": [
      "https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/publishers/google/models/${options.model}",
    ],
    "vertex-imagen.ts": [
      "https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/publishers/google/models/${options.model}:predict",
    ],
    "vertex-tts.ts": [
      "https://${musicHost}/${apiVersion}/${vertexPath(options.project, options.location)}/publishers/google/models/${musicModel}:predict",
    ],
    "vertex-veo.ts": [
      "https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/publishers/google/models/${options.model}",
    ],
  };
  it("puts every id in a path through the helper, or lists the path", () => {
    const directory = fileURLToPath(new URL(".", import.meta.url));
    const found: Record<string, string[]> = {};
    for (const name of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      const file = name.replaceAll("\\", "/");
      if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file) || TEST_SUPPORT.has(file)) continue;
      if (/^(?:connectors|testing)\//.test(file)) continue; // every connector checks its ids with its own patterns
      const paths = unguarded(readFileSync(join(directory, name), "utf8"));
      if (paths.length > 0) found[file] = paths.sort();
    }
    const listed: Record<string, string[]> = {};
    for (const [file, paths] of [CHECKED, NOT_A_REQUEST_PATH, FROM_CONFIGURATION].flatMap((list) =>
      Object.entries(list),
    ))
      listed[file] = [...(listed[file] ?? []), ...paths].sort();
    expect(found).toEqual(listed);
  });
  it.each([
    ["an encoded id", "await fetch(`${b}/things/${encodeURIComponent(id)}/members`);"],
    [
      "an encoded id in a variable",
      "const e = encodeURIComponent(id);\nawait fetch(`${b}/things/${e}`);",
    ],
    ["an encoded id joined with +", 'await fetch(b + "/things/" + encodeURIComponent(id));'],
    ["a plain id", "await fetch(`${b}/things/${id}`);"],
    ["a plain id joined with +", 'await fetch(b + "/things/" + id);'],
    ["a plain id after a base URL", "await fetch(`${baseUrl}/${id}`);"],
    [
      "a plain id next to a checked one",
      "await fetch(`${b}/things/${pathSegment(id)}/parts/${part}`);",
    ],
  ])("reports %s", (_name, source) => {
    expect(unguarded(source).length).toBeGreaterThan(0);
  });
  it("reports nothing for the helper, a query value or a message", () => {
    expect(
      unguarded(
        "await fetch(`${b}/things/${pathSegment(id)}?q=${encodeURIComponent(q)}`);\nthrow new Error(`GET /things/${id} failed`);",
      ),
    ).toEqual([]);
  });
});
