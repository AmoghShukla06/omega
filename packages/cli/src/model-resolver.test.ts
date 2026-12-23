import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCliModelProvider } from "./cli-model-providers.js";
import { installDefaultMemoryEmbedder, resolveModelTiers, resolveDefaultEmbedder, semanticRecallEnabled } from "./model-resolver.js";
import { resolveDefaultMemoryEmbedder, setDefaultMemoryEmbedderSource, type ModelProvider } from "@omega/core";

// A syntactically-valid RSA private key so createServiceAccountTokenSource (used inside resolveDefaultEmbedder)
// can be constructed without throwing. No network call is made (we only assert the embedder is built, fail-soft).
import { generateKeyPairSync } from "node:crypto";
const { privateKey: TEST_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function writeSa(extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "emb-sa-"));
  const saPath = join(dir, "sa.json");
  writeFileSync(saPath, JSON.stringify({ client_email: "x@y.iam.gserviceaccount.com", private_key: TEST_PEM, ...extra }));
  return saPath;
}

// A stub provider — the resolver never calls its methods in these tests (factory is injected).
const factory = (spec: string): ModelProvider => ({ id: spec } as unknown as ModelProvider);

describe("resolveModelTiers — Gemini Flash → GPT-5.5 → Opus", () => {
  it("orders tiers and includes only those with a key", () => {
    const tiers = resolveModelTiers({
      env: { GOOGLE_API_KEY: "g", OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" },
      providerFactory: factory,
    });
    expect(tiers.map((t) => t.name)).toEqual(["gemini-flash", "gpt-5.5", "opus"]);
    expect(tiers[0]?.spec).toBe("gemini:gemini-3.5-flash");
    expect(tiers[1]?.spec).toBe("openai:gpt-5.5");
    expect(tiers[2]?.spec).toBe("anthropic:claude-opus-4-8");
  });

  it("omits tiers without a key but preserves priority order", () => {
    const tiers = resolveModelTiers({ env: { ANTHROPIC_API_KEY: "a", GOOGLE_API_KEY: "g" }, providerFactory: factory });
    expect(tiers.map((t) => t.name)).toEqual(["gemini-flash", "opus"]);
  });

  it("falls back to GEMINI_API_KEY for the gemini tier", () => {
    const tiers = resolveModelTiers({ env: { GEMINI_API_KEY: "g" }, providerFactory: factory });
    expect(tiers.map((t) => t.name)).toEqual(["gemini-flash"]);
  });

  it("honors a custom gemini model id", () => {
    const tiers = resolveModelTiers({
      env: { GOOGLE_API_KEY: "g" },
      providerFactory: factory,
      geminiModel: "gemini-2.5-flash",
    });
    expect(tiers[0]?.spec).toBe("gemini:gemini-2.5-flash");
  });

  it("returns an empty chain when no keys are present", () => {
    expect(resolveModelTiers({ env: {}, providerFactory: factory })).toEqual([]);
  });

  it("uses the Vertex SA tier (gemini-3.5-flash @ global) as primary when an SA + project are present", () => {
    const dir = mkdtempSync(join(tmpdir(), "sa-"));
    const saPath = join(dir, "sa.json");
    writeFileSync(saPath, JSON.stringify({ client_email: "x@y.iam.gserviceaccount.com", private_key: "PEM" }));
    let built: { project: string; location: string; model: string } | undefined;
    const tiers = resolveModelTiers({
      env: { GOOGLE_CLOUD_PROJECT: "proj", OPENAI_API_KEY: "o" },
      vertexSaPath: saPath,
      providerFactory: factory,
      vertexProviderFactory: (o) => {
        built = o;
        return { id: `vertex:${o.model}` } as unknown as ModelProvider;
      },
    });
    expect(tiers.map((t) => t.name)).toEqual(["gemini-flash", "gpt-5.5"]);
    expect(tiers[0]?.spec).toBe("vertex:gemini-3.5-flash");
    expect(built?.location).toBe("global");
    expect(built?.project).toBe("proj");
  });

  it.each(["", "\r"])("reads a blank GOOGLE_CLOUD_LOCATION (%j) as global", (blank) => {
    const saPath = writeSa();
    const env = { GOOGLE_CLOUD_PROJECT: "proj\r", GOOGLE_CLOUD_LOCATION: blank };
    let built: { project: string; location: string } | undefined;
    resolveModelTiers({
      env,
      vertexSaPath: saPath,
      providerFactory: factory,
      vertexProviderFactory: (o) => {
        built = o;
        return { id: `vertex:${o.model}` } as unknown as ModelProvider;
      },
    });
    expect(built).toMatchObject({ project: "proj", location: "global" });
    // A provider at any other location carries it in its id, as `@<location>`.
    expect(createCliModelProvider("vertex", ["--service-account", saPath], env)?.provider.id).toBe("vertex:gemini-3.5-flash");
  });
  it("a blank GOOGLE_CLOUD_PROJECT leaves the Vertex tier out and keeps the next one", () => {
    const env = { GOOGLE_CLOUD_PROJECT: "\r", OPENAI_API_KEY: "o" };
    expect(resolveModelTiers({ env, vertexSaPath: writeSa(), providerFactory: factory }).map((t) => t.name)).toEqual(["gpt-5.5"]);
  });
  it("reads OMEGA_VERTEX_CREDS for the Vertex tier, ahead of OMEGA_VERTEX_SA", () => {
    const creds = writeSa({ client_email: "creds@y.iam.gserviceaccount.com" });
    const sa = writeSa({ client_email: "sa@y.iam.gserviceaccount.com" });
    let email: string | undefined;
    const tiers = resolveModelTiers({
      env: { GOOGLE_CLOUD_PROJECT: "proj", OMEGA_VERTEX_CREDS: creds, OMEGA_VERTEX_SA: sa },
      providerFactory: factory,
      vertexProviderFactory: (o) => {
        email = o.serviceAccount.client_email;
        return { id: `vertex:${o.model}` } as unknown as ModelProvider;
      },
    });
    expect(tiers.map((t) => t.name)).toEqual(["gemini-flash"]);
    expect(email).toBe("creds@y.iam.gserviceaccount.com");
  });
});

describe("resolveDefaultEmbedder — the semantic-recall keystone at the composition root", () => {
  it("returns a real Vertex embedder when an SA + GOOGLE_CLOUD_PROJECT resolve", () => {
    const embedder = resolveDefaultEmbedder({ env: { GOOGLE_CLOUD_PROJECT: "proj" }, vertexSaPath: writeSa() });
    expect(embedder).toBeDefined();
    // The id carries `+task_type` because THE ID IS THE VECTOR SPACE. This composition root builds the
    // embedder the durable index keys its rows on (`memory-pgvector.ts` refuses rows written under a
    // different id), so the asymmetric-retrieval scheme has to be visible here or a store that changed
    // scheme would go on serving old-space vectors against new-space queries with no error and no
    // empty result — just a plausible wrong ranking. Asserting the bare model id again would be
    // asserting that a space change is invisible, which is the defect, not the contract.
    expect(embedder?.id).toBe("vertex-embedder:text-embedding-004+task_type");
    expect(embedder?.dimensions).toBe(768);
  });

  it("falls back to the SA's own project_id when GOOGLE_CLOUD_PROJECT is absent", () => {
    const embedder = resolveDefaultEmbedder({ env: {}, vertexSaPath: writeSa({ project_id: "from-sa" }) });
    expect(embedder).toBeDefined();
  });

  it("returns undefined (⇒ core's lexical default) when no SA resolves", () => {
    expect(resolveDefaultEmbedder({ env: { GOOGLE_CLOUD_PROJECT: "proj" } })).toBeUndefined();
  });

  it("returns undefined when an SA resolves but no project is determinable", () => {
    expect(resolveDefaultEmbedder({ env: {}, vertexSaPath: writeSa() })).toBeUndefined();
  });

  it("reads OMEGA_VERTEX_CREDS, core's first Vertex variable", () => {
    expect(resolveDefaultEmbedder({ env: { OMEGA_VERTEX_CREDS: writeSa({ project_id: "p" }) } })).toBeDefined();
  });

  it("returns undefined with OMEGA_OFFLINE=1 even when a service account resolves", () => {
    const sa = writeSa({ project_id: "p" });
    expect(resolveDefaultEmbedder({ env: { OMEGA_OFFLINE: "1", GOOGLE_APPLICATION_CREDENTIALS: sa } })).toBeUndefined();
    expect(resolveDefaultEmbedder({ env: { OMEGA_OFFLINE: "1", OMEGA_VERTEX_SA: sa } })).toBeUndefined();
  });
});

describe("installDefaultMemoryEmbedder — the ambient Vertex embedder is disclosed (F-006)", () => {
  // THE HAZARD: every CLI process installs this default at startup, so an ambient service account
  // (GOOGLE_APPLICATION_CREDENTIALS is often set globally) made `omega memory search` re-embed the store
  // on Vertex — and chat send user text to text-embedding-004 — billing a Google Cloud project with no
  // notice. Semantic recall is now OPT-IN (OMEGA_SEMANTIC_RECALL=1; a credential alone is not consent),
  // and still DISCLOSED, once, on stderr, the first time text is actually sent. stdout is never touched
  // (`--json` stays valid).
  let fetchCalls: string[];
  let stderrLines: string[];
  let stdoutLines: string[];

  beforeEach(() => {
    setDefaultMemoryEmbedderSource(undefined); // never inherit another test's installed source
    fetchCalls = [];
    stderrLines = [];
    stdoutLines = [];
    // Offline fake Vertex: the SA token exchange and the :predict endpoint. Stubbed globally because the
    // token source and embedder capture `fetch` when the installed source first builds them.
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      fetchCalls.push(target);
      if (target.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "fake-token", expires_in: 3600 }), { status: 200 });
      }
      if (target.includes(":predict")) {
        const body = JSON.parse(String(init?.body)) as { instances: unknown[] };
        return new Response(
          JSON.stringify({ predictions: body.instances.map(() => ({ embeddings: { values: new Array(768).fill(0.5) } })) }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const realStdoutWrite = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      stdoutLines.push(String(chunk));
      return (realStdoutWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    setDefaultMemoryEmbedderSource(undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const predictCalls = (): number => fetchCalls.filter((url) => url.includes(":predict")).length;
  const notices = (): string[] => stderrLines.filter((line) => line.includes("memory recall is embedding text with Vertex"));

  it("leaves ambient credentials unused until semantic recall is explicitly enabled", async () => {
    for (const optIn of [undefined, "", "0", "true", "yes"]) {
      setDefaultMemoryEmbedderSource(undefined);
      installDefaultMemoryEmbedder({
        env: { ...(optIn !== undefined ? { OMEGA_SEMANTIC_RECALL: optIn } : {}), GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "p" }) }
      });
      expect(resolveDefaultMemoryEmbedder(), `OMEGA_SEMANTIC_RECALL=${String(optIn)}`).toBeUndefined();
    }
    expect(fetchCalls).toHaveLength(0);
    expect(stderrLines).toHaveLength(0);
    expect(semanticRecallEnabled({ OMEGA_SEMANTIC_RECALL: " 1 " })).toBe(true);
  });

  it("prints exactly one stderr notice on the first embed that reaches Vertex, none on the second", async () => {
    installDefaultMemoryEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "billed-proj" }) } });
    const embedder = resolveDefaultMemoryEmbedder();
    expect(embedder).toBeDefined();
    expect(notices()).toHaveLength(0); // installing/building sends nothing and says nothing

    await embedder?.embed("first text about deploys");
    expect(predictCalls()).toBe(1); // behaviour unchanged: it still embeds on Vertex
    expect(notices()).toHaveLength(1);
    const notice = notices()[0] ?? "";
    expect(notice).toContain("text-embedding-004");
    expect(notice).toContain("us-central1");
    expect(notice).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(notice).toContain('"billed-proj"');
    expect(notice).toContain("keep recall lexical");
    expect(notice).toContain("OMEGA_OFFLINE=1"); // honoured by this path, so advertised as a remedy
    expect(notice).toContain("unset OMEGA_SEMANTIC_RECALL"); // the opt-in is the first remedy
    expect(notice.endsWith("\n")).toBe(true);
    expect(notice.trimEnd().split("\n")).toHaveLength(1);

    await embedder?.embed("a different second text"); // a cache miss: Vertex is called again
    expect(predictCalls()).toBe(2);
    expect(notices()).toHaveLength(1);
    // stdout is untouched, so a `--json` command's output stays machine-readable.
    expect(stdoutLines.join("")).not.toContain("Vertex");
  });

  it("names the variable that won (OMEGA_VERTEX_SA overrides GOOGLE_APPLICATION_CREDENTIALS) and tells no one to unset a key", async () => {
    const env = { OMEGA_SEMANTIC_RECALL: "1",
      OMEGA_VERTEX_SA: writeSa({ project_id: "override-proj" }),
      GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "ambient-proj" })
    };
    installDefaultMemoryEmbedder({ env });
    await resolveDefaultMemoryEmbedder()?.embed("hello");
    const notice = notices()[0] ?? "";
    expect(notice).toContain("using OMEGA_VERTEX_SA");
    expect(notice).toContain('"override-proj"');
    // Unsetting a key keeps recall lexical only when no other provider's key is set, so it is not offered.
    expect(notice).not.toMatch(/unset (OMEGA_VERTEX_SA|GOOGLE_APPLICATION_CREDENTIALS)/);
  });

  it("GOOGLE_CLOUD_PROJECT is the billed project when set", async () => {
    installDefaultMemoryEmbedder({
      env: { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "key-proj" }), GOOGLE_CLOUD_PROJECT: "env-proj" }
    });
    await resolveDefaultMemoryEmbedder()?.embed("hello");
    expect(notices()[0] ?? "").toContain('"env-proj"');
    expect(notices()[0] ?? "").not.toContain("key-proj");
  });

  it("no request, no notice: an empty text never reaches Vertex, so nothing is disclosed yet", async () => {
    installDefaultMemoryEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "p" }) } });
    await resolveDefaultMemoryEmbedder()?.embed("   ");
    expect(fetchCalls).toHaveLength(0);
    expect(notices()).toHaveLength(0);
  });

  it("OMEGA_OFFLINE=1: no embedder, no Vertex request, no notice, even with an ambient service account", async () => {
    installDefaultMemoryEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", OMEGA_OFFLINE: "1", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "p" }) } });
    expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    expect(fetchCalls).toHaveLength(0);
    expect(stderrLines).toHaveLength(0);
  });

  it("OMEGA_VERTEX_CREDS wins over OMEGA_VERTEX_SA and is named in the notice", async () => {
    installDefaultMemoryEmbedder({
      env: { OMEGA_SEMANTIC_RECALL: "1", OMEGA_VERTEX_CREDS: writeSa({ project_id: "creds-proj" }), OMEGA_VERTEX_SA: writeSa({ project_id: "sa-proj" }) }
    });
    await resolveDefaultMemoryEmbedder()?.embed("hello");
    const notice = notices()[0] ?? "";
    expect(notice).toContain("using OMEGA_VERTEX_CREDS");
    expect(notice).toContain('"creds-proj"');
    expect(notice).not.toMatch(/unset OMEGA_VERTEX_(CREDS|SA)/);
  });

  it("names only remedies that keep recall lexical: with another key set, unsetting the Vertex AI key would move recall there", async () => {
    const env = { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "billed-proj" }), OPENAI_API_KEY: "sk-test" };
    installDefaultMemoryEmbedder({ env });
    await resolveDefaultMemoryEmbedder()?.embed("hello");
    expect(notices()).toEqual([
      "omega: memory recall is embedding text with Vertex text-embedding-004 (us-central1) using GOOGLE_APPLICATION_CREDENTIALS; " +
        'this bills Google Cloud project "billed-proj". To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n'
    ]);
    // Each remedy the line names keeps recall lexical, the OpenAI key still set.
    const { OMEGA_SEMANTIC_RECALL: _optIn, ...withoutOptIn } = env;
    for (const remedy of [withoutOptIn, { ...env, OMEGA_OFFLINE: "1" }]) {
      setDefaultMemoryEmbedderSource(undefined);
      installDefaultMemoryEmbedder({ env: remedy });
      expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    }
    // Why the line no longer says to unset the key: recall would embed with OpenAI instead.
    const { GOOGLE_APPLICATION_CREDENTIALS: _key, ...withoutVertexKey } = env;
    expect(resolveDefaultEmbedder({ env: withoutVertexKey })?.id).toBe("openai-embedder:text-embedding-3-small@1536");
    expect(fetchCalls.filter((url) => url.includes("/embeddings"))).toHaveLength(0);
  });

  it("no credential: no embedder, no Vertex request, no notice", async () => {
    installDefaultMemoryEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_CLOUD_PROJECT: "proj" } });
    expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    expect(fetchCalls).toHaveLength(0);
    expect(stderrLines).toHaveLength(0);
  });
});

describe("semantic recall picks an embedder from the keys present (Vertex AI, Azure OpenAI, OpenAI)", () => {
  let stderrLines: string[];
  let embeddingCalls: Array<{ url: string; authorization: string | null }>;

  beforeEach(() => {
    setDefaultMemoryEmbedderSource(undefined);
    stderrLines = [];
    embeddingCalls = [];
    // An offline OpenAI: every /embeddings request is answered with 1,536-number vectors.
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (!target.endsWith("/embeddings")) return new Response("not found", { status: 404 });
      embeddingCalls.push({ url: target, authorization: new Headers(init?.headers).get("authorization") });
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: body.input.map((_text, index) => ({ index, embedding: new Array(1536).fill(0.1) })) });
    });
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
  });

  afterEach(() => {
    setDefaultMemoryEmbedderSource(undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("without OMEGA_SEMANTIC_RECALL=1 an OpenAI key is never used: not by the default, not by the forge's resolveDefaultEmbedder", () => {
    installDefaultMemoryEmbedder({ env: { OPENAI_API_KEY: "sk-test" } });
    expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    expect(resolveDefaultEmbedder({ env: { OPENAI_API_KEY: "sk-test" } })).toBeUndefined();
    expect(stderrLines).toEqual([]);
  });

  it("with OMEGA_SEMANTIC_RECALL=1 and only OPENAI_API_KEY, every store embeds with OpenAI and says so once on stderr", async () => {
    installDefaultMemoryEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", OPENAI_API_KEY: "sk-test" } });
    const embedder = resolveDefaultMemoryEmbedder();
    expect(embedder?.id).toBe("openai-embedder:text-embedding-3-small@1536");
    await embedder?.embed("first");
    await embedder?.embed("second");
    expect(embeddingCalls).toEqual([
      { url: "https://api.openai.com/v1/embeddings", authorization: "Bearer sk-test" },
      { url: "https://api.openai.com/v1/embeddings", authorization: "Bearer sk-test" }
    ]);
    expect(stderrLines).toEqual([
      "omega: memory recall is embedding text with OpenAI text-embedding-3-small at https://api.openai.com/v1 using OPENAI_API_KEY; " +
        "this bills the account that key belongs to. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n"
    ]);
  });

  it("the gated callers (brain stores, the forge) resolve the same choice through resolveDefaultEmbedder", () => {
    const env = { OMEGA_SEMANTIC_RECALL: "1", OPENAI_API_KEY: "sk-test" };
    expect(resolveDefaultEmbedder({ env })?.id).toBe("openai-embedder:text-embedding-3-small@1536");
    // Vertex AI stays first when its key resolves too.
    expect(resolveDefaultEmbedder({ env: { ...env, GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "p" }) } })?.id).toBe(
      "vertex-embedder:text-embedding-004+task_type"
    );
    // OMEGA_EMBEDDER overrides the order.
    expect(
      resolveDefaultEmbedder({ env: { ...env, OMEGA_EMBEDDER: "openai", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "p" }) } })?.id
    ).toBe("openai-embedder:text-embedding-3-small@1536");
    // OMEGA_EMBEDDING_MODEL reaches the Vertex AI embedder as well.
    expect(
      resolveDefaultEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", OMEGA_EMBEDDING_MODEL: "text-embedding-005", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "p" }) } })?.id
    ).toBe("vertex-embedder:text-embedding-005+task_type");
  });

  it("the society brain and the tool forge say where text goes too, and one process says each line once", async () => {
    const disclosure =
      "omega: memory recall is embedding text with OpenAI text-embedding-3-small at https://api.openai.com/v1 using OPENAI_API_KEY; " +
      "this bills the account that key belongs to. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n";
    const env = { OMEGA_SEMANTIC_RECALL: "1", OPENAI_API_KEY: "sk-test" };
    installDefaultMemoryEmbedder({ env });
    // The brain embeds first: it discloses, as the store would have.
    await resolveDefaultEmbedder({ env })?.embed("from the brain");
    expect(stderrLines).toEqual([disclosure]);
    // The store's default and the forge's embedder send text too, but the process has said it already.
    await resolveDefaultMemoryEmbedder()?.embed("from a store");
    await resolveDefaultEmbedder({ env })?.embed("from the forge");
    expect(embeddingCalls).toHaveLength(3);
    expect(stderrLines).toEqual([disclosure]);

    // The brain's Vertex AI embedder discloses with the Vertex AI line (and, as before, prints no fallback line).
    stderrLines.length = 0;
    const vertexEnv = { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: writeSa({ project_id: "billed" }) };
    await resolveDefaultEmbedder({ env: vertexEnv })?.embed("from the brain");
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toMatch(/^omega: memory recall is embedding text with Vertex text-embedding-004 \(us-central1\) using GOOGLE_APPLICATION_CREDENTIALS; this bills Google Cloud project "billed"\./);

    // A failure on the brain's embedder is reported once too.
    stderrLines.length = 0;
    const cohere = resolveDefaultEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", COHERE_API_KEY: "co-test" } });
    await cohere?.embed("one");
    await cohere?.embed("two");
    expect(stderrLines).toHaveLength(2);
    expect(stderrLines[0]).toMatch(/^omega: memory recall is embedding text with Cohere embed-v4\.0 at https:\/\/api\.cohere\.com using COHERE_API_KEY;/);
    expect(stderrLines[1]).toMatch(/^omega: memory recall could not embed with Cohere embed-v4\.0 \(cohere embed failed: 404 not found\); it ranks with lexical vectors until a request succeeds\.\n$/);
  });

  it("Vertex AI keeps its model's vector length: a different OMEGA_EMBEDDING_DIMENSIONS is refused, gemini-embedding-001 is 3,072", async () => {
    const sa = writeSa({ project_id: "p" });
    const shorter = { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: sa, OMEGA_EMBEDDING_DIMENSIONS: "256" };
    installDefaultMemoryEmbedder({ env: shorter });
    expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    expect(stderrLines).toEqual([
      "omega: Vertex AI text-embedding-004 returns vectors of 768 numbers, not the 256 that OMEGA_EMBEDDING_DIMENSIONS sets, " +
        "so unset it or set it to 768; memory recall stays lexical.\n"
    ]);
    expect(resolveDefaultEmbedder({ env: shorter })).toBeUndefined();

    const gemini = resolveDefaultEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: sa, OMEGA_EMBEDDING_MODEL: "gemini-embedding-001" } });
    expect(gemini?.id).toBe("vertex-embedder:gemini-embedding-001+task_type");
    expect(gemini?.dimensions).toBe(3072);
    // A fallback vector (no token endpoint here) has the model's real length, so it can be ranked against real ones.
    const [fallback] = (await gemini?.embedMany?.(["hello"])) ?? [];
    expect(fallback?.degraded).toBe(true);
    expect(fallback?.vector).toHaveLength(3072);
    // A model passed in code wins over OMEGA_EMBEDDING_MODEL, and its length follows it.
    expect(resolveDefaultEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: sa }, model: "gemini-embedding-001" })?.dimensions).toBe(3072);
  });

  it("a named embedder it cannot build is explained on stderr, and recall stays lexical", () => {
    installDefaultMemoryEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", OMEGA_EMBEDDER: "azure", OPENAI_API_KEY: "sk-test" } });
    expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toMatch(/^omega: OMEGA_EMBEDDER=azure needs AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY and AZURE_OPENAI_EMBEDDING_DEPLOYMENT; memory recall stays lexical\.\n$/);
  });

  it("OMEGA_OFFLINE=1 keeps recall lexical with an OpenAI key and the opt-in", () => {
    installDefaultMemoryEmbedder({ env: { OMEGA_SEMANTIC_RECALL: "1", OMEGA_OFFLINE: "1", OPENAI_API_KEY: "sk-test" } });
    expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    expect(stderrLines).toEqual([]);
  });
});
