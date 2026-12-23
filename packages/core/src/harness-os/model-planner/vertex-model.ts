/**
 * The house-model adapter for the {@link PlannerModel} port: Gemini 3.5 Flash on the Vertex provider,
 * called SINGLE-SHOT (one prompt → one text). It builds {@link createVertexGeminiProvider} from SA / env
 * options (never a hardcoded path) and issues one `provider.generate` with an explicit system+user
 * message pair — the OpenAI-compat Vertex body maps `request.messages` verbatim and ignores
 * `agent.instructions`, so the system prompt MUST ride as a `role:"system"` message. No tools are sent:
 * the Gemini 3.x tool path 400s on replayed turns lacking a `thought_signature`, and planning needs none.
 *
 * Gemini 3.5 Flash is the primary and default model. A Claude-key path (or any other family) is a
 * configurable fallback SEAM: pass a `providerFactory` or your own {@link PlannerModel}. This adapter
 * only wires the house Gemini path.
 */

import { readFileSync } from "node:fs";

import { carryProviderRequestMask, maskModelRequestForProvider } from "../../provider-secret-mask.js";
import { createVertexGeminiProvider, type ServiceAccount } from "../../vertex-auth.js";
import type { ContentPart, ModelProvider, ModelRequest } from "../../types.js";
import type { PlannerModel, PlannerModelReply, PlannerPrompt, PlannerUsage } from "./types.js";

/** Options for {@link createVertexPlannerModel}. SA + project resolve from options or env (never hardcoded). */
export interface VertexPlannerModelOptions {
  /** An already-parsed service account. Takes precedence over `serviceAccountPath`. */
  readonly serviceAccount?: ServiceAccount;
  /** Path to the SA JSON. Falls back to OMEGA_VERTEX_CREDS / OMEGA_VERTEX_SA / GOOGLE_APPLICATION_CREDENTIALS. */
  readonly serviceAccountPath?: string;
  /** GCP project. Falls back to GOOGLE_CLOUD_PROJECT or the SA's own `project_id`. */
  readonly project?: string;
  /** Vertex location. Default "global" (where Gemini 3.x lives). */
  readonly location?: string;
  /** Model id. Default "gemini-3.5-flash". */
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly fetch?: typeof fetch;
  readonly id?: string;
  /** Test seam: build the provider (default {@link createVertexGeminiProvider}). */
  readonly providerFactory?: (options: {
    serviceAccount: ServiceAccount;
    project: string;
    location: string;
    model: string;
  }) => ModelProvider;
  readonly env?: NodeJS.ProcessEnv;
}

/** Build a {@link PlannerModel} backed by the house Vertex Gemini provider. Throws if creds can't resolve. */
export function createVertexPlannerModel(options: VertexPlannerModelOptions = {}): PlannerModel {
  const env = options.env ?? process.env;
  const serviceAccount = options.serviceAccount ?? loadServiceAccount(resolveSaPath(options, env));
  if (serviceAccount === undefined) {
    throw new Error(
      "createVertexPlannerModel: no service account (set serviceAccount, serviceAccountPath, OMEGA_VERTEX_CREDS, or GOOGLE_APPLICATION_CREDENTIALS)."
    );
  }
  const project = options.project ?? env.GOOGLE_CLOUD_PROJECT ?? (serviceAccount as ServiceAccountFile).project_id;
  if (project === undefined || project.length === 0) {
    throw new Error("createVertexPlannerModel: no GCP project (set project or GOOGLE_CLOUD_PROJECT).");
  }
  const location = options.location ?? (env.GOOGLE_CLOUD_LOCATION?.trim() || "global");
  const model = options.model ?? "gemini-3.5-flash";
  const factory = options.providerFactory ?? ((o) => createVertexGeminiProvider({
    ...o,
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  }));
  const provider = factory({ serviceAccount, project, location, model });
  const id = options.id ?? provider.id;

  return {
    id,
    async generate(prompt: PlannerPrompt, callOptions?: { readonly signal?: AbortSignal }): Promise<PlannerModelReply> {
      const request: ModelRequest = {
        agent: { id: "omega-model-planner", name: "OmegaModelPlanner", instructions: prompt.system, model: provider.id },
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user }
        ],
        tools: [],
        modalities: ["text"],
        temperature: 0,
        ...(callOptions?.signal !== undefined ? { signal: callOptions.signal } : {})
      };
      const masked = maskModelRequestForProvider(request);
      const maskedSystem = typeof masked.messages[0]?.content === "string" ? masked.messages[0].content : prompt.system;
      const safeRequest: ModelRequest = maskedSystem === masked.agent.instructions
        ? masked
        : carryProviderRequestMask(masked, { ...masked, agent: { ...masked.agent, instructions: maskedSystem } });
      const response = await provider.generate(safeRequest);
      const text = extractText(response.content);
      const usage = mapUsage(response.usage);
      return { text, ...(usage !== undefined ? { usage } : {}) };
    }
  };
}

/** ServiceAccount carries an optional project_id on the wire (used as a project fallback). */
type ServiceAccountFile = ServiceAccount & { readonly project_id?: string };

function resolveSaPath(options: VertexPlannerModelOptions, env: NodeJS.ProcessEnv): string | undefined {
  return options.serviceAccountPath ?? env.OMEGA_VERTEX_CREDS ?? env.OMEGA_VERTEX_SA ?? env.GOOGLE_APPLICATION_CREDENTIALS;
}

function loadServiceAccount(path: string | undefined): ServiceAccountFile | undefined {
  if (path === undefined || path.length === 0) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ServiceAccountFile;
  } catch {
    return undefined;
  }
}

function extractText(content: string | readonly ContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

function mapUsage(
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
  } | undefined
): PlannerUsage | undefined {
  if (usage === undefined) return undefined;
  // Reasoning tokens are billed, so a component-derived total must include them; a reported
  // totalTokens already does.
  const tokens = usage.totalTokens ?? sumTokens(usage.inputTokens, usage.outputTokens, usage.reasoningTokens);
  return tokens !== undefined ? { tokens } : undefined;
}

function sumTokens(...values: readonly (number | undefined)[]): number | undefined {
  if (values.every((value) => value === undefined)) return undefined;
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}
