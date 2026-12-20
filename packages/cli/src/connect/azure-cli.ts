import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { RedactedSecret } from "./redacted-secret.js";
import type { ConnectCredential } from "./store.js";
import type { ForeignCredentialResult } from "./foreign-readers.js";

export const AZURE_COGNITIVE_SERVICES_SCOPE = "https://cognitiveservices.azure.com/.default";
export const AZURE_RESOURCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/u;
const AZURE_TOKEN_CACHE_LEEWAY_MS = 5 * 60_000;
const execFileAsync = promisify(execFile);

export interface AzureCliAccessToken {
  readonly accessToken: RedactedSecret;
  readonly expiresAt: number;
}

export interface AzureCliCredentialOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly resourceName?: string;
  /** Test seam. The command receives the exact az arguments and returns stdout. */
  readonly run?: (args: readonly string[]) => Promise<string>;
  readonly now?: () => number;
}

let cachedToken: AzureCliAccessToken | undefined;

/** Clear the process-local Azure CLI token cache. Intended for isolated tests. */
export function clearAzureCliTokenCache(): void {
  cachedToken = undefined;
}

/** Resolve the resource name from an explicit option, environment, or a standard endpoint hostname. */
export function azureResourceName(
  env: Readonly<Record<string, string | undefined>> = process.env,
  explicit?: string,
): string | undefined {
  const candidate =
    explicit?.trim() || env.AZURE_OPENAI_RESOURCE?.trim() || env.AZURE_OPENAI_RESOURCE_NAME?.trim();
  if (candidate) return AZURE_RESOURCE_PATTERN.test(candidate) ? candidate : undefined;
  const endpoint = env.AZURE_OPENAI_ENDPOINT?.trim();
  if (!endpoint) return undefined;
  try {
    const host = new URL(endpoint).hostname;
    const match = /^(?<resource>[a-zA-Z0-9][a-zA-Z0-9-]*)\.openai\.azure\.com$/u.exec(host);
    return match?.groups?.resource;
  } catch {
    return undefined;
  }
}

async function runAz(args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  const result = await execFileAsync("az", [...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  return result.stdout;
}

function parseToken(raw: string, now: () => number): AzureCliAccessToken {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Azure CLI returned invalid JSON from `az account get-access-token`.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Azure CLI returned an unexpected token response.");
  }
  const value = parsed as Record<string, unknown>;
  const accessToken =
    typeof value.accessToken === "string"
      ? value.accessToken.trim()
      : typeof value.access_token === "string"
        ? value.access_token.trim()
        : "";
  if (!accessToken)
    throw new Error("Azure CLI returned no access token. Run `az login` and try again.");
  const expiresOn = value.expires_on ?? value.expiresOn;
  const expiresAt =
    typeof expiresOn === "number"
      ? expiresOn * (expiresOn < 10_000_000_000 ? 1000 : 1)
      : typeof expiresOn === "string"
        ? Date.parse(expiresOn)
        : Number.NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
    throw new Error("Azure CLI returned an invalid or expired token expiration.");
  }
  return { accessToken: new RedactedSecret(accessToken, "azure-cli-oauth"), expiresAt };
}

/** Read an Entra access token from Azure CLI, caching it until five minutes before expiry. */
export async function readAzureCliToken(
  options: AzureCliCredentialOptions = {},
): Promise<AzureCliAccessToken> {
  const now = options.now ?? (() => Date.now());
  if (cachedToken !== undefined && cachedToken.expiresAt - now() > AZURE_TOKEN_CACHE_LEEWAY_MS) {
    return cachedToken;
  }
  const env = options.env ?? process.env;
  const run = options.run ?? ((args: readonly string[]) => runAz(args, env));
  const raw = await run([
    "account",
    "get-access-token",
    "--scope",
    AZURE_COGNITIVE_SERVICES_SCOPE,
    "--output",
    "json",
  ]);
  cachedToken = parseToken(raw, now);
  return cachedToken;
}

/** Import the current Azure CLI token into Omega's own store. The Azure CLI store is never written. */
export async function readAzureCliCredential(
  options: AzureCliCredentialOptions = {},
): Promise<ForeignCredentialResult> {
  const env = options.env ?? process.env;
  const resourceName = azureResourceName(env, options.resourceName);
  if (!resourceName && !env.AZURE_OPENAI_ENDPOINT?.trim()) {
    return {
      ok: false,
      reason:
        "An Azure resource is required. Pass `--resource <name>`, set AZURE_OPENAI_RESOURCE, or set AZURE_OPENAI_ENDPOINT before running `omega auth login --azure --reuse`.",
    };
  }
  try {
    const token = await readAzureCliToken(options);
    return {
      ok: true,
      origin: "Azure CLI (`az account get-access-token`)",
      credential: {
        vendor: "azure",
        authMode: "oauth",
        secret: token.accessToken,
        expiresAt: token.expiresAt,
        source: "reuse",
        ...(resourceName ? { meta: { resourceName } } : {}),
      } as ConnectCredential,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
