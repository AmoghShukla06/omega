/**
 * Startup preflight for certificates and platform setup:
 *   1. Checks that Omega's state directory (`$OMEGA_HOME` / `~/.omega`) is writable without creating directories.
 *   2. Optionally verifies TLS reachability against the configured HTTPS provider endpoint within a bounded timeout,
 *      returning the redacted TLS setup card on certificate verification errors.
 */
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { formatTlsSetupCard, isTlsCertificateVerificationError } from "./auth-error-hint.js";
import type { DoctorCheckResult } from "../doctor/checks.js";

export const STARTUP_PREFLIGHT_DEFAULT_TIMEOUT_MS = 2_000;
export const DOCTOR_STATE_DIR_ID = "state-dir";

export interface StartupPreflightIssue {
  readonly code: "state-dir-not-writable" | "tls-certificate-error" | "endpoint-unreachable";
  readonly headline: string;
  readonly fix: string;
  readonly card?: string;
}

export interface StateDirCheckResult {
  readonly path: string;
  readonly checkedPath: string;
  readonly writable: boolean;
  readonly error?: string;
}

export interface TlsReachabilityCheckResult {
  readonly status: "ok" | "skipped" | "tls-error" | "unreachable";
  readonly endpoint?: string;
  readonly httpStatus?: number;
  readonly reason?: string;
  readonly card?: string;
}

export interface StartupPreflightResult {
  readonly ok: boolean;
  readonly stateDir: StateDirCheckResult;
  readonly tls: TlsReachabilityCheckResult;
  readonly issues: readonly StartupPreflightIssue[];
}

export interface StartupPreflightInput {
  readonly env?: NodeJS.ProcessEnv;
  /** Selected chat backend name (e.g. "openai", "anthropic", "echo", "ollama"). */
  readonly backend?: string;
  /** Explicit endpoint URL override (takes precedence over env/backend lookup). */
  readonly endpointUrl?: string;
  /** Run the bounded HTTPS reachability/TLS probe. Default false so offline/unit flows stay network-free. */
  readonly checkTls?: boolean;
  /** Timeout in milliseconds for the TLS probe (default 2000). */
  readonly timeoutMs?: number;
  /** Injectable fetch for the TLS probe (defaults to global fetch). */
  readonly fetchImpl?: typeof fetch;
  /** Injectable writability check (defaults to `fs.accessSync(dir, W_OK)`). */
  readonly accessCheck?: (dir: string) => void;
  /** Injectable existence check (defaults to `fs.existsSync`). */
  readonly existsCheck?: (dir: string) => boolean;
}

const BACKEND_DEFAULT_HTTPS_ORIGINS: Readonly<Record<string, string>> = {
  openai: "https://api.openai.com/v1/models",
  anthropic: "https://api.anthropic.com/v1/models",
  claude: "https://api.anthropic.com/v1/models",
  openrouter: "https://openrouter.ai/api/v1/models",
  gemini: "https://generativelanguage.googleapis.com/v1beta/models",
  google: "https://generativelanguage.googleapis.com/v1beta/models",
  deepseek: "https://api.deepseek.com/v1/models",
  xai: "https://api.x.ai/v1/models",
  groq: "https://api.groq.com/openai/v1/models",
  mistral: "https://api.mistral.ai/v1/models",
  together: "https://api.together.xyz/v1/models",
  fireworks: "https://api.fireworks.ai/inference/v1/models",
  cerebras: "https://api.cerebras.ai/v1/models",
  cohere: "https://api.cohere.com/v2/models",
  perplexity: "https://api.perplexity.ai",
  moonshot: "https://api.moonshot.cn/v1/models",
  dashscope: "https://dashscope.aliyuncs.com/compatible-mode/v1/models",
  zai: "https://api.z.ai/api/paas/v4/models",
};

const LOCAL_OR_OFFLINE_BACKENDS = new Set([
  "echo",
  "ollama",
  "lmstudio",
  "vllm",
  "local-cli",
  "claude-code",
]);

/**
 * Find the nearest existing directory at or above `targetDir` and verify write permission.
 * Never creates folders or files on disk.
 */
export function checkStateDirWritable(
  env: NodeJS.ProcessEnv = process.env,
  seams: {
    readonly accessCheck?: (dir: string) => void;
    readonly existsCheck?: (dir: string) => boolean;
  } = {},
): StateDirCheckResult {
  const target = path.resolve(connectHomeDir(env));
  const exists = seams.existsCheck ?? existsSync;
  const checkWrite = seams.accessCheck ?? ((dir: string) => accessSync(dir, constants.W_OK));

  let candidate = target;
  for (let depth = 0; depth < 64; depth += 1) {
    if (exists(candidate)) break;
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }

  try {
    checkWrite(candidate);
    return { path: target, checkedPath: candidate, writable: true };
  } catch (error) {
    return {
      path: target,
      checkedPath: candidate,
      writable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function isOfflineEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = (env.OMEGA_OFFLINE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function parseHttpsUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Resolve the HTTPS endpoint URL to probe for TLS reachability, or `undefined` when no remote HTTPS probe applies. */
export function resolveStartupTlsEndpoint(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly backend?: string;
  readonly endpointUrl?: string;
}): string | undefined {
  const env = input.env ?? process.env;
  if (isOfflineEnv(env)) return undefined;

  const explicit = parseHttpsUrl(input.endpointUrl);
  if (explicit !== undefined) return explicit;
  if (input.endpointUrl !== undefined && input.endpointUrl.trim().length > 0) {
    // Explicit non-HTTPS URL (e.g. local http://127.0.0.1:11434) does not need a TLS check.
    return undefined;
  }

  const normalizedBackend = input.backend?.trim().toLowerCase();
  if (normalizedBackend !== undefined && LOCAL_OR_OFFLINE_BACKENDS.has(normalizedBackend)) {
    return undefined;
  }

  if (normalizedBackend === "gateway" || normalizedBackend === undefined) {
    const gatewayUrl = parseHttpsUrl(env.OMEGA_MODEL_BASE_URL);
    if (gatewayUrl !== undefined) return gatewayUrl;
  }
  if (normalizedBackend === "openai") {
    const override = parseHttpsUrl(env.OPENAI_BASE_URL);
    if (override !== undefined) return override;
  }
  if (normalizedBackend === "anthropic" || normalizedBackend === "claude") {
    const override = parseHttpsUrl(env.ANTHROPIC_BASE_URL);
    if (override !== undefined) return override;
  }

  return normalizedBackend !== undefined
    ? BACKEND_DEFAULT_HTTPS_ORIGINS[normalizedBackend]
    : undefined;
}

/**
 * Run the startup preflight: state-folder writability + optional bounded-timeout HTTPS/TLS reachability check.
 * Never throws; returns structured results and redacted remediation copy.
 */
export async function runStartupPreflight(
  input: StartupPreflightInput = {},
): Promise<StartupPreflightResult> {
  const env = input.env ?? process.env;
  const stateDir = checkStateDirWritable(env, {
    ...(input.accessCheck !== undefined ? { accessCheck: input.accessCheck } : {}),
    ...(input.existsCheck !== undefined ? { existsCheck: input.existsCheck } : {}),
  });

  const issues: StartupPreflightIssue[] = [];
  if (!stateDir.writable) {
    issues.push({
      code: "state-dir-not-writable",
      headline: "Startup check failed: Omega's state folder is not writable.",
      fix: `Fix: check permissions on ${stateDir.checkedPath}, or set OMEGA_HOME to a writable directory.`,
    });
  }

  const endpoint = resolveStartupTlsEndpoint({
    env,
    ...(input.backend !== undefined ? { backend: input.backend } : {}),
    ...(input.endpointUrl !== undefined ? { endpointUrl: input.endpointUrl } : {}),
  });
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;

  let tls: TlsReachabilityCheckResult;
  if (input.checkTls !== true || endpoint === undefined || fetchImpl === undefined) {
    tls = { status: "skipped", ...(endpoint !== undefined ? { endpoint } : {}) };
  } else {
    const timeoutMs = input.timeoutMs ?? STARTUP_PREFLIGHT_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    try {
      // Any HTTP response (including 401/403/404/405) proves the TLS handshake and endpoint reachability succeeded.
      const response = await fetchImpl(endpoint, { method: "HEAD", signal: controller.signal });
      tls = { status: "ok", endpoint, httpStatus: response.status };
    } catch (error) {
      if (isTlsCertificateVerificationError(error)) {
        const card = formatTlsSetupCard("startup");
        tls = { status: "tls-error", endpoint, card };
        issues.push({
          code: "tls-certificate-error",
          headline:
            "Startup failed: Omega could not verify the selected provider endpoint's TLS certificate.",
          fix: "Fix: install the provider's root CA in the system trust store, or set NODE_EXTRA_CA_CERTS to a CA bundle path, then start omega again.",
          card,
        });
      } else {
        const reason = controller.signal.aborted
          ? `timed out after ${timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : String(error);
        tls = { status: "unreachable", endpoint, reason };
        issues.push({
          code: "endpoint-unreachable",
          headline:
            "Startup check failed: couldn't reach the selected provider endpoint over HTTPS.",
          fix: "Fix: check your internet connection, proxy settings, or endpoint URL, then try again.",
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: issues.length === 0, stateDir, tls, issues };
}

/** Format failing startup preflight issues into a concise, redacted operator block. */
export function formatStartupPreflightFailure(result: StartupPreflightResult): string {
  if (result.ok) return "";
  return result.issues.map((issue) => issue.card ?? `${issue.headline}\n${issue.fix}`).join("\n\n");
}

/** Doctor check row emitted ONLY when Omega's state directory is not writable (zero noise on healthy machines). */
export function checkStartupStateDirDoctorRow(
  env: NodeJS.ProcessEnv = process.env,
): DoctorCheckResult | undefined {
  const checked = checkStateDirWritable(env);
  if (checked.writable) return undefined;
  return {
    id: DOCTOR_STATE_DIR_ID,
    group: "core",
    label: "state directory",
    status: "fail",
    measured: `${checked.checkedPath} is not writable`,
    expected: "writable Omega state directory (~/.omega or $OMEGA_HOME)",
    fixHint: `chmod u+w ${checked.checkedPath} or set OMEGA_HOME to a writable directory`,
  };
}
