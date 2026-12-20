/**
 * memory-embedder-selection.ts — which embedder the CLI's memory recall uses once
 * `OMEGA_SEMANTIC_RECALL=1` opts in (`model-resolver.ts` checks that gate before calling here).
 *
 * THE ORDER ({@link MEMORY_EMBEDDER_AUTO_ORDER}): the first hosted provider whose settings are present wins.
 * If none is configured, the first responsive local OpenAI-compatible server (Ollama, then LM Studio) is
 * selected on the first memory request.
 *   1. vertex — a service-account key (`OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` or
 *      `GOOGLE_APPLICATION_CREDENTIALS`) and a project. First, so a setup that opted in before the other
 *      providers existed keeps exactly the vectors it had.
 *   2. azure — `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_EMBEDDING_DEPLOYMENT`. The
 *      deployment variable exists only for embeddings, so setting it is a deliberate choice, and it wins
 *      over a general-purpose `OPENAI_API_KEY`.
 *   3. openai — `OPENAI_API_KEY`, sent to `OPENAI_BASE_URL` when that is set.
 *   4. cohere — `COHERE_API_KEY` or `CO_API_KEY`.
 *   5. bedrock — `AWS_BEARER_TOKEN_BEDROCK`, a Bedrock API key, with a region in `AWS_REGION` or
 *      `AWS_DEFAULT_REGION`. AWS access keys are often set for other services, so `AWS_ACCESS_KEY_ID` and
 *      `AWS_SECRET_ACCESS_KEY` are used only when `OMEGA_EMBEDDER=bedrock` names it; named, it also reads
 *      the AWS profile files, as the Bedrock chat provider does.
 *   6. gemini — `GEMINI_API_KEY`, or `GOOGLE_API_KEY` when that is unset, on the Gemini API's
 *      OpenAI-compatible endpoint, no Google Cloud project needed. Last, so no key combination that
 *      picked a provider before it was added picks another now.
 * Local servers are probed lazily at `.../v1/models`, so a machine without either one stays lexical without a
 * long failed embedding request. `OMEGA_EMBEDDER` still names one local server explicitly when desired.
 *
 * `OMEGA_EMBEDDER` names one provider and skips the order. When the named provider's settings are
 * missing, recall stays lexical and one line says what is missing. `OMEGA_EMBEDDING_MODEL` and
 * `OMEGA_EMBEDDING_DIMENSIONS` tune whichever provider is used. Vertex AI is built at its model's own
 * length (`vertexEmbeddingDimensions`): there `OMEGA_EMBEDDING_DIMENSIONS` gives the length of a
 * model the CLI does not know, and any other value for a known model is refused, never forwarded.
 * `OMEGA_EMBEDDING_BASE_URL` points the provider `OMEGA_EMBEDDER` names at another server. Set without
 * `OMEGA_EMBEDDER`, it keeps recall lexical, so no key is sent to a server meant for another provider.
 *
 * Only the caller's `env` is read. Nothing is sent until a store embeds a non-empty text; the first
 * request of a non-Vertex embedder, and its first failure, are each announced once through `notice`
 * (the Vertex AI embedder keeps its own announcement in `model-resolver.ts`).
 */

import {
  AZURE_OPENAI_API_KEY_ENV,
  AZURE_OPENAI_DEFAULT_EMBEDDING_DIM,
  AZURE_OPENAI_ENDPOINT_ENV,
  BEDROCK_EMBEDDING_DEFAULT_MODEL,
  COHERE_DEFAULT_BASE_URL,
  COHERE_EMBEDDING_DEFAULT_MODEL,
  DEFAULT_VERTEX_EMBEDDING_MODEL,
  GEMINI_EMBEDDING_DEFAULT_BASE_URL,
  GEMINI_EMBEDDING_DEFAULT_MODEL,
  OPENAI_EMBEDDING_DEFAULT_BASE_URL,
  OPENAI_EMBEDDING_DEFAULT_MODEL,
  bedrockEmbeddingDimensions,
  cohereEmbeddingDimensions,
  createAzureOpenAIEmbedder,
  createBedrockEmbedder,
  createCohereEmbedder,
  createGeminiEmbedder,
  createOpenAIEmbedder,
  openAIEmbeddingDimensions,
  vertexEmbeddingDimensions,
  type BatchMemoryEmbedder,
  type EmbedCallOptions
} from "@omega/core";
import type { MemoryEmbedding, MemoryEmbeddingKind } from "@omega/memory/machinery";

/** Every value `OMEGA_EMBEDDER` takes. */
export const MEMORY_EMBEDDER_PROVIDERS = ["vertex", "azure", "openai", "cohere", "bedrock", "gemini", "ollama", "lmstudio"] as const;
export type MemoryEmbedderProvider = (typeof MEMORY_EMBEDDER_PROVIDERS)[number];
/** The providers tried, in order, when `OMEGA_EMBEDDER` is not set. */
export const MEMORY_EMBEDDER_AUTO_ORDER: readonly MemoryEmbedderProvider[] = ["vertex", "azure", "openai", "cohere", "bedrock", "gemini"];
/** The variable naming the Azure OpenAI deployment that serves an embedding model. */
export const AZURE_OPENAI_EMBEDDING_DEPLOYMENT_ENV = "AZURE_OPENAI_EMBEDDING_DEPLOYMENT";

export interface MemoryEmbedderSelectionOptions {
  /** Where every variable is read. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * Builds the Vertex AI embedder with this model (`undefined`: its default) and vector length, or
   * returns `undefined` when no service-account key and project resolve. Building must send nothing.
   */
  readonly vertex: (model: string | undefined, dimensions: number | undefined) => BatchMemoryEmbedder | undefined;
  /** A Vertex AI model set in code; it wins over `OMEGA_EMBEDDING_MODEL` for Vertex AI. */
  readonly vertexModel?: string;
  /** Receives each one-line notice, ending in a newline. When absent, nothing is said. */
  readonly notice?: (line: string) => void;
  /** The `fetch` every embedder but Vertex AI's calls. When absent, the global `fetch` at call time. */
  readonly fetch?: typeof fetch;
}

const LOCAL_SERVERS = {
  ollama: { label: "Ollama", baseUrl: "http://localhost:11434/v1", model: "nomic-embed-text", keyEnv: "OLLAMA_API_KEY" },
  lmstudio: { label: "LM Studio", baseUrl: "http://localhost:1234/v1", model: "text-embedding-nomic-embed-text-v1.5", keyEnv: "LMSTUDIO_API_KEY" }
} as const;
const LOCAL_AUTO_PROBE_TIMEOUT_MS = 750;

type LocalProvider = keyof typeof LOCAL_SERVERS;
interface LocalEmbedderCandidate {
  readonly provider: LocalProvider;
  readonly label: string;
  readonly url: string;
  readonly apiKey: string | undefined;
  readonly embedder: BatchMemoryEmbedder;
}

const REQUIREMENTS: Readonly<Record<MemoryEmbedderProvider, string>> = {
  vertex: "a service-account key (an absolute path in OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS) and a project",
  azure: `${AZURE_OPENAI_ENDPOINT_ENV}, ${AZURE_OPENAI_API_KEY_ENV} and ${AZURE_OPENAI_EMBEDDING_DEPLOYMENT_ENV}`,
  openai: "OPENAI_API_KEY, or OMEGA_EMBEDDING_BASE_URL for a server that takes no key",
  cohere: "COHERE_API_KEY or CO_API_KEY",
  bedrock: "nothing",
  gemini: "GEMINI_API_KEY or GOOGLE_API_KEY",
  ollama: "nothing",
  lmstudio: "nothing"
};

export const KEEP_LEXICAL = "To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.";

/** A setting that cannot be used; its message becomes the notice. */
class SelectionProblem extends Error {}

interface Settings {
  readonly model: string | undefined;
  readonly dimensions: number | undefined;
  readonly baseUrl: string | undefined;
}

/** How a built embedder is announced: what it is, and the disclosure line for its first request. */
interface Announced {
  readonly what: string;
  readonly disclosure: string;
}

/** A variable's trimmed value, or `undefined` when it is unset or blank. */
const value = (raw: string | undefined): string | undefined => {
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
};
const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

function readSettings(env: Readonly<Record<string, string | undefined>>): Settings {
  const rawDimensions = value(env.OMEGA_EMBEDDING_DIMENSIONS);
  let dimensions: number | undefined;
  if (rawDimensions !== undefined) {
    dimensions = Number(rawDimensions);
    if (!Number.isSafeInteger(dimensions) || dimensions <= 0) {
      throw new SelectionProblem(`OMEGA_EMBEDDING_DIMENSIONS=${rawDimensions} is not a positive whole number`);
    }
  }
  return { model: value(env.OMEGA_EMBEDDING_MODEL), dimensions, baseUrl: value(env.OMEGA_EMBEDDING_BASE_URL) };
}

/**
 * The embedder the CLI's memory recall should use, or `undefined` to stay lexical. Never throws for a
 * setting it cannot use: it says why through `notice` and returns `undefined`. An error from the
 * `vertex` builder is passed through, as the callers already treat it.
 */
export function selectMemoryEmbedder(options: MemoryEmbedderSelectionOptions): BatchMemoryEmbedder | undefined {
  const { env } = options;
  if (env.OMEGA_OFFLINE === "1") return undefined;
  const say = (line: string): void => {
    try {
      options.notice?.(line);
    } catch {
      // A closed stderr must never break recall.
    }
  };
  try {
    const settings = readSettings(env);
    const named = value(env.OMEGA_EMBEDDER);
    if (named !== undefined) {
      const provider = named.toLowerCase();
      if (!(MEMORY_EMBEDDER_PROVIDERS as readonly string[]).includes(provider)) {
        throw new SelectionProblem(`OMEGA_EMBEDDER=${named} is not one of ${MEMORY_EMBEDDER_PROVIDERS.join(", ")}`);
      }
      const chosen = build(provider as MemoryEmbedderProvider, settings, options, true, say);
      if (chosen === undefined) {
        throw new SelectionProblem(`OMEGA_EMBEDDER=${provider} needs ${REQUIREMENTS[provider as MemoryEmbedderProvider]}`);
      }
      return chosen;
    }
    // A base URL with no provider named could hand whichever hosted key the order picks to a server
    // meant for another provider, even over plain HTTP. It is honoured only for a named provider.
    if (settings.baseUrl !== undefined) {
      throw new SelectionProblem(
        "OMEGA_EMBEDDING_BASE_URL is used only with OMEGA_EMBEDDER naming the provider that serves it, such as OMEGA_EMBEDDER=ollama"
      );
    }
    for (const provider of MEMORY_EMBEDDER_AUTO_ORDER) {
      const chosen = build(provider, settings, options, false, say);
      if (chosen !== undefined) return chosen;
    }
    return buildAutoLocal(settings, options, say);
  } catch (error) {
    if (!(error instanceof SelectionProblem)) throw error;
    say(`omega: ${error.message}; memory recall stays lexical.\n`);
    return undefined;
  }
}

/** One provider's embedder, or `undefined` when its settings are not present. */
function build(
  provider: MemoryEmbedderProvider,
  settings: Settings,
  options: MemoryEmbedderSelectionOptions,
  named: boolean,
  say: (line: string) => void
): BatchMemoryEmbedder | undefined {
  if (provider === "vertex") {
    const model = options.vertexModel ?? settings.model;
    // The Vertex AI embedder neither asks for a length nor checks the one it gets back, so it is built at
    // its model's length: its fallback vectors use that length, and a store holding two lengths scores
    // every cross-length pair 0.
    const known = vertexEmbeddingDimensions(model ?? DEFAULT_VERTEX_EMBEDDING_MODEL);
    const vertex = options.vertex(model, known ?? settings.dimensions);
    // No key or project: Vertex AI is not in use, so its settings are not checked and the order goes on.
    if (vertex === undefined) return undefined;
    const name = model ?? DEFAULT_VERTEX_EMBEDDING_MODEL;
    if (known === undefined && settings.dimensions === undefined) {
      throw new SelectionProblem(
        `the vector length of Vertex AI embedding model ${name} is not known; set OMEGA_EMBEDDING_DIMENSIONS to the length it returns, or OMEGA_EMBEDDER to the provider that serves it`
      );
    }
    if (known !== undefined && settings.dimensions !== undefined && settings.dimensions !== known) {
      throw new SelectionProblem(
        `Vertex AI ${name} returns vectors of ${known} numbers, not the ${settings.dimensions} that OMEGA_EMBEDDING_DIMENSIONS sets, so unset it or set it to ${known}`
      );
    }
    return vertex;
  }
  const { env } = options;
  let told = false;
  let fellBack = false;
  let announced: Announced | undefined;
  // Read at call time, so a fetch stubbed after the embedder is built is still the one used.
  const fetchImpl: typeof fetch = (input, init) => {
    if (!told && announced !== undefined) {
      told = true;
      say(announced.disclosure);
    }
    return (options.fetch ?? globalThis.fetch)(input, init);
  };
  const onFallback = (reason: string): void => {
    if (fellBack || announced === undefined) return;
    fellBack = true;
    say(`omega: memory recall could not embed with ${announced.what} (${reason}); it ranks with lexical vectors until a request succeeds.\n`);
  };
  const common = { fetch: fetchImpl, onFallback };

  if (provider === "azure") {
    const endpoint = value(env.AZURE_OPENAI_ENDPOINT);
    const apiKey = value(env.AZURE_OPENAI_API_KEY);
    const deployment = value(env[AZURE_OPENAI_EMBEDDING_DEPLOYMENT_ENV]);
    if (endpoint === undefined || apiKey === undefined || deployment === undefined) return undefined;
    const dimensions = settings.dimensions ?? openAIEmbeddingDimensions(settings.model ?? deployment);
    const apiVersion = value(env.AZURE_OPENAI_API_VERSION);
    const embedder = buildOrExplain("Azure OpenAI", () =>
      createAzureOpenAIEmbedder({
        endpoint,
        deployment,
        apiKey,
        ...(apiVersion !== undefined ? { apiVersion } : {}),
        ...(settings.model !== undefined ? { model: settings.model } : {}),
        // The embedder's own default length is not sent: older models reject the field.
        ...(dimensions !== undefined && dimensions !== AZURE_OPENAI_DEFAULT_EMBEDDING_DIM ? { dimensions } : {}),
        ...common
      })
    );
    const what = `Azure OpenAI deployment ${deployment}`;
    announced = {
      what,
      disclosure: `omega: memory recall is embedding text with ${what} at ${withoutTrailingSlash(endpoint)} using ${AZURE_OPENAI_API_KEY_ENV}; this bills that Azure subscription. ${KEEP_LEXICAL}\n`
    };
    return embedder;
  }

  if (provider === "cohere") {
    const cohereKey = value(env.COHERE_API_KEY);
    const apiKey = cohereKey ?? value(env.CO_API_KEY);
    if (apiKey === undefined) return undefined;
    const model = settings.model ?? COHERE_EMBEDDING_DEFAULT_MODEL;
    requireKnownLength(model, cohereEmbeddingDimensions(model), settings);
    const url = withoutTrailingSlash(settings.baseUrl ?? COHERE_DEFAULT_BASE_URL);
    const embedder = buildOrExplain("Cohere", () =>
      createCohereEmbedder({
        apiKey,
        model,
        baseUrl: url,
        ...(settings.dimensions !== undefined ? { dimensions: settings.dimensions } : {}),
        ...common
      })
    );
    const what = `Cohere ${model}`;
    const keyName = cohereKey !== undefined ? "COHERE_API_KEY" : "CO_API_KEY";
    announced = {
      what,
      disclosure: `omega: memory recall is embedding text with ${what} at ${url} using ${keyName}; this bills the account that key belongs to. ${KEEP_LEXICAL}\n`
    };
    return embedder;
  }

  if (provider === "gemini") {
    const geminiKey = value(env.GEMINI_API_KEY);
    const apiKey = geminiKey ?? value(env.GOOGLE_API_KEY);
    if (apiKey === undefined) return undefined;
    const model = settings.model ?? GEMINI_EMBEDDING_DEFAULT_MODEL;
    requireKnownLength(model, openAIEmbeddingDimensions(model), settings);
    const url = withoutTrailingSlash(settings.baseUrl ?? GEMINI_EMBEDDING_DEFAULT_BASE_URL);
    const embedder = buildOrExplain("Gemini", () =>
      createGeminiEmbedder({
        apiKey,
        model,
        baseUrl: url,
        ...(settings.dimensions !== undefined ? { dimensions: settings.dimensions } : {}),
        ...common
      })
    );
    const what = `Gemini ${model}`;
    const keyName = geminiKey !== undefined ? "GEMINI_API_KEY" : "GOOGLE_API_KEY";
    announced = {
      what,
      disclosure: `omega: memory recall is embedding text with ${what} at ${url} using ${keyName}; this bills the account that key belongs to. ${KEEP_LEXICAL}\n`
    };
    return embedder;
  }

  if (provider === "bedrock") {
    const bearer = value(env.AWS_BEARER_TOKEN_BEDROCK);
    const accessKeys = value(env.AWS_ACCESS_KEY_ID) !== undefined && value(env.AWS_SECRET_ACCESS_KEY) !== undefined;
    const region = value(env.AWS_REGION) ?? value(env.AWS_DEFAULT_REGION);
    // Picked by itself only from a Bedrock API key and a region. AWS access keys are often set for other
    // services, so they are used only when OMEGA_EMBEDDER names Bedrock, which also reads the AWS profile.
    if (!named && (region === undefined || bearer === undefined)) return undefined;
    const model = settings.model ?? BEDROCK_EMBEDDING_DEFAULT_MODEL;
    requireKnownLength(model, bedrockEmbeddingDimensions(model), settings);
    const embedder = buildOrExplain("Amazon Bedrock", () =>
      createBedrockEmbedder({
        model,
        env,
        ...(settings.baseUrl !== undefined ? { endpoint: settings.baseUrl } : {}),
        ...(settings.dimensions !== undefined ? { dimensions: settings.dimensions } : {}),
        ...common
      })
    );
    const what = `Amazon Bedrock ${model}`;
    const using = bearer !== undefined ? "AWS_BEARER_TOKEN_BEDROCK" : accessKeys ? "AWS_ACCESS_KEY_ID" : "the AWS profile";
    announced = {
      what,
      disclosure: `omega: memory recall is embedding text with ${what} in ${region ?? "the AWS profile's region"} using ${using}; this bills that AWS account. ${KEEP_LEXICAL}\n`
    };
    return embedder;
  }

  const local = provider === "ollama" || provider === "lmstudio" ? provider : undefined;
  if (local !== undefined) return buildLocalCandidate(local, settings, options, named, say)?.embedder;
  const apiKey = value(env.OPENAI_API_KEY);
  const baseUrl = settings.baseUrl ?? value(env.OPENAI_BASE_URL);
  // OpenAI is detected by its key; a keyless server must be named, with a base URL.
  if (apiKey === undefined && (!named || baseUrl === undefined)) return undefined;
  const model = settings.model ?? OPENAI_EMBEDDING_DEFAULT_MODEL;
  requireKnownLength(model, openAIEmbeddingDimensions(model), settings);
  const url = withoutTrailingSlash(baseUrl ?? OPENAI_EMBEDDING_DEFAULT_BASE_URL);
  const embedder = buildOrExplain("OpenAI", () =>
    createOpenAIEmbedder({
      model,
      baseUrl: url,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(settings.dimensions !== undefined ? { dimensions: settings.dimensions } : {}),
      ...common
    })
  );
  const what = `${apiKey !== undefined ? "OpenAI" : "OpenAI-compatible"} ${model}`;
  const cost = apiKey !== undefined
    ? ` using OPENAI_API_KEY; this bills the account that key belongs to.`
    : "; memory text goes to that server.";
  announced = { what, disclosure: `omega: memory recall is embedding text with ${what} at ${url}${cost} ${KEEP_LEXICAL}\n` };
  return embedder;
}

/** Build one local server without probing it; probing is deferred until memory has non-empty text. */
function buildLocalCandidate(
  provider: LocalProvider,
  settings: Settings,
  options: MemoryEmbedderSelectionOptions,
  named: boolean,
  say: (line: string) => void,
  automatic = false
): LocalEmbedderCandidate | undefined {
  const local = LOCAL_SERVERS[provider];
  const apiKey = value(options.env[local.keyEnv]);
  const url = withoutTrailingSlash(settings.baseUrl ?? local.baseUrl);
  const model = settings.model ?? local.model;
  requireKnownLength(model, openAIEmbeddingDimensions(model), settings);
  if (!named && provider !== "ollama" && provider !== "lmstudio") return undefined;

  let told = false;
  let fellBack = false;
  const what = `${local.label} ${model}`;
  const fetchImpl: typeof fetch = (input, init) => {
    if (!told) {
      told = true;
      const location = automatic ? `detected ${local.label} at ${url}; ` : "";
      say(`omega: memory recall is embedding text with ${what} at ${url}; ${location}memory text goes to that server. ${KEEP_LEXICAL}\n`);
    }
    return (options.fetch ?? globalThis.fetch)(input, init);
  };
  const embedder = buildOrExplain(local.label, () =>
    createOpenAIEmbedder({
      model,
      baseUrl: url,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(settings.dimensions !== undefined ? { dimensions: settings.dimensions } : {}),
      ...{
        fetch: fetchImpl,
        onFallback: (reason: string) => {
          if (fellBack) return;
          fellBack = true;
          say(`omega: memory recall could not embed with ${what} (${reason}); it ranks with lexical vectors until a request succeeds.\n`);
        }
      }
    })
  );
  return { provider, label: local.label, url, apiKey, embedder };
}

/**
 * Use a local OpenAI-compatible server when no hosted provider is configured. The probe is deliberately
 * lazy and short: ordinary offline machines do not pay a long failed embedding request, while a running
 * Ollama or LM Studio instance is adopted without requiring an environment variable.
 */
function buildAutoLocal(settings: Settings, options: MemoryEmbedderSelectionOptions, say: (line: string) => void): BatchMemoryEmbedder | undefined {
  const candidates = (["ollama", "lmstudio"] as const)
    .map((provider) => buildLocalCandidate(provider, settings, options, true, say, true))
    .filter((candidate): candidate is LocalEmbedderCandidate => candidate !== undefined);
  const first = candidates[0];
  if (first === undefined) return undefined;

  const fallback = buildOrExplain(first.label, () =>
    createOpenAIEmbedder({
      model: settings.model ?? LOCAL_SERVERS.ollama.model,
      dimensions: first.embedder.dimensions,
      fetch: async () => { throw new Error("no local embedding server detected"); }
    })
  );
  let selected: LocalEmbedderCandidate | undefined;
  let detection: Promise<LocalEmbedderCandidate | undefined> | undefined;
  let toldUnavailable = false;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const detect = async (): Promise<LocalEmbedderCandidate | undefined> => {
    for (const candidate of candidates) {
      try {
        const response = await fetchImpl(`${candidate.url}/models`, {
          ...(candidate.apiKey !== undefined ? { headers: { authorization: `Bearer ${candidate.apiKey}` } } : {}),
          signal: AbortSignal.timeout(LOCAL_AUTO_PROBE_TIMEOUT_MS)
        });
        if (response.ok) return candidate;
      } catch {
        // A missing or stopped local server is an expected lexical fallback, not a startup failure.
      }
    }
    return undefined;
  };
  const getSelected = async (): Promise<LocalEmbedderCandidate | undefined> => {
    if (selected !== undefined) return selected;
    detection ??= detect();
    selected = await detection;
    return selected;
  };
  const embedMany = async (texts: readonly string[], kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<readonly MemoryEmbedding[]> => {
    if (!texts.some((text) => text.trim().length > 0)) return fallback.embedMany!(texts, kind, call);
    const candidate = await getSelected();
    if (candidate !== undefined) return candidate.embedder.embedMany!(texts, kind, call);
    if (!toldUnavailable) {
      toldUnavailable = true;
      say("omega: no Ollama or LM Studio embedding server was detected; memory recall stays lexical. Start one, or set OMEGA_EMBEDDER to choose a local server.\n");
    }
    return fallback.embedMany!(texts, kind, call);
  };
  const embedBatch = async (texts: readonly string[], kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<number[][]> => {
    const embeddings = await embedMany(texts, kind, call);
    return embeddings.map((embedding) => embedding.vector);
  };
  const embed = async (text: string, kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<number[]> => {
    const [vector] = await embedBatch([text], kind, call);
    return vector ?? (await fallback.embed(text, kind, call));
  };
  return { id: `local-auto-embedder:${settings.model ?? "nomic-embed-text"}@${first.embedder.dimensions}`, dimensions: first.embedder.dimensions, embed, embedBatch, embedMany };
}

/** Refuses a model whose vector length is neither known nor set in `OMEGA_EMBEDDING_DIMENSIONS`. */
function requireKnownLength(model: string, known: number | undefined, settings: Settings): void {
  if (settings.dimensions === undefined && known === undefined) {
    throw new SelectionProblem(
      `the vector length of embedding model ${model} is not known; set OMEGA_EMBEDDING_DIMENSIONS to the length it returns`
    );
  }
}

/** Runs a constructor that throws for unusable settings, turning its error into a notice. */
function buildOrExplain(label: string, make: () => BatchMemoryEmbedder): BatchMemoryEmbedder {
  try {
    return make();
  } catch (error) {
    throw new SelectionProblem(`memory recall cannot use ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
