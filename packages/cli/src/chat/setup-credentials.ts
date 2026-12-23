import { readFile, stat } from "node:fs/promises";
import { API_KEY_ENV, CONNECT_VENDORS, vendorForBackend } from "../connect/backend.js";
import { connectStorePath, isUnusedClaudeToken, type ConnectVendor } from "../connect/store.js";
import { jsonReadErrorText } from "../json-read-error.js";
import { hasPrivateFilePermissions } from "../private-file-permissions.js";
import type {
  ChatSetupSmoke,
  ChatSetupSmokeCheck
} from "./setup-wizard.js";

export interface ChatSetupStoredCredentialSnapshot {
  readonly ok: boolean;
  readonly backends: readonly string[];
  readonly vendors: readonly ConnectVendor[];
  readonly detail?: string;
}

export async function inspectSetupStoredCredentials(
  env: NodeJS.ProcessEnv = process.env
): Promise<ChatSetupStoredCredentialSnapshot> {
  const file = connectStorePath(env);
  let info;
  try {
    info = await stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, backends: [], vendors: [] };
    }
    return credentialStoreFailure(`credential store metadata unavailable: ${safeErrorMessage(error)}`);
  }

  const mode = info.mode & 0o777;
  if (!hasPrivateFilePermissions(mode)) {
    return credentialStoreFailure(
      `credential store permissions are unsafe (mode ${mode.toString(8)}); run chmod 600 ${file}`
    );
  }

  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    return credentialStoreFailure(`credential store metadata unavailable: ${safeErrorMessage(error)}`);
  }

  try {
    const parsed = JSON.parse(raw, credentialMetadataReviver) as {
      credentials?: unknown;
    };
    const credentials = isRecord(parsed.credentials) ? parsed.credentials : {};
    // A quarantined Claude subscription token is never sent, so it is not counted.
    const vendors = CONNECT_VENDORS.filter((vendor) => {
      const credential = credentials[vendor];
      return isRecord(credential) && !isUnusedClaudeToken(vendor, credential.authMode);
    });
    return {
      ok: true,
      vendors,
      backends: vendors
    };
  } catch (error) {
    return credentialStoreFailure(`credential store metadata is unreadable: ${redactCredentialLikeText(jsonReadErrorText(error))}`);
  }
}

export function setupStoredCredentialCheck(
  backend: string,
  env: NodeJS.ProcessEnv | undefined,
  snapshot: ChatSetupStoredCredentialSnapshot
): ChatSetupSmokeCheck | undefined {
  const vendor = vendorForBackend(backend);
  if (vendor === undefined) {
    return undefined;
  }
  const envName = API_KEY_ENV[vendor];
  const envPresent = typeof env?.[envName] === "string" && env[envName]!.length > 0;
  if (envPresent || snapshot.ok) {
    return undefined;
  }
  return {
    name: "credentialStore",
    level: "required",
    ok: false,
    detail: snapshot.detail ?? "credential store metadata unavailable",
    next: "fix credential store permissions or run omega setup"
  };
}

export function appendSetupSmokeChecks(
  smoke: ChatSetupSmoke,
  checks: readonly ChatSetupSmokeCheck[]
): ChatSetupSmoke {
  if (checks.length === 0) {
    return smoke;
  }
  const mergedChecks = [...smoke.checks, ...checks];
  const requiredOk = mergedChecks.filter((check) => check.level === "required").every((check) => check.ok);
  const recommendedOk = mergedChecks.filter((check) => check.level === "recommended").every((check) => check.ok);
  const status = requiredOk && recommendedOk ? "ready" : requiredOk ? "needs-attention" : "blocked";
  return {
    ...smoke,
    ok: requiredOk,
    status,
    checks: mergedChecks,
    next: status === "ready" ? "omega chat" : status === "blocked" ? "/setup verify" : "/capabilities"
  };
}

function credentialStoreFailure(detail: string): ChatSetupStoredCredentialSnapshot {
  return {
    ok: false,
    backends: [],
    vendors: [],
    detail: redactCredentialLikeText(detail)
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function credentialMetadataReviver(key: string, value: unknown): unknown {
  return /secret|token|api[_-]?key/i.test(key) ? undefined : value;
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactCredentialLikeText(message).slice(0, 160);
}

function redactCredentialLikeText(value: string): string {
  return value
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "<redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer <redacted>")
    .replace(/(access[_-]?token|refresh[_-]?token|api[_-]?key|secret)(\s*[=:]\s*)\S+/gi, "$1$2<redacted>");
}
