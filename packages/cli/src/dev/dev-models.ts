// The models line of `omega dev` (STUDIO-10X §6.1, line 3): one concern, pure. Which `vendor:model` specs the
// project's agents are written for, and whether a credential for each was found. Names-only callers keep
// their portable credential hints. With the effective env and project, registered providers take precedence
// over Core's default route; opaque project apps stay unknown. No credential value is printed and no request
// is made to a provider or catalogue. A model with no vendor prefix
// (a function or test model) needs no key and is not listed.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describeModelRoute, VERTEX_CREDENTIAL_ENV_KEYS } from "@omega/core";
import type { StudioProject } from "@omega/studio";

/** The variables a vendor's key is read from, by vendor prefix; a vendor here with none needs no key (it is local). */
export const VENDOR_CREDENTIALS: Readonly<Record<string, { readonly name: string; readonly variables: readonly string[] }>> = {
  vertex: { name: "Vertex", variables: VERTEX_CREDENTIAL_ENV_KEYS },
  google: { name: "Google", variables: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  gemini: { name: "Google", variables: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  openai: { name: "OpenAI", variables: ["OPENAI_API_KEY"] },
  anthropic: { name: "Anthropic", variables: ["ANTHROPIC_API_KEY"] },
  claude: { name: "Anthropic", variables: ["ANTHROPIC_API_KEY"] },
  groq: { name: "Groq", variables: ["GROQ_API_KEY"] },
  mistral: { name: "Mistral", variables: ["MISTRAL_API_KEY"] },
  openrouter: { name: "OpenRouter", variables: ["OPENROUTER_API_KEY"] },
  xai: { name: "xAI", variables: ["XAI_API_KEY"] },
  grok: { name: "xAI", variables: ["XAI_API_KEY"] },
  deepseek: { name: "DeepSeek", variables: ["DEEPSEEK_API_KEY"] },
  ollama: { name: "Ollama", variables: [] }
};

export interface ProjectModel {
  /** The spec as the agent names it: "vertex:gemini-3.5-flash". */
  readonly spec: string;
  /** The vendor model name, or the gateway's wire model id when that route is known. */
  readonly model: string;
  /** "Vertex" (or the prefix itself for a vendor this list does not know). */
  readonly vendor: string;
  /** Whether a credential was found: true, false, or null when the route/admission is not established. */
  readonly ready: boolean | null;
  /** The variables that would hold its credential, by name. */
  readonly variables: readonly string[];
  /** A value-free route qualification; absent for the original names-only/direct hints. */
  readonly routeDetail?: string;
}

/** Every distinct `vendor:model` spec the project's loaded agents name, in project order. */
export function projectModelSpecs(project: Pick<StudioProject, "entries">): string[] {
  const specs: string[] = [];
  for (const entry of project.entries) {
    const body = entry.body;
    if (body === undefined) continue;
    const named = [...body.agents.map((agent) => agent.model), ...(body.agent === undefined ? [] : [body.agent.model])];
    for (const node of body.workflow?.nodes ?? []) {
      const inline = (node.config as { agent?: { model?: unknown } } | undefined)?.agent?.model;
      if (typeof inline === "string") named.push(inline);
    }
    for (const spec of named) if (spec.includes(":") && !specs.includes(spec)) specs.push(spec);
  }
  return specs;
}

/**
 * Each spec with its credential hint. Without `env`, preserve the names-only result exactly: declared
 * variable names cannot prove a gateway key or endpoint. With the effective env and project, check its
 * providers before Core's default descriptor. Without project context, retain the original factory hint.
 * Never duplicate the one-key decision. Catalogue admission is checked only when the model runs.
 */
export function projectModels(
  specs: readonly string[], setNames: ReadonlySet<string>, env?: Readonly<Record<string, string | undefined>>,
  project?: Pick<StudioProject, "entries">
): ProjectModel[] {
  return specs.map((spec) => {
    const at = spec.indexOf(":");
    const prefix = spec.slice(0, at).toLowerCase();
    const model = spec.slice(at + 1);
    const known = VENDOR_CREDENTIALS[prefix];
    if (env !== undefined) {
      const provider = project === undefined ? undefined : projectProviderState(spec, project);
      if (provider !== undefined) return {
        spec, model, vendor: provider === "registered" ? "project provider" : "project-defined route",
        ready: null, variables: [],
        routeDetail: provider === "registered" ? "route and credentials are project-defined"
          : "provider, credentials and billing not established here"
      };
      try {
        const route = describeModelRoute(spec, { env });
        if (route.billing !== undefined) {
          return {
            spec, model: route.model, vendor: "Future AGI gateway",
            ready: route.catalogueRequired === true ? null : true,
            variables: route.requiredEnv.flat(),
            routeDetail: [route.billing, ...route.requiredEnv.map((group) => group.join(" or ")),
              ...(route.requestUrl === undefined ? [] : [route.requestUrl]),
              ...(route.catalogueRequired === true ? ["catalogue admission checked when run"] : [])].join("; ")
          };
        }
      } catch {
        // Never turn a factory refusal into a successful direct-route claim, or print an error's values.
        return { spec, model, vendor: known?.name ?? prefix, ready: null, variables: [],
          routeDetail: "route unavailable; check model and gateway configuration" };
      }
    }
    if (known === undefined) return { spec, model, vendor: prefix, ready: null, variables: [] };
    const ready = known.variables.length === 0 || known.variables.some((name) => setNames.has(name));
    return { spec, model, vendor: known.name, ready, variables: known.variables };
  });
}

type ProjectProviderState = "registered" | "unknown" | undefined;
type ProjectProviderRegistry = { readonly has?: (id: string) => boolean; readonly get?: (id: string) => unknown };
type ProjectProviderApp = {
  readonly providers?: ProjectProviderRegistry;
  readonly runtime?: { readonly providers?: ProjectProviderRegistry };
};

/**
 * Only entries naming this spec can supply its provider. Specs are deduplicated, so any matching
 * registration prevents a project-wide fallback claim. Inspect membership, never provider values.
 * Remote worker apps expose no registries: absence of that visibility is not absence of a provider.
 */
function projectProviderState(spec: string, project: Pick<StudioProject, "entries">): ProjectProviderState {
  let state: ProjectProviderState;
  for (const entry of project.entries) {
    if (!projectModelSpecs({ entries: [entry] }).includes(spec)) continue;
    try {
      const fixture = entry.body?.fixture;
      const app = fixture?.app as ProjectProviderApp | undefined;
      const providers = app?.providers;
      const own = registryProviderState(providers, spec);
      if (own === "registered") return own;
      if (own === "unknown") { state = "unknown"; continue; }
      const runtime = app === undefined ? fixture?.runnerOptions?.runtime : app.runtime;
      const runtimeProviders = runtime?.providers;
      const inherited = registryProviderState(runtimeProviders, spec);
      if (inherited === "registered") return inherited;
      if (inherited === "unknown" || ((app !== undefined || runtime !== undefined)
        && providers === undefined && runtimeProviders === undefined)) state = "unknown";
    } catch {
      // A project lookup may fail; do not print its error or replace it with a factory route claim.
      state = "unknown";
    }
  }
  return state;
}

function registryProviderState(registry: ProjectProviderRegistry | undefined, spec: string): ProjectProviderState {
  if (registry === undefined) return undefined;
  if (typeof registry?.has !== "function" || typeof registry.get !== "function") return "unknown";
  return registry.has(spec) ? "registered" : undefined;
}

/** The names of variables set (non-empty) in `env`, plus the names the project's env declares. */
export function credentialNames(env: Readonly<Record<string, string | undefined>>, declared: readonly string[] = []): Set<string> {
  return new Set([...Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== "").map(([name]) => name), ...declared]);
}

/** True when a project's loaded agents use only the built-in offline `echo` stub model. */
export function projectUsesEcho(project: Pick<StudioProject, "entries">): boolean {
  let sawEcho = false;
  for (const entry of project.entries) {
    const body = entry.body;
    if (body === undefined) continue;
    const named = [...body.agents.map((agent) => agent.model), ...(body.agent === undefined ? [] : [body.agent.model])];
    for (const node of body.workflow?.nodes ?? []) {
      const inline = (node.config as { agent?: { model?: unknown } } | undefined)?.agent?.model;
      if (typeof inline === "string") named.push(inline);
    }
    for (const model of named) {
      if (model.includes(":")) return false;
      if (model.trim().toLowerCase() === "echo") sawEcho = true;
    }
  }
  return sawEcho;
}

/**
 * Line 3's first half: the models that can run ("Models: gemini-3.5-flash (Vertex)"), or what is missing and what
 * happens then. `asks` is true when this Studio asks for a key in the page (the `model-keys` capability).
 */
export function modelsLine(models: readonly ProjectModel[], asks: boolean, usesEcho = false): string {
  if (models.length === 0) {
    return usesEcho
      ? "Models: echo (offline stub — repeats your message); connect a real model in Studio or run omega login <vendor>"
      : "Models: none needed";
  }
  const label = (item: ProjectModel) => `${item.model} (${item.vendor}${item.routeDetail === undefined ? "" : `; ${item.routeDetail}`})`;
  const ready = models.filter((item) => item.ready !== false);
  const missing = models.filter((item) => item.ready === false);
  if (missing.length === 0) return `Models: ${ready.map(label).join(", ")}`;
  const then = asks ? "Studio will ask for one when you run an agent" : `set ${missingVariables(missing)} to run the agents that use ${missing.length === 1 ? "it" : "them"}`;
  if (ready.length === 0) return `Models: none found for ${missing.map(label).join(", ")}; ${then}`;
  return `Models: ${ready.map(label).join(", ")}; none found for ${missing.map(label).join(", ")}, ${then}`;
}

function missingVariables(missing: readonly ProjectModel[]): string {
  const names = [...new Set(missing.map((item) => item.variables.at(-1) ?? item.variables[0]).filter((name): name is string => name !== undefined))];
  return names.join(" or ");
}

/**
 * The names (never the values) of the variables a project's omega.studio.json `env` declares: a map's keys, or the
 * names in the dotenv file it points to. Studio applies that env in its worker, so those count as set. Anything
 * unreadable declares nothing (the worker then says what is wrong with it).
 */
export function declaredEnvNames(root: string): string[] {
  let manifest: unknown;
  try { manifest = JSON.parse(readFileSync(path.join(root, "omega.studio.json"), "utf8")); } catch { return []; }
  if (typeof manifest !== "object" || manifest === null) return [];
  const sources = [(manifest as { env?: unknown }).env];
  const entries = (manifest as { entries?: unknown }).entries;
  if (Array.isArray(entries)) for (const entry of entries) sources.push((entry as { env?: unknown } | null)?.env);
  const names: string[] = [];
  for (const source of sources) {
    if (typeof source === "string") {
      let text = "";
      try { text = readFileSync(path.resolve(root, source), "utf8"); } catch { continue; }
      for (const line of splitLiteral(regExpReplace(text, /\r\n/g, "\n"), "\n")) {
        const match = regExpExec(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\S/, line);
        if (match !== null) names.push(match[1]!);
      }
    } else if (typeof source === "object" && source !== null && !Array.isArray(source)) {
      names.push(...Object.entries(source as Record<string, unknown>).filter(([, value]) => typeof value === "string" && value.trim() !== "").map(([name]) => name));
    }
  }
  return names;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpExec, regExpReplace, splitLiteral } from "../own-fields.js";
