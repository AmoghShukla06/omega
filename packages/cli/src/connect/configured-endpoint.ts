/**
 * configured-endpoint.ts — the address of a vendor whose catalog address has a part only the user knows.
 *
 * `https://{resource}.openai.azure.com` and `https://${SNOWFLAKE_ACCOUNT}.snowflakecomputing.com/…` name no host until the
 * Azure resource or the Snowflake account is filled in. `--backend <vendor>` (connect/backend.ts) and
 * `--model <vendor>/<model>` (providers/resolve-selection.ts) both read it here, so they reach the same host with the same
 * settings. Each function throws, naming what to set, instead of returning an address with an unfilled part.
 */
import {
  createAzureOpenAIProvider,
  type AzureOpenAIProviderOptions,
  type ModelProvider,
} from "@omega/core";
import { AZURE_RESOURCE_PATTERN } from "./azure-cli.js";
import { normalizeSnowflakeAccount } from "./providers.js";

/** Whether `baseUrl` still holds a `{name}` or `${NAME}` part, so it names no host a request may go to. */
export function hasUnfilledPart(baseUrl: string | undefined): boolean {
  return baseUrl?.includes("{") === true;
}

/** The time limits and `fetch` a caller gives a provider. */
interface AzureCallOptions {
  readonly totalTimeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly fetch?: typeof fetch;
}

/**
 * Everything but the credential of an Azure OpenAI provider for the deployment `model`: its
 * {@link azureOpenAIEndpoint}, and `AZURE_OPENAI_API_VERSION` when it is set.
 */
export function azureOpenAIOptions(
  model: string,
  env: NodeJS.ProcessEnv,
  storedResourceName: string | undefined,
  options: AzureCallOptions,
): AzureCallOptions &
  Pick<AzureOpenAIProviderOptions, "id" | "endpoint" | "deployment" | "apiVersion"> {
  const apiVersion = env.AZURE_OPENAI_API_VERSION?.trim();
  return {
    id: model,
    endpoint: azureOpenAIEndpoint(env, storedResourceName),
    deployment: model,
    ...(apiVersion !== undefined && apiVersion.length > 0 ? { apiVersion } : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.firstByteTimeoutMs !== undefined
      ? { firstByteTimeoutMs: options.firstByteTimeoutMs }
      : {}),
    ...(options.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs }
      : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  };
}

/** The Azure OpenAI provider for the deployment `model` with an API key, sent as `api-key` to the configured endpoint only. */
export function azureApiKeyProvider(
  model: string,
  env: NodeJS.ProcessEnv,
  storedResourceName: string | undefined,
  options: AzureCallOptions & Pick<AzureOpenAIProviderOptions, "reasoningEffort">,
  apiKey: string,
): ModelProvider {
  return createAzureOpenAIProvider({
    ...azureOpenAIOptions(model, env, storedResourceName, options),
    apiKey,
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
  });
}

/**
 * The Azure OpenAI endpoint: `AZURE_OPENAI_ENDPOINT`, else the resource stored with the credential, else
 * `AZURE_OPENAI_RESOURCE` or `AZURE_OPENAI_RESOURCE_NAME`.
 */
export function azureOpenAIEndpoint(
  env: NodeJS.ProcessEnv,
  storedResourceName: string | undefined,
): string {
  const endpoint = env.AZURE_OPENAI_ENDPOINT?.trim();
  if (endpoint) return endpoint;
  const resource =
    storedResourceName?.trim() ||
    env.AZURE_OPENAI_RESOURCE?.trim() ||
    env.AZURE_OPENAI_RESOURCE_NAME?.trim();
  if (!resource) {
    throw new Error(
      "Azure OpenAI needs AZURE_OPENAI_ENDPOINT or AZURE_OPENAI_RESOURCE (the resource name).",
    );
  }
  if (!AZURE_RESOURCE_PATTERN.test(resource)) {
    throw new Error(
      `Invalid Azure OpenAI resource name "${resource}": must contain only letters, digits, and hyphens.`,
    );
  }
  return `https://${resource}.openai.azure.com`;
}

/** `template` with the Snowflake account filled in: the one stored with the credential, else `SNOWFLAKE_ACCOUNT`. */
export function snowflakeBaseUrl(
  template: string,
  env: NodeJS.ProcessEnv,
  storedAccount: string | undefined,
): string {
  const account = storedAccount?.trim() || env["SNOWFLAKE_ACCOUNT"]?.trim();
  if (!account)
    throw new Error("Snowflake Cortex needs SNOWFLAKE_ACCOUNT (the account identifier).");
  return template.replace("${SNOWFLAKE_ACCOUNT}", normalizeSnowflakeAccount(account));
}
