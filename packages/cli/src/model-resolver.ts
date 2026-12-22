import { readFileSync, statSync } from "node:fs";
import {
  DEFAULT_VERTEX_EMBEDDING_LOCATION,
  DEFAULT_VERTEX_EMBEDDING_MODEL,
  createProviderFromModel,
  createServiceAccountTokenSource,
  createVertexEmbedder,
  createVertexGeminiProvider,
  defaultMemoryEmbedderSourceInstalled,
  resolveVertexCredentialsPath,
  VERTEX_CREDENTIAL_ENV_KEYS,
  setDefaultMemoryEmbedderSource,
  type BatchMemoryEmbedder,
  type ModelProvider,
  type ServiceAccount,
} from "@omega/core";

/**
 * model-resolver.ts — the harness model fallback chain (MODEL-ROUTING.md).
 *
 * Order: Gemini 3.5 Flash (Vertex, SA-auth) → GPT-5.5 → Opus. The harness tries a tier and ADVANCES to the next
 * only on a provider error (auth / quota / timeout). This is a COST/availability ladder, NOT a capability
 * escalation: acceptance is the held-out grader (model-independent), and framework diversity is social, not
 * model — so swapping the underlying model changes cost, not correctness. Tiers without credentials are omitted.
 * `providerFactory` / `vertexProviderFactory` are test seams so the chain is framework-tested without a real call.
 *
 * Gemini primary uses VERTEX (service account → the `global` openapi endpoint, where Gemini 3.x lives); proven
 * live at 4/4 held-out. If no SA is resolvable, it falls back to an API-key Gemini tier, then GPT-5.5, then Opus.
 */

export interface ModelTier {
  readonly name: string;
  /** `vendor:model` — used as the agent's model id and the provider id. */
  readonly spec: string;
  readonly provider: ModelProvider;
}

export interface ResolveModelTiersOptions {
  /** Credential/env source (default process.env). Callers may load an explicit dotenv-style file before resolving. */
  readonly env?: Record<string, string | undefined>;
  /** Build an API-key provider from a spec + key. Default: {@link createProviderFromModel}. Inject a stub in tests. */
  readonly providerFactory?: (spec: string, apiKey: string | undefined) => ModelProvider;
  /** Build the Vertex Gemini provider. Default: {@link createVertexGeminiProvider}. Inject a stub in tests. */
  readonly vertexProviderFactory?: (opts: { serviceAccount: ServiceAccount; project: string; location: string; model: string }) => ModelProvider;
  /** Gemini Flash model id. Default "gemini-3.5-flash". */
  readonly geminiModel?: string;
  /** Vertex location. Default GOOGLE_CLOUD_LOCATION or "global" (Gemini 3.x is global-only). */
  readonly vertexLocation?: string;
  /** Explicit SA JSON path (else the first of OMEGA_VERTEX_CREDS / OMEGA_VERTEX_SA / GOOGLE_APPLICATION_CREDENTIALS, absolute paths only). */
  readonly vertexSaPath?: string;
  readonly gptModel?: string;
  readonly opusModel?: string;
}

function loadServiceAccount(path: string | undefined): ServiceAccount | undefined {
  if (path === undefined || path.length === 0 || !path.startsWith("/")) return undefined; // absolute file only
  try {
    if (!statSync(path).isFile()) return undefined;
    const sa = JSON.parse(readFileSync(path, "utf8")) as Partial<ServiceAccount>;
    if (typeof sa.private_key === "string" && typeof sa.client_email === "string") return sa as ServiceAccount;
  } catch {
    /* unreadable / not JSON → no Vertex tier */
  }
  return undefined;
}

/** Build the ordered fallback chain. Only tiers with resolvable credentials are included (in priority order). */
export function resolveModelTiers(options: ResolveModelTiersOptions = {}): ModelTier[] {
  const env = options.env ?? (typeof process !== "undefined" ? process.env : {});
  const factory =
    options.providerFactory ?? ((spec, apiKey) => createProviderFromModel(spec, apiKey !== undefined ? { apiKey } : {}));
  const geminiModel = options.geminiModel ?? DEFAULT_GEMINI_FLASH_MODEL;
  const gptModel = options.gptModel ?? DEFAULT_GPT_MODEL;
  const opusModel = options.opusModel ?? DEFAULT_OPUS_MODEL;

  const tiers: ModelTier[] = [];

  // 1) Gemini 3.5 Flash — PRIMARY. Vertex (SA) preferred; else an API-key Gemini tier if a key is present.
  const project = env.GOOGLE_CLOUD_PROJECT?.trim();
  const sa = loadServiceAccount(options.vertexSaPath ?? resolveVertexCredentialsPath(env));
  if (sa !== undefined && project !== undefined && project.length > 0) {
    const location = options.vertexLocation ?? (env.GOOGLE_CLOUD_LOCATION?.trim() || "global");
    const make = options.vertexProviderFactory ?? ((o) => createVertexGeminiProvider(o));
    const provider = make({ serviceAccount: sa, project, location, model: geminiModel });
    tiers.push({ name: "gemini-flash", spec: provider.id, provider });
  } else {
    const geminiKey = env.GOOGLE_API_KEY ?? env.GEMINI_API_KEY;
    if (geminiKey !== undefined && geminiKey.length > 0) {
      const spec = `gemini:${geminiModel}`;
      tiers.push({ name: "gemini-flash", spec, provider: factory(spec, geminiKey) });
    }
  }

  // 2) GPT-5.5
  const openaiKey = env.OPENAI_API_KEY;
  if (openaiKey !== undefined && openaiKey.length > 0) {
    const spec = `openai:${gptModel}`;
    tiers.push({ name: "gpt-5.5", spec, provider: factory(spec, openaiKey) });
  }
  // 3) Opus
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (anthropicKey !== undefined && anthropicKey.length > 0) {
    const spec = `anthropic:${opusModel}`;
    tiers.push({ name: "opus", spec, provider: factory(spec, anthropicKey) });
  }
  return tiers;
}

// Imported here rather than at the top so the lines above keep their numbers (docs cite them).
import { KEEP_LEXICAL, selectMemoryEmbedder } from "./memory-embedder-selection.js";

export interface ResolveDefaultEmbedderOptions {
  /** Credential/env source (default process.env). */
  readonly env?: Record<string, string | undefined>;
  /** Explicit SA JSON path (else the first of OMEGA_VERTEX_CREDS / OMEGA_VERTEX_SA / GOOGLE_APPLICATION_CREDENTIALS, absolute paths only). */
  readonly vertexSaPath?: string;
  /** Vertex embedding model. Default `OMEGA_EMBEDDING_MODEL` when semantic recall is on, else the adapter's smoke-proven `text-embedding-004`. */
  readonly model?: string;
  /** Vertex location. Default the adapter's `us-central1` (embedding models are regional). */
  readonly location?: string;
}

/**
 * Resolve the DEFAULT semantic embedder for the memory layer (the similarity keystone) at the composition root,
 * where creds are in scope. Two behaviours, chosen by the `OMEGA_SEMANTIC_RECALL=1` opt-in:
 *
 *  - OPTED IN: the first provider whose keys are set, in the order `memory-embedder-selection.ts` documents (Vertex AI,
 *    then an Azure OpenAI embedding deployment, OpenAI, Cohere, Amazon Bedrock, then Gemini), or the one `OMEGA_EMBEDDER` names.
 *    It says on stderr where text goes, once per process, like the process-wide default.
 *  - NOT OPTED IN: Vertex AI only, with no notice — a Vertex embedder when a service account resolves (the first of
 *    `OMEGA_VERTEX_CREDS` / `OMEGA_VERTEX_SA` / `GOOGLE_APPLICATION_CREDENTIALS`, an absolute path) AND a project is set
 *    (`GOOGLE_CLOUD_PROJECT` or the SA's own `project_id`). No CLI caller takes this branch: a key alone is not consent.
 *    An OpenAI or Azure key is never used without the opt-in.
 *
 * `OMEGA_OFFLINE=1` returns `undefined` either way, so callers keep their lexical default. The embedder itself is
 * fail-soft (no network ⇒ lexical fallback), so this only gates whether REAL semantic embeddings are even attempted.
 * Injectable everywhere (sqlite brain `embed`, forge `embedder`); every CLI caller checks the opt-in before calling:
 * `openSqliteBrainMemory`, the society brain store, and both tool forges (`forge-embedder-consent.ts`).
 */
export function resolveDefaultEmbedder(options: ResolveDefaultEmbedderOptions = {}): BatchMemoryEmbedder | undefined {
  return semanticRecallEnabled(options.env ?? process.env) ? selectEmbedder(options) : resolveDefaultEmbedderImpl(options);
}

/**
 * Install {@link resolveDefaultEmbedder} as the process-wide default for the SHARED MEMORY STORE.
 *
 * The gap this closes: `resolveDefaultEmbedder` was already wired into the forge, the sqlite brain
 * and the society brain store, and NOT into `FileMemoryStore`/`InMemoryMemoryStore` — the store the
 * chat, the TUI and every benchmark actually read through. Of the ~30 places the product constructs
 * one, zero passed an embedder, so the semantic leg was unreachable from the product no matter how
 * good it was. Core cannot fix that itself: a store constructor that read credentials would make
 * `new InMemoryMemoryStore()` conditionally perform network I/O in thousands of unit tests. So the
 * composition root — the only layer that legitimately knows about credentials — installs the source,
 * and core stays credential-blind (`packages/core/src/memory-embedding-default.ts`).
 *
 * IDEMPOTENT and LAZY: the source is a factory, invoked at most once by core and only when some store
 * is constructed, so a CLI command that never touches memory pays nothing. No credential ⇒ the source
 * resolves `undefined` ⇒ every store keeps exactly its pre-default lexical/graph/BM25 behaviour.
 * Nothing here can throw into a command that has nothing to do with memory.
 *
 * OPT-IN: the source resolves an embedder only when `OMEGA_SEMANTIC_RECALL=1` (the same switch the
 * society brain's recall uses). A key alone is not consent: GOOGLE_APPLICATION_CREDENTIALS and
 * OPENAI_API_KEY are often set globally for other tools, and an embedder makes every memory
 * write/search send text to a provider and bill an account. Opted in, it uses the first provider whose
 * keys are set (`memory-embedder-selection.ts`), and the first time the embedder actually sends text it
 * writes ONE line to stderr naming the provider and model, where the text goes, the key variable, who
 * is billed, and how to keep recall lexical. stdout is never written, so `--json` output stays
 * machine-readable.
 */
export function installDefaultMemoryEmbedder(options: ResolveDefaultEmbedderOptions = {}): void {
  if (defaultMemoryEmbedderSourceInstalled()) {
    return;
  }
  setDefaultMemoryEmbedderSource(() => {
    try {
      if (!semanticRecallEnabled(options.env ?? process.env)) return undefined;
      return selectEmbedder(options);
    } catch {
      return undefined; // a malformed credential must degrade to lexical, never break recall
    }
  });
}

/** True when `OMEGA_SEMANTIC_RECALL` is `1`: the explicit opt-in to embed memory text with a model provider. */
export function semanticRecallEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.OMEGA_SEMANTIC_RECALL ?? "").trim() === "1";
}

/** What the one-time embedder disclosure names. */
interface VertexEmbedderDisclosure {
  readonly model: string;
  readonly location: string;
  /** The variable (or option) the service account was read from. */
  readonly source: string;
  /** The Google Cloud project billed. */
  readonly project: string;
}

/**
 * The one-time Vertex AI line. It ends with the two remedies every provider's line names, and names no
 * credential variable to unset: with another provider's key set, recall would then embed with that
 * provider and bill that account, and that provider's own line would come only after text was sent.
 */
function memoryEmbedderNotice(details: VertexEmbedderDisclosure): string {
  return (
    `omega: memory recall is embedding text with Vertex ${details.model} (${details.location}) using ${details.source}; ` +
    `this bills Google Cloud project "${details.project}". ${KEEP_LEXICAL}\n`
  );
}

/**
 * The opted-in choice: the first provider whose keys are set, or the one `OMEGA_EMBEDDER` names. Each
 * embedder says on stderr where text goes on its first request (Vertex AI with its own line), and that
 * it fell back on its first failure; a setting that cannot be used says why.
 */
function selectEmbedder(options: ResolveDefaultEmbedderOptions): BatchMemoryEmbedder | undefined {
  const env = options.env ?? process.env;
  const say = (line: string): void => sayOnce(env, line);
  return selectMemoryEmbedder({
    env,
    vertex: (model, dimensions) =>
      resolveDefaultEmbedderImpl(
        { ...options, ...(model !== undefined ? { model } : {}) },
        (details) => say(memoryEmbedderNotice(details)),
        dimensions
      ),
    ...(options.model !== undefined ? { vertexModel: options.model } : {}),
    notice: say,
  });
}

/**
 * The lines already written for each environment. The shared stores, the society brain and the tool
 * forge each build their own embedder from the same environment, so without this one process would
 * print the same line once per embedder.
 */
const spokenLines = new WeakMap<object, Set<string>>();

function sayOnce(env: object, line: string): void {
  let spoken = spokenLines.get(env);
  if (spoken === undefined) {
    spoken = new Set();
    spokenLines.set(env, spoken);
  }
  if (spoken.has(line)) return;
  spoken.add(line);
  try {
    process.stderr.write(line);
  } catch {
    // A closed stderr must never break recall.
  }
}

function resolveDefaultEmbedderImpl(
  options: ResolveDefaultEmbedderOptions,
  disclose?: (details: VertexEmbedderDisclosure) => void,
  dimensions?: number
): BatchMemoryEmbedder | undefined {
  const env = options.env ?? (typeof process !== "undefined" ? process.env : {});
  // OMEGA_OFFLINE=1 keeps recall lexical: no text leaves the machine, whatever credentials are set.
  if (env.OMEGA_OFFLINE === "1") return undefined;
  const sa = loadServiceAccount(options.vertexSaPath ?? resolveVertexCredentialsPath(env));
  if (sa === undefined) return undefined;
  const project = env.GOOGLE_CLOUD_PROJECT?.trim() ?? (sa as { project_id?: string }).project_id;
  if (project === undefined || project.length === 0) return undefined;
  const tokenSource = createServiceAccountTokenSource(sa);
  let getToken: () => Promise<string> = tokenSource;
  if (disclose !== undefined) {
    // Every Vertex request mints a token first, so the first token request IS the first time text leaves
    // the machine (a cache hit or an empty text never gets here). Disclose exactly once, then pass through.
    const details: VertexEmbedderDisclosure = {
      model: options.model ?? DEFAULT_VERTEX_EMBEDDING_MODEL,
      location: options.location ?? DEFAULT_VERTEX_EMBEDDING_LOCATION,
      // Same precedence as the lookup above (core's VERTEX_CREDENTIAL_ENV_KEYS: first non-blank wins).
      source:
        options.vertexSaPath !== undefined
          ? "the configured service-account path"
          : (VERTEX_CREDENTIAL_ENV_KEYS.find((name) => (env[name]?.trim() ?? "").length > 0) ?? "GOOGLE_APPLICATION_CREDENTIALS"),
      // GOOGLE_CLOUD_PROJECT, else the key's own project_id, as the embedder below bills.
      project,
    };
    let disclosed = false;
    getToken = () => {
      if (!disclosed) {
        disclosed = true;
        disclose(details);
      }
      return tokenSource();
    };
  }
  return createVertexEmbedder({
    getToken,
    project,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.location !== undefined ? { location: options.location } : {}),
    ...(dimensions !== undefined ? { dimensions } : {}),
  });
}

// The default model id of each tier of resolveModelTiers. Declared last so the lines above keep their
// numbers (docs cite them); `omega gaia --help` prints these, so the help cannot drift from the chain.
/** The Gemini Flash tier's default model id (`--gemini-model` overrides it). */
export const DEFAULT_GEMINI_FLASH_MODEL = "gemini-3.5-flash";
/** The GPT tier's default model id. */
export const DEFAULT_GPT_MODEL = "gpt-5.5";
/** The Opus tier's default model id. */
export const DEFAULT_OPUS_MODEL = "claude-opus-4-8";
