#!/usr/bin/env node
/**
 * @module generators/provider-matrix
 *
 * The model provider matrix (spec 2.6 and CR4.7): what each model route is, where it sends its
 * requests, and what it is tested to do. Every value comes from the code or from a test:
 *
 *   routes table       each route of examples/docs/_fixtures/support.json is built from @omega/core
 *                      with a probe key or token, the route's own `build.env` (Azure's endpoint) and
 *                      a recording `fetch` (no network, no real key):
 *                      the provider class, the URL of its first request, and the environment
 *                      variable and header its key travels in. An alias (`claude:`, `gemini:`,
 *                      `grok:`) must probe the same as the route it aliases, or generation fails.
 *   capability matrix  declared fields (`supports`, `toolResultMedia`, `stream()`,
 *                      `honorsMaxOutputTokens`, `billing`) combined with the assertions in
 *                      support.json, each of which is a test in examples/docs (support.test.ts). A cell
 *                      reads yes only when a test asserts it; a declared capability with no test reads
 *                      "partial — declared, no replay test". A test that contradicts a declaration
 *                      fails generation.
 *   native routes      NATIVE_PROTOCOL_VENDOR_INFO: the prefixes that speak a vendor's own API
 *                      (`cohere:`, `watsonx:`, ...), with the provider class, default API root and the
 *                      variables each reads. Each must have a page named after it in PAGES_DIR.
 *   registry models    BUILTIN_MODELS: the model facts the built-in model registry ships.
 *   CLI catalog        BUILTIN_PROVIDERS and BUILTIN_ENDPOINTS, the providers `omega provider` knows,
 *                      and whether createProviderFromModel accepts each id as a `vendor:` prefix.
 *   prices             knownModelPrice: the prices spend budgets use without a price table.
 *   list-prices        OMEGA_MODEL_LIST_PRICES: every vendor list price Omega carries, with the page and
 *                      the date it was read, and whether a spend budget uses it with no price table.
 *   models.dev         MODELS_DEV_PROVIDERS, the snapshot of the models.dev provider catalog: each id is
 *                      built as a `<id>:` prefix with probe values for its key and URL variables and a
 *                      recording `fetch`, the same way the routes table is, and modelsDevPrefixRoutes
 *                      says which ids are refused and why.
 *
 * A page opts in with regions, which this generator fills and nothing else touches:
 *
 *   <!-- provider-matrix: routes -->           … <!-- /provider-matrix -->
 *   <!-- provider-matrix: native-routes -->    … <!-- /provider-matrix -->
 *   <!-- provider-matrix: capabilities -->     … <!-- /provider-matrix -->
 *   <!-- provider-matrix: registry-models -->  … <!-- /provider-matrix -->
 *   <!-- provider-matrix: cli-catalog -->      … <!-- /provider-matrix -->
 *   <!-- provider-matrix: prices -->           … <!-- /provider-matrix -->
 *   <!-- provider-matrix: list-prices -->      … <!-- /provider-matrix -->
 *   <!-- provider-matrix: models-dev-routes --> … <!-- /provider-matrix -->
 *   <!-- provider-matrix: models-dev-refused --> … <!-- /provider-matrix -->
 *   <!-- provider-matrix: glance <route> [<route> …] -->  … <!-- /provider-matrix -->
 *
 *   node scripts/docs/generators/provider-matrix.mjs                     fill every page that has a region
 *   node scripts/docs/generators/provider-matrix.mjs --check             write nothing; exit 1 when a region is stale
 *   node scripts/docs/generators/provider-matrix.mjs --paths a.md,b.md   only these pages
 *
 * Pages are looked for under docs/public-docs/integrations/models/. Exit codes: 0 written or current;
 * 1 stale (--check); 2 bad arguments, an unreadable source, or a contradiction between a test and
 * the code.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const SUPPORT_FILE = "examples/docs/_fixtures/support.json";
export const PAGES_DIR = "docs/public-docs/integrations/models";
const REGION = /^<!--\s*provider-matrix:\s*([\w-]+)((?:\s+[\w-]+)*)\s*-->\s*$/;
const REGION_END = /^<!--\s*\/provider-matrix\s*-->\s*$/;
const CAPABILITY_COLUMNS = [
  ["text", "Text"],
  ["image-input", "Image input"],
  ["file-input", "File input"],
  ["tool-calls", "Tool calls"],
  ["tool-result-images", "Images from tools"],
  ["streaming", "Streaming"],
  ["usage", "Usage"],
  ["output-cap", "Output cap"],
  ["temperature", "Temperature"]
];
const WIRES = {
  StructuredResponsesProvider: "OpenAI Responses",
  AnthropicMessagesProvider: "Anthropic Messages",
  ChatCompletionsCompatibleProvider: "Chat Completions",
  AzureOpenAIProvider: "Chat Completions, on Azure's deployment URL",
  VertexGeminiStreamingProvider: "Gemini `generateContent`",
  EchoModelProvider: "none: answers in process"
};

/** The support file: routes and the assertions that back each matrix cell. */
export function readSupport(root = REPO_ROOT) {
  const file = path.join(root, SUPPORT_FILE);
  if (!existsSync(file)) throw new Error(`${SUPPORT_FILE} is missing`);
  const support = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(support.routes) || !Array.isArray(support.assertions)) {
    throw new Error(`${SUPPORT_FILE} needs "routes" and "assertions" arrays`);
  }
  return support;
}

/** A fetch that records the first request and answers 599, so the provider throws after sending it. */
function recorder() {
  const seen = [];
  const fetchImpl = async (input, init) => {
    const headers = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    seen.push({ url: String(input instanceof Request ? input.url : input), headers });
    return new Response("probe", { status: 599 });
  };
  return { seen, fetchImpl };
}

/**
 * Build a route's provider the way support.test.ts does, with probe credentials. `retry: false`: the default
 * retry wrapper is a plain object, and the table names the route's own provider class.
 */
function buildProbe(core, route, env, fetchImpl) {
  if (route.build.prefix !== undefined) return core.createProviderFromModel(route.build.prefix, { env: { ...env, ...route.build.env }, fetch: fetchImpl, retry: false });
  const tokenSource = async () => "probe-token";
  switch (route.build.factory) {
    case "chatCompletionsModel":
      return core.chatCompletionsModel({ baseUrl: "https://llm.internal.example/v1", model: "m", apiKey: "probe-apiKey", fetch: fetchImpl, retry: false });
    case "structuredResponsesModel":
      return core.structuredResponsesModel({ baseUrl: "https://responses.internal.example/v1", model: "m", apiKey: "probe-apiKey", fetch: fetchImpl });
    case "createVertexGeminiProvider":
      return core.createVertexGeminiProvider({ project: "my-project", location: "global", model: "gemini-3.5-flash", tokenSource, fetch: fetchImpl });
    case "createVertexGeminiStreamingProvider":
      return core.createVertexGeminiStreamingProvider({ project: "my-project", location: "global", model: "gemini-3.5-flash", tokenSource, fetch: fetchImpl });
    case "echoModel":
      return core.echoModel();
    default:
      throw new Error(`route ${route.id}: no prefix and no known factory`);
  }
}

/** The probe's URL with its placeholders named: `<baseUrl>`, `<project>`, `<model>`, `<endpoint>`, `<deployment>`; no query. */
function displayUrl(url) {
  return url
    .replace(/\?.*$/, "")
    .replace(/^https:\/\/(?:llm|responses)\.internal\.example\/v1/, "<baseUrl>")
    .replace("/projects/my-project/", "/projects/<project>/")
    .replace("/models/gemini-3.5-flash:", "/models/<model>:")
    .replace(/^https:\/\/my-resource\.openai\.azure\.com/, "<endpoint>")
    .replace("/deployments/my-gpt-4o/", "/deployments/<deployment>/");
}

const usd = (value) => `$${value.toFixed(2)}`;

/** What one route is and where its first request goes: read from the code, no network. */
export async function probeRoute(core, route) {
  const envNames = [...new Set([...Object.values(core.BUILTIN_API_KEY_ENV), "GOOGLE_API_KEY", ...(route.build.keyEnv ? [route.build.keyEnv] : [])])].sort();
  const env = Object.fromEntries(envNames.map((name) => [name, `probe-${name}`]));
  const { seen, fetchImpl } = recorder();
  const provider = buildProbe(core, route, env, fetchImpl);
  try {
    await provider.generate({ messages: [{ role: "user", content: "probe" }] });
  } catch {
    // the recorder answers 599 on purpose
  }
  const request = seen[0];
  let keyVar = null;
  let keyHeader = null;
  let keySource = null;
  for (const [header, value] of Object.entries(request?.headers ?? {})) {
    const env = envNames.find((name) => value.includes(`probe-${name}`));
    if (env !== undefined) {
      keyVar = env;
      keyHeader = header;
    } else if (value.includes("probe-apiKey")) {
      keySource = "apiKey";
      keyHeader = header;
    } else if (value.includes("probe-token")) {
      keySource = "token";
      keyHeader = header;
    }
  }
  const className = provider.constructor?.name ?? "Object";
  return {
    id: route.id,
    providerId: provider.id,
    className,
    wire: WIRES[className] ?? className,
    url: request ? displayUrl(request.url) : null,
    keyVar,
    keyHeader,
    keySource,
    bearer: keyHeader === "authorization",
    supports: [...provider.supports],
    toolResultMedia: [...(provider.toolResultMedia ?? [])],
    streams: core.isStreamingModelProvider(provider),
    honorsMaxOutputTokens: provider.honorsMaxOutputTokens === true,
    billing: provider.billing ?? "unknown"
  };
}

/** Probes for every route, with alias routes checked against the route they alias. */
export async function probeAll(core, support) {
  const probes = new Map();
  for (const route of support.routes) probes.set(route.id, await probeRoute(core, route));
  for (const route of support.routes.filter((candidate) => candidate.aliasOf !== undefined)) {
    const alias = probes.get(route.id);
    const target = probes.get(route.aliasOf);
    if (target === undefined) throw new Error(`route ${route.id} aliases ${route.aliasOf}, which is not a route`);
    for (const key of ["className", "url", "keyVar", "keyHeader", "streams", "billing"]) {
      if (JSON.stringify(alias[key]) !== JSON.stringify(target[key])) {
        throw new Error(`route ${route.id} is declared an alias of ${route.aliasOf}, but its ${key} differs: ${JSON.stringify(alias[key])} vs ${JSON.stringify(target[key])}`);
      }
    }
  }
  return probes;
}

const code = (text) => `\`${text}\``;
const cell = (text) => String(text).replace(/\|/g, "\\|");

function row(values) {
  return `| ${values.map(cell).join(" | ")} |`;
}

function table(header, rows) {
  return [row(header), row(header.map(() => "---")), ...rows.map(row)];
}

/** The routes a label cell names: the route and its aliases. */
function labelOf(support, route) {
  const aliases = support.routes.filter((candidate) => candidate.aliasOf === route.id).map((alias) => alias.label);
  return [route.label, ...aliases].join(", ");
}

function linkOf(route, fromPage) {
  if (route.page === undefined) return null;
  const from = path.posix.dirname(fromPage);
  return path.posix.relative(from, path.posix.join("docs/public-docs", route.page)) || path.posix.basename(route.page);
}

/** `yes` / `no` / `partial — note` for one capability of one route. */
export function capabilityCell(support, probe, routeId, capability) {
  const assertions = support.assertions.filter((entry) => entry.route === routeId && entry.capability === capability);
  const declared = {
    "image-input": probe.supports.includes("image"),
    "file-input": probe.supports.includes("file"),
    "tool-result-images": probe.toolResultMedia.includes("image"),
    streaming: probe.streams,
    "output-cap": probe.honorsMaxOutputTokens
  }[capability];
  if (capability === "text") {
    const tested = support.assertions.some((entry) => entry.route === routeId && entry.expect === "yes" && ["tool-calls", "streaming", "output-cap"].includes(entry.capability));
    if (!probe.supports.includes("text")) return "no";
    return tested ? "yes" : "partial — declared, no replay test";
  }
  if (assertions.length > 1) throw new Error(`${SUPPORT_FILE}: ${routeId} has ${assertions.length} ${capability} assertions`);
  const [assertion] = assertions;
  if (assertion === undefined) {
    if (declared === true) return "partial — declared, no replay test";
    if (declared === false) return "no";
    return "—";
  }
  if (assertion.expect === "yes" && declared === false) {
    throw new Error(`${SUPPORT_FILE}: ${routeId} ${capability} is tested yes, but the provider does not declare it`);
  }
  if (assertion.expect === "no" && declared === true && capability !== "file-input") {
    throw new Error(`${SUPPORT_FILE}: ${routeId} ${capability} is tested no, but the provider declares it`);
  }
  return assertion.note ? `${assertion.expect} — ${assertion.note}` : assertion.expect;
}

function primaryRoutes(support, ids) {
  const routes = ids === undefined
    ? support.routes.filter((route) => route.aliasOf === undefined)
    : ids.map((id) => {
        const route = support.routes.find((candidate) => candidate.id === id);
        if (route === undefined) throw new Error(`provider-matrix region names route '${id}', which ${SUPPORT_FILE} does not have`);
        return route;
      });
  return routes;
}

function renderRoutes(support, probes, page) {
  const rows = primaryRoutes(support).map((route) => {
    const probe = probes.get(route.id);
    const link = linkOf(route, page);
    const label = labelOf(support, route);
    const key = probe.keyVar !== null
      ? `${code(probe.keyVar)} as ${code(probe.bearer ? "authorization: Bearer" : probe.keyHeader)}`
      : probe.keySource === "apiKey"
        ? `${code("apiKey")} option as ${code(probe.bearer ? "authorization: Bearer" : probe.keyHeader)}`
        : probe.keySource === "token"
          ? `access token as ${code("authorization: Bearer")}`
          : "none";
    return [link ? `[${label}](${link})` : label, code(probe.className), probe.wire, probe.url ? code(probe.url) : "—", key];
  });
  return table(["Route", "Provider class", "Wire format", "First request goes to", "Key"], rows);
}

function renderCapabilities(support, probes, page, ids) {
  const routes = primaryRoutes(support, ids);
  const rows = routes.map((route) => {
    const probe = probes.get(route.id);
    const link = linkOf(route, page);
    const label = labelOf(support, route);
    return [
      link && ids === undefined ? `[${label}](${link})` : label,
      ...CAPABILITY_COLUMNS.map(([capability]) => capabilityCell(support, probe, route.id, capability)),
      probe.billing
    ];
  });
  return ["<!-- table: matrix -->", ...table(["Route", ...CAPABILITY_COLUMNS.map(([, title]) => title), "Billing"], rows)];
}

/** One page's own routes, capabilities down and routes across. */
function renderGlance(support, probes, ids) {
  const routes = primaryRoutes(support, ids);
  const rows = CAPABILITY_COLUMNS.map(([capability, title]) => [
    title,
    ...routes.map((route) => capabilityCell(support, probes.get(route.id), route.id, capability))
  ]);
  rows.push(["Billing", ...routes.map((route) => probes.get(route.id).billing)]);
  return ["<!-- table: matrix -->", ...table(["Capability", ...routes.map((route) => labelOf(support, route))], rows)];
}

/** Routes whose page is not named after the prefix. */
const NATIVE_ROUTE_PAGES = { "vertex-anthropic": "claude-on-vertex.md" };

/** The native-protocol prefixes, from the code: class, wire, default root and the variables read. */
function renderNativeRoutes(core, page) {
  const infos = core.NATIVE_PROTOCOL_VENDOR_INFO;
  if (!Array.isArray(infos)) throw new Error("@omega/core has no NATIVE_PROTOCOL_VENDOR_INFO; build packages/core first");
  const rows = infos.map((info) => {
    const target = path.posix.join(PAGES_DIR, NATIVE_ROUTE_PAGES[info.vendor] ?? `${info.vendor}.md`);
    if (!existsSync(path.join(REPO_ROOT, target))) throw new Error(`native route ${info.vendor} has no page: write ${target}`);
    const link = path.posix.relative(path.posix.dirname(page), target);
    const required = info.requiredEnv.map((group) => group.map(code).join(" or ")).join(" and ");
    const optional = info.optionalEnv.length > 0 ? `; also ${info.optionalEnv.map(code).join(", ")}` : "";
    return [`[${code(`${info.vendor}:`)}](${link})`, code(info.providerClass), info.wire, info.defaultBaseUrl ? code(info.defaultBaseUrl) : "from the credential", `${required}${optional}`];
  });
  return table(["Route", "Provider class", "Wire format", "Default API root", "Variables"], rows);
}

const CAPABILITY_KEYS = [
  ["temperature", "Temperature"],
  ["toolCalling", "Tool calls"],
  ["reasoning", "Reasoning"],
  ["visionInput", "Images"],
  ["fileInput", "Files"],
  ["audioInput", "Audio"],
  ["videoInput", "Video"],
  ["originalImageDetail", "`detail: original`"]
];

function renderRegistryModels(core) {
  const rows = core.BUILTIN_MODELS.map((model) => {
    const capability = (key) => model.capabilities?.[key]?.value ?? "—";
    const limit = (key) => (model.limits?.[key]?.value !== undefined ? model.limits[key].value.toLocaleString("en-US") : "—");
    const price = model.price ? `${usd(model.price.inputPerMillionUsd)} / ${usd(model.price.outputPerMillionUsd)}` : "—";
    return [code(model.id), model.providerId, ...CAPABILITY_KEYS.map(([key]) => capability(key)), limit("contextTokens"), limit("outputTokens"), price];
  });
  return ["<!-- table: matrix -->", ...table(["Model", "Provider", ...CAPABILITY_KEYS.map(([, title]) => title), "Context tokens", "Output tokens", "Price in / out"], rows)];
}

/** The settings that complete the two catalog addresses with a part to fill in, so their prefixes are probed as a user with one builds them. */
const CLI_CATALOG_PROBE_ENV = { AZURE_OPENAI_ENDPOINT: "https://probe.example", SNOWFLAKE_ACCOUNT: "probe" };

function renderCliCatalog(core) {
  const rows = [];
  for (const provider of core.BUILTIN_PROVIDERS) {
    let prefix = "no";
    try {
      core.createProviderFromModel(`${provider.id}:probe-model`, { env: CLI_CATALOG_PROBE_ENV, fetch: async () => new Response("", { status: 599 }) });
      prefix = "yes";
    } catch {
      prefix = "no";
    }
    for (const endpoint of core.BUILTIN_ENDPOINTS.filter((candidate) => candidate.providerId === provider.id)) {
      const keyVar = provider.authMethods.find((method) => method.envVar !== undefined)?.envVar;
      rows.push([
        code(`${provider.id}/${endpoint.id}`),
        provider.label,
        endpoint.transport,
        endpoint.baseUrl.startsWith("http") ? code(endpoint.baseUrl) : endpoint.baseUrl,
        endpoint.authMethods.join(", "),
        keyVar !== undefined && endpoint.authMethods.includes("api-key") ? code(keyVar) : "—",
        code(endpoint.defaultModel),
        endpoint.id === "api" ? prefix : "no"
      ]);
    }
  }
  return ["<!-- table: matrix -->", ...table(["Route", "Provider", "Wire", "Endpoint", "Credential", "Key variable", "Default model", "`vendor:` prefix in code"], rows)];
}

function renderPrices(core) {
  const rows = Object.entries(core.OMEGA_KNOWN_MODEL_PRICES).map(([id, price]) => [code(id), usd(price.inputPerMillionUsd), usd(price.outputPerMillionUsd)]);
  const regional = core.knownModelPrice("vertex:gemini-3.5-flash@europe-west4");
  if (regional) rows.push([code("vertex:gemini-3.5-flash@<region>"), usd(regional.inputPerMillionUsd), usd(regional.outputPerMillionUsd)]);
  return table(["Provider id", "Input, USD per million tokens", "Output, USD per million tokens"], rows);
}

/** What one models.dev id builds as a `<id>:` prefix: probed like a route, with no network and no real key. */
export async function probeModelsDevPrefix(core, provider) {
  // `azure:` is Omega's own Azure OpenAI route: it reads its own key variable and needs the resource endpoint.
  const azure = provider.id === "azure";
  const keyNames = [...new Set([...provider.keyEnv, ...Object.values(core.BUILTIN_API_KEY_ENV), "GOOGLE_API_KEY", ...(azure ? [core.AZURE_OPENAI_API_KEY_ENV] : [])])];
  const env = Object.fromEntries(keyNames.map((name) => [name, `probe-${name}`]));
  for (const name of provider.urlEnv) env[name] = `<${name}>`;
  if (azure) env[core.AZURE_OPENAI_ENDPOINT_ENV] = "https://my-resource.openai.azure.com";
  const { seen, fetchImpl } = recorder();
  // `retry: false` keeps the route's own provider class (the retry wrapper is a plain object).
  const built = core.createProviderFromModel(`${provider.id}:probe-model`, { env, fetch: fetchImpl, retry: false });
  try {
    await built.generate({ messages: [{ role: "user", content: "probe" }] });
  } catch {
    // the recorder answers 599 on purpose
  }
  const request = seen[0];
  let keyVar = null;
  let keyHeader = null;
  for (const [header, value] of Object.entries(request?.headers ?? {})) {
    const name = keyNames.find((candidate) => value === `probe-${candidate}` || value === `Bearer probe-${candidate}`);
    if (name !== undefined) {
      keyVar = name;
      keyHeader = header;
    }
  }
  const className = built.constructor?.name ?? "Object";
  return { className, wire: WIRES[className] ?? className, url: request ? request.url.replace(/\?.*$/, "") : null, keyVar, keyHeader };
}

/** Every models.dev id `createProviderFromModel` builds, with where its first request goes. */
async function renderModelsDevRoutes(core) {
  const routes = new Map(core.modelsDevPrefixRoutes().map((entry) => [entry.id, entry]));
  // Catalog ids Omega routes through a native provider of its own (Cohere, SAP AI Core, watsonx): no
  // OpenAI-style probe applies, so the row comes from the native route's own record.
  const native = new Map((core.NATIVE_PROTOCOL_VENDOR_INFO ?? []).map((info) => [info.vendor, info]));
  const rows = [];
  for (const provider of core.MODELS_DEV_PROVIDERS) {
    const route = routes.get(provider.id);
    if (route.route !== "omega" && route.route !== "models.dev") continue;
    const nativeInfo = native.get(provider.id);
    if (nativeInfo !== undefined) {
      const key = nativeInfo.requiredEnv.map((group) => group.map(code).join(" or ")).join(" and ");
      rows.push([code(`${provider.id}:`), provider.name, nativeInfo.wire, "—", key, `Omega's native \`${provider.id}:\` route ([page](${provider.id}.md))`]);
      continue;
    }
    const probe = await probeModelsDevPrefix(core, provider);
    const resolved = core.modelsDevRoute(provider);
    const from = route.route === "omega"
      ? `Omega's \`${provider.id}:\` route`
      : resolved.baseUrlFrom === "omega" ? "Omega's endpoint table" : "models.dev";
    if (route.route === "models.dev" && probe.keyVar !== resolved.keyEnv[0]) {
      throw new Error(`models.dev ${provider.id}: the key went out from ${probe.keyVar}, but the route's first key variable is ${resolved.keyEnv[0]}`);
    }
    const names = route.route === "models.dev" ? resolved.keyEnv : probe.keyVar !== null ? [probe.keyVar] : [];
    const header = code(probe.keyHeader === "authorization" ? "authorization: Bearer" : probe.keyHeader);
    const key = probe.keyVar !== null ? `${names.map(code).join(", then ")} as ${header}` : "none";
    const url = probe.url === null ? null : provider.id === "azure" ? displayUrl(probe.url).replace("/deployments/probe-model/", "/deployments/<deployment>/") : probe.url;
    rows.push([code(`${provider.id}:`), provider.name, probe.wire, url ? code(url) : "—", key, from]);
  }
  return ["<!-- table: matrix -->", ...table(["Prefix", "Provider", "Wire format", "First request goes to", "Key", "Base URL from"], rows)];
}

/** A list price in US dollars: two decimals, or as many as the vendor prints (`$0.125`, `$0.0275`, `$0.08333`). */
function listUsd(value) {
  const cents = value.toFixed(2);
  return Number(cents) === value ? `$${cents}` : `$${Number(value.toFixed(6))}`;
}

/** Every vendor list price, with its ids, rates, the page it was read from and the date. */
function renderListPrices(core) {
  const optional = (value) => (value === undefined ? "—" : listUsd(value));
  const rows = core.OMEGA_MODEL_LIST_PRICES.map((listed) => [
    listed.ids.map(code).join(", "),
    listUsd(listed.price.inputPerMillionUsd),
    optional(listed.price.cacheReadPerMillionUsd),
    optional(listed.price.cacheWritePerMillionUsd),
    listUsd(listed.price.outputPerMillionUsd),
    `[${listed.source.vendor}](${listed.source.url}), read ${listed.source.accessed}`,
    listed.builtIn ? "yes" : "no"
  ]);
  return table(["Provider ids", "Input", "Cached input", "Cache write", "Output", "Price page", "Built in"], rows);
}

/** The models.dev ids `createProviderFromModel` does not build, and why. */
function renderModelsDevRefused(core) {
  const byId = new Map(core.MODELS_DEV_PROVIDERS.map((provider) => [provider.id, provider]));
  const rows = core.modelsDevPrefixRoutes()
    .filter((entry) => entry.route === "none" || entry.route === "reserved")
    .map((entry) => {
      const provider = byId.get(entry.id);
      return [code(`${entry.id}:`), provider.name, provider.npm ? code(provider.npm) : "—", entry.route === "reserved" ? `Reserved: ${entry.reason}` : entry.reason];
    });
  return ["<!-- table: matrix -->", ...table(["Prefix", "Provider", "models.dev package", "Why there is no route"], rows)];
}

/** The body of one region, as lines. */
export function renderRegion(context, kind, args, page) {
  const { core, support, probes } = context;
  switch (kind) {
    case "routes": return renderRoutes(support, probes, page);
    case "native-routes": return renderNativeRoutes(core, page);
    case "capabilities": return renderCapabilities(support, probes, page, args.length > 0 ? args : undefined);
    case "glance": return renderGlance(support, probes, args);
    case "registry-models": return renderRegistryModels(core);
    case "cli-catalog": return renderCliCatalog(core);
    case "prices": return renderPrices(core);
    case "list-prices": return renderListPrices(core);
    case "models-dev-routes": return context.modelsDevRoutes;
    case "models-dev-refused": return renderModelsDevRefused(core);
    default: throw new Error(`${page}: unknown provider-matrix region '${kind}'`);
  }
}

/** A page's text with every region refilled. Throws on an unclosed or nested region. */
export function fillPage(context, page, text) {
  const lines = text.split("\n");
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const open = REGION.exec(lines[index]);
    if (!open) {
      if (REGION_END.test(lines[index])) throw new Error(`${page}:${index + 1}: <!-- /provider-matrix --> closes nothing`);
      out.push(lines[index]);
      continue;
    }
    let end = index + 1;
    while (end < lines.length && !REGION_END.test(lines[end])) {
      if (REGION.test(lines[end])) throw new Error(`${page}:${end + 1}: a provider-matrix region opens inside another`);
      end += 1;
    }
    if (end >= lines.length) throw new Error(`${page}:${index + 1}: provider-matrix region is not closed`);
    const args = open[2].trim().split(/\s+/).filter(Boolean);
    out.push(lines[index], "", ...renderRegion(context, open[1], args, page), "", lines[end]);
    index = end;
  }
  return out.join("\n");
}

/** Pages under PAGES_DIR that hold at least one region. */
export function regionPages(root = REPO_ROOT) {
  const dir = path.join(root, PAGES_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => path.posix.join(PAGES_DIR, name))
    .filter((page) => readFileSync(path.join(root, page), "utf8").split("\n").some((line) => REGION.test(line)))
    .sort();
}

export async function buildContext(root = REPO_ROOT) {
  const core = await import("@omega/core");
  const support = readSupport(root);
  const probes = await probeAll(core, support);
  const modelsDevRoutes = await renderModelsDevRoutes(core);
  return { core, support, probes, modelsDevRoutes };
}

export async function main(argv) {
  let check = false;
  let paths;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--check") check = true;
    else if (argv[index] === "--paths") paths = (argv[++index] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
    else {
      process.stderr.write(`unknown argument: ${argv[index]}\nusage: node scripts/docs/generators/provider-matrix.mjs [--check] [--paths a.md,b.md]\n`);
      return 2;
    }
  }
  let context;
  try {
    context = await buildContext();
  } catch (error) {
    process.stderr.write(`provider-matrix: ${error.message}\n`);
    return 2;
  }
  const pages = paths ?? regionPages();
  const stale = [];
  for (const page of pages) {
    const file = path.join(REPO_ROOT, page);
    if (!existsSync(file)) {
      process.stderr.write(`provider-matrix: ${page} does not exist\n`);
      return 2;
    }
    const before = readFileSync(file, "utf8");
    let after;
    try {
      after = fillPage(context, page, before);
    } catch (error) {
      process.stderr.write(`provider-matrix: ${error.message}\n`);
      return 2;
    }
    if (after === before) continue;
    if (check) stale.push(page);
    else {
      writeFileSync(file, after);
      process.stdout.write(`provider-matrix: wrote ${page}\n`);
    }
  }
  if (stale.length > 0) {
    process.stderr.write(`provider-matrix: stale, run node scripts/docs/generators/provider-matrix.mjs:\n${stale.map((page) => `  ${page}`).join("\n")}\n`);
    return 1;
  }
  if (check) process.stdout.write(`provider-matrix: ${pages.length} page(s) current\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
