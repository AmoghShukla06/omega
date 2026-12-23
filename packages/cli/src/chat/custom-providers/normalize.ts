import type {
  CustomProviderCapabilities,
  CustomProviderDef,
  CustomProviderKind,
  CustomProviderReasoningField,
  CustomProviderTokenParameter,
} from "./types.js";

const VALID_KINDS: ReadonlySet<string> = new Set<CustomProviderKind>(["anthropic", "openai-compatible"]);
const VALID_TOKEN_PARAMETERS: ReadonlySet<string> = new Set<CustomProviderTokenParameter>(["max_tokens", "max_completion_tokens", "max_output_tokens"]);
const VALID_REASONING_FIELDS: ReadonlySet<string> = new Set<CustomProviderReasoningField>(["reasoning_effort", "reasoning", "none"]);

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function normalizeCapabilities(raw: unknown): CustomProviderCapabilities | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const temperature = r.temperature;
  const tokenParameter = r.tokenParameter;
  const toolChoice = r.toolChoice;
  const strictTools = r.strictTools;
  const reasoningField = r.reasoningField;
  if (temperature !== undefined && typeof temperature !== "boolean") return null;
  if (tokenParameter !== undefined && (typeof tokenParameter !== "string" || !VALID_TOKEN_PARAMETERS.has(tokenParameter))) return null;
  if (toolChoice !== undefined && typeof toolChoice !== "boolean") return null;
  if (strictTools !== undefined && strictTools !== null && typeof strictTools !== "boolean") return null;
  if (reasoningField !== undefined && (typeof reasoningField !== "string" || !VALID_REASONING_FIELDS.has(reasoningField))) return null;
  return {
    ...(temperature !== undefined ? { temperature } : {}),
    ...(tokenParameter !== undefined ? { tokenParameter: tokenParameter as CustomProviderTokenParameter } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(strictTools !== undefined ? { strictTools } : {}),
    ...(reasoningField !== undefined ? { reasoningField: reasoningField as CustomProviderReasoningField } : {}),
  };
}

export function normalizeCustomProvider(raw: unknown, reservedIds: ReadonlySet<string>): CustomProviderDef | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const id = nonEmptyString(r.id) ? r.id.trim() : "";
  if (id === "" || reservedIds.has(id.toLowerCase())) {
    return null;
  }
  const kind = nonEmptyString(r.kind) ? r.kind.trim() : "";
  if (!VALID_KINDS.has(kind)) {
    return null;
  }
  if (!nonEmptyString(r.apiKeyEnv) || !nonEmptyString(r.defaultModel)) {
    return null;
  }
  const baseUrl = nonEmptyString(r.baseUrl) ? r.baseUrl.trim() : undefined;
  if (kind === "openai-compatible" && baseUrl === undefined) {
    return null;
  }
  const capabilities = normalizeCapabilities(r.capabilities);
  if (capabilities === null) return null;
  const models = Array.isArray(r.models) ? r.models.filter(nonEmptyString).map((m) => m.trim()) : [];
  return {
    id,
    label: nonEmptyString(r.label) ? r.label.trim() : id,
    kind: kind as CustomProviderKind,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    apiKeyEnv: r.apiKeyEnv.trim(),
    defaultModel: r.defaultModel.trim(),
    models: models.length > 0 ? models : [r.defaultModel.trim()],
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
}
