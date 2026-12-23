export type CustomProviderKind = "anthropic" | "openai-compatible";

export type CustomProviderTokenParameter = "max_tokens" | "max_completion_tokens" | "max_output_tokens";
export type CustomProviderReasoningField = "reasoning_effort" | "reasoning" | "none";

/** Request-shaping facts for an endpoint that is compatible in name, but stricter in practice. */
export interface CustomProviderCapabilities {
  readonly temperature?: boolean;
  readonly tokenParameter?: CustomProviderTokenParameter;
  readonly toolChoice?: boolean;
  readonly strictTools?: boolean | null;
  readonly reasoningField?: CustomProviderReasoningField;
}

export interface CustomProviderDef {
  readonly id: string;
  readonly label: string;
  readonly kind: CustomProviderKind;
  readonly baseUrl?: string;
  /** The environment variable holding the key; `""` when the key is stored ({@link credentialRef}) or the endpoint is keyless. */
  readonly apiKeyEnv: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly capabilities?: CustomProviderCapabilities;
  /** A provider from the model registry overlay (~/.omega/models.json) whose key is a stored account in the secret store. */
  readonly credentialRef?: string;
  /** A provider from the model registry overlay that sends no key (a local server). */
  readonly keyless?: true;
  /** Extra request headers from the model registry overlay; `{ env }` values are read from the environment at use. */
  readonly headers?: Readonly<Record<string, string | { readonly env: string }>>;
  /** `models.json` for a provider from the model registry overlay; absent for one from providers.json. */
  readonly source?: "models.json";
}
