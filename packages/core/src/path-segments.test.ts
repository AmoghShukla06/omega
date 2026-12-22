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
import {
  azureBlobObjectStorageClient,
  gcsObjectStorageClient,
  s3ObjectStorageClient,
} from "./object-storage-loaders.js";
import { createRequestsToolkit } from "./requests-toolkit.js";
import { pollOmegaRuntimeAdapterInvocationStatus } from "./runtime-adapters.js";
import { createSapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { createOmegaSdkCodegenPlan, renderOmegaSdkCodegenFiles } from "./sdk-codegen.js";
import { OpenAiFineTuneTrainer } from "./trainer.js";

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
  /**
   * Whole path segments encoded without the helper, each after its own check. `connectors/` is not scanned: every connector checks
   * its ids with its own patterns. A new request path uses `pathSegment`.
   */
  const CHECKED: Readonly<Record<string, readonly string[]>> = {
    "document-parsers.ts": [
      "const url = `${base}/api/v2/parse/${encodeURIComponent(id)}?expand=markdown`;",
    ], // isPathSegment above it
    "gateway-client.ts": [
      // validateBatchId
      'const response = await requestJson("GET", `${apiV1Base}/batches/${encodeURIComponent(id)}`, undefined, callOptions);',
      'const response = await requestJson("POST", `${apiV1Base}/batches/${encodeURIComponent(id)}/cancel`, undefined, callOptions);',
    ],
    "harness-os/forge/github-app.ts": [
      "const res = await fetchImpl(`${apiBaseUrl}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls`, {",
    ], // isPathSegment above it
    "object-storage-loaders.ts": [
      'return call("get", `${base}/${encodeURIComponent(key)}?alt=media`, signal, maxBytes, "too_large");',
    ], // isPathSegment above it
    "qdrant-vector-store.ts": [
      'this.base = `${parsed.origin}${parsed.pathname.replace(/\\/+$/, "")}/collections/${encodeURIComponent(name)}`;',
    ], // not only dots
    "web-site-loaders.ts": ["return `${root}/crawl/${encodeURIComponent(target)}`;"], // isJobId
    "workflow-nested.ts": [
      "return `${sessionId}#${encodeURIComponent(workflowId)}/${encodeURIComponent(scope)}`;",
    ], // a store key, not a URL
  };

  /** Lines that put a whole `encodeURIComponent` value between slashes; an `omega://` style reference is never requested. */
  const raw = (source: string): string[] =>
    source
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          /\/\$\{encodeURIComponent\([^`]*?\)\}(?=[/?`]|$)/.test(line) &&
          !/`(?!https?:)[a-z-]+:\/\//.test(line) &&
          !line.startsWith("//") &&
          !line.startsWith("*"),
      );

  it("puts every id in a path through the helper or a check", () => {
    const directory = fileURLToPath(new URL(".", import.meta.url));
    const found: Record<string, string[]> = {};
    for (const file of readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((name) => name.replaceAll("\\", "/"))
      .sort()) {
      if (
        !file.endsWith(".ts") ||
        file.endsWith(".test.ts") ||
        file.startsWith("connectors/") ||
        file.startsWith("testing/")
      )
        continue;
      const lines = raw(readFileSync(join(directory, file), "utf8"));
      if (lines.length > 0) found[file] = lines;
    }
    expect(found).toEqual(CHECKED);
  });

  it("reports a path that skips the helper", () => {
    expect(raw("await fetch(`${base}/things/${encodeURIComponent(id)}/members`);")).toHaveLength(1);
    expect(
      raw('await fetch(`${base}/things/${pathSegment(id, "id")}?q=${encodeURIComponent(q)}`);'),
    ).toEqual([]);
  });
});
