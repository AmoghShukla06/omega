import { loadCustomProviders } from "./custom-providers/load.js";

/** The non-secret location evidence available for the route serving the current model. */
export type ChatProcessingLocationSource =
  "configured-region" | "endpoint-host" | "provider-default";

export interface ChatProcessingLocation {
  readonly source: ChatProcessingLocationSource;
  /** Human-readable value suitable for `/status`, `/model`, and `/privacy`. */
  readonly label: string;
  readonly provider: string;
  readonly region?: string;
  /** Host only; credentials, paths, and query strings are deliberately omitted. */
  readonly endpointHost?: string;
}

export interface ChatProcessingLocationInput {
  readonly backend: string | undefined;
  readonly provider: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolve the location disclosure without making a request or reading credentials.
 *
 * A provider-specific region is stronger evidence than an endpoint host. Custom and gateway
 * routes instead disclose the configured host, because the host is the only route location Omega
 * can know without asking that service where it processes data.
 */
export function resolveChatProcessingLocation(
  input: ChatProcessingLocationInput,
): ChatProcessingLocation {
  const env = input.env ?? process.env;
  const backend = input.backend?.trim() ?? "";
  const provider = input.provider?.trim() || backend || "unknown";
  const normalized = `${backend} ${provider}`.toLowerCase();

  const region = regionForRoute(normalized, env);
  if (region !== undefined) {
    return {
      source: "configured-region",
      label: region,
      provider,
      region,
    };
  }

  const endpointHost = endpointHostForRoute(backend, provider, env);
  if (endpointHost !== undefined) {
    return {
      source: "endpoint-host",
      label: `endpoint host: ${endpointHost}`,
      provider,
      endpointHost,
    };
  }

  return {
    source: "provider-default",
    label: "provider default (unknown region)",
    provider,
  };
}

export function formatChatProcessingLocation(location: ChatProcessingLocation): string {
  return location.label;
}

function regionForRoute(route: string, env: NodeJS.ProcessEnv): string | undefined {
  // Only Vertex honours GOOGLE_CLOUD_LOCATION; the `google` vendor is the global Gemini API.
  if (route.includes("vertex")) {
    return nonEmpty(env.GOOGLE_CLOUD_LOCATION);
  }
  if (route.includes("bedrock")) {
    return nonEmpty(env.AWS_REGION) ?? nonEmpty(env.AWS_DEFAULT_REGION);
  }
  return undefined;
}

function endpointHostForRoute(
  backend: string,
  provider: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const normalizedBackend = backend.toLowerCase();
  const normalizedProvider = provider.toLowerCase();
  const isGateway =
    normalizedBackend === "gateway" ||
    normalizedProvider === "gateway" ||
    normalizedProvider === "future-agi";
  if (isGateway) {
    return firstEndpointHost(env.OMEGA_MODEL_BASE_URL, env.AGENTCC_BASE_URL, env.OMEGA_GATEWAY_URL);
  }

  const custom = loadCustomProviders(env).find(
    (entry) =>
      entry.id.toLowerCase() === normalizedBackend || entry.id.toLowerCase() === normalizedProvider,
  );
  if (custom?.baseUrl !== undefined) {
    return endpointHost(custom.baseUrl);
  }
  return undefined;
}

function firstEndpointHost(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    const host = endpointHost(value);
    if (host !== undefined) return host;
  }
  return undefined;
}

function endpointHost(raw: string | undefined): string | undefined {
  const value = nonEmpty(raw);
  if (value === undefined) return undefined;
  try {
    const url = new URL(value.includes("://") ? value : `http://${value}`);
    return url.host || url.hostname || undefined;
  } catch {
    // A malformed endpoint is not a trustworthy location disclosure. Do not echo the raw value,
    // which could contain a path, query, or accidental userinfo.
    return undefined;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}
