/**
 * Zero-`@omega/core` startup fast-path helpers for `omega --help` and `omega auth status`.
 *
 * Designed so Stage-2 compose can wire these directly into `packages/cli/src/index.ts` or
 * `cli-fast-dispatch.ts` without loading `@omega/core`, `@omega/bench`, or `cli-main.ts`,
 * delivering sub-80ms cold response latency while preserving full prototype hardening
 * (P-POLL ruling 51) and stderr secret redaction.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactPreview } from "./connect/redacted-secret.js";

export interface FastPathIo {
  readonly stdout: { write(chunk: string): boolean };
  readonly stderr: { write(chunk: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

export interface FastAuthVendorStatus {
  readonly vendor: string;
  readonly configured: boolean;
  readonly source: "store" | "env" | "none";
  readonly credentialSource?: string;
  readonly authMode?: string;
  readonly quarantined?: boolean;
  readonly preview?: string;
  readonly envVar?: string;
  readonly expiresAt?: string;
}

export interface FastAuthStatusReport {
  readonly storePath: string;
  readonly storeError?: string;
  readonly tosAcknowledged: boolean;
  readonly gatewayAuthenticated: boolean;
  readonly gatewayAccount?: string;
  readonly activeKeyringProvider?: string;
  readonly oneKeyGateway?: {
    readonly configured: true;
    readonly envVar: "AGENTCC_API_KEY";
    readonly baseUrl: string;
  };
  readonly vendors: readonly FastAuthVendorStatus[];
}

const FAST_VENDORS: ReadonlyArray<readonly [string, string]> = [
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["google", "GEMINI_API_KEY"],
  ["groq", "GROQ_API_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
  ["xai", "XAI_API_KEY"],
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["mistral", "MISTRAL_API_KEY"],
  ["qwen", "DASHSCOPE_API_KEY"],
  ["moonshot", "MOONSHOT_API_KEY"],
  ["zai", "ZAI_API_KEY"],
  ["nvidia", "NVIDIA_API_KEY"],
  ["together", "TOGETHER_API_KEY"],
  ["fireworks", "FIREWORKS_API_KEY"],
  ["cerebras", "CEREBRAS_API_KEY"],
  ["perplexity", "PERPLEXITY_API_KEY"],
  ["ollama", "OLLAMA_API_KEY"],
  ["lmstudio", "LMSTUDIO_API_KEY"],
  ["huggingface", "HF_TOKEN"],
  ["baseten", "BASETEN_API_KEY"],
  ["nebius", "NEBIUS_API_KEY"],
  ["upstage", "UPSTAGE_API_KEY"],
  ["ai21", "AI21_API_KEY"],
  ["siliconflow", "SILICONFLOW_API_KEY"],
  ["sarvam", "SARVAM_API_KEY"],
  ["deepinfra", "DEEPINFRA_API_KEY"],
  ["sambanova", "SAMBANOVA_API_KEY"],
  ["aimlapi", "AIMLAPI_API_KEY"],
  ["clova", "CLOVA_API_KEY"],
  ["featherless", "FEATHERLESS_API_KEY"],
  ["telnyx", "TELNYX_API_KEY"],
  ["apertis", "APERTIS_API_KEY"],
  ["doubleword", "DOUBLEWORD_API_KEY"],
  ["github-copilot", "GITHUB_TOKEN"],
  ["opencode", "OPENCODE_API_KEY"]
];

const OVERRIDE_KEYS = [
  "constructor",
  "toString",
  "valueOf",
  "toLocaleString",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "name",
  "message",
  "stack"
] as const;

const SECRET_SPAN_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

function ownEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.hasOwn(env, name) ? env[name] : undefined;
}

/**
 * Security gate matching `index.ts`: stand down whenever foreign code is preloaded
 * (`execArgv`, `NODE_OPTIONS`) or `OMEGA_ALLOW_INTRINSIC_MUTATION` is set.
 */
export function canUseStartupFastPath(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv
): boolean {
  if (!isFastHelpInvocation(args) && !isFastAuthStatusInvocation(args)) {
    return false;
  }
  if (execArgv.length > 0 || (ownEnv(env, "NODE_OPTIONS") ?? "") !== "") {
    return false;
  }
  const mutation = ownEnv(env, "OMEGA_ALLOW_INTRINSIC_MUTATION") ?? "";
  return mutation === "" || mutation === "0";
}

/** True for top-level `omega`, `omega --help`, `omega -h`, or `omega help` (without sub-flags). */
export function isFastHelpInvocation(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  if (args.length !== 1) return false;
  return args[0] === "--help" || args[0] === "-h" || args[0] === "help";
}

/** True for `omega auth status` or `omega auth status --json`. */
export function isFastAuthStatusInvocation(args: readonly string[]): boolean {
  if (args[0] !== "auth" || args[1]?.toLowerCase() !== "status") return false;
  if (args.length === 2) return true;
  return args.length === 3 && args[2] === "--json";
}

/** Mask any secret value down to a safe short preview (`sk-a…z9`) without ever returning the raw secret. */
export function maskSecretPreview(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "****";
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-2)}`;
}

/** Mask credential-shaped spans from fast-path stderr output. */
export function redactFastPathText(text: string): string {
  return text.replace(SECRET_SPAN_RE, "[redacted]");
}

/** Freeze built-in JavaScript prototypes without pulling `@omega/core`. */
export function hardenFastPathIntrinsics(): void {
  const protos: object[] = [
    Object.prototype,
    Array.prototype,
    Function.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    RegExp.prototype,
    Date.prototype,
    Error.prototype,
    TypeError.prototype,
    RangeError.prototype,
    SyntaxError.prototype,
    Promise.prototype,
    Map.prototype,
    Set.prototype,
    WeakMap.prototype,
    WeakSet.prototype,
    URL.prototype,
    URLSearchParams.prototype
  ];
  for (const proto of protos) {
    try {
      for (const key of OVERRIDE_KEYS) {
        const desc = Object.getOwnPropertyDescriptor(proto, key);
        if (!desc || !desc.configurable || !("value" in desc) || !desc.writable) continue;
        const initial: unknown = desc.value;
        Object.defineProperty(proto, key, {
          configurable: false,
          enumerable: Boolean(desc.enumerable),
          get() {
            return initial;
          },
          set(this: unknown, value: unknown) {
            if (this === proto) {
              throw new TypeError(`Cannot assign to read only property '${key}' of frozen prototype`);
            }
            Object.defineProperty(this as object, key, {
              value,
              writable: true,
              enumerable: true,
              configurable: true
            });
          }
        });
      }
      Object.freeze(proto);
    } catch {
      // Already frozen or non-configurable host prototype.
    }
  }
}

/** Top-level `omega --help` text (zero external imports, identical contract to `cli-main.ts`). */
export function renderFastTopLevelHelp(): string {
  return [
    "omega — terminal-first agent framework",
    "",
    "Getting started:",
    "  omega setup                            connect a model (guided first-run)",
    "  omega chat                             start the terminal chat experience",
    "  omega login [<vendor>|--provider <id>]  connect Gateway (--device), OAuth, or API key",
    "  omega auth status                      show configured credentials (no secrets)",
    "  omega doctor                           diagnose your environment",
    "",
    "Build & run agents:",
    "  omega init [dir]                       scaffold an agent project (spec, workflow, eval)",
    "  omega project export <archive> [--json]  export local chat state as a portable snapshot",
    "  omega project import <archive> [--json]  import a snapshot into the current workspace",
    "  omega export --definition <omega-agent.json> --out <dir> [--json]  export an archive as a runnable project",
    "  omega run --spec <file> --input \"...\"  run an agent spec",
    "  omega validate --spec <file>           validate an agent spec",
    "  omega dev [--project <dir>]            open local Studio for a project",
    "  omega agents run \"<task>\" --model <spec> --workspace <dir>",
    "                                         run Omega Agents with explicit model/workspace",
    "  omega subagent run --command <cli> --task \"...\"",
    "                                         run one command-line subagent (omega subagent list finds past runs)",
    "  omega serve --token-file <path>        serve a Studio project in production",
    "  omega deploy --local-docker            deploy a Studio project (or --control-plane <url> or --region <name>)",
    "",
    "More:",
    "  omega <command> --help                 options for a single command",
    "  omega help --all                       every public command, grouped",
    "",
    "Docs: https://docs.futureagi.com/docs/omega · https://docs.futureagi.com/docs/omega/get-started/quickstart · https://docs.futureagi.com/docs/omega/reference/sdk-api",
    ""
  ].join("\n");
}

function resolveOmegaHome(env: NodeJS.ProcessEnv, homeDir?: string): string {
  const custom = ownEnv(env, "OMEGA_HOME")?.trim();
  const base = custom && custom.length > 0 ? path.resolve(custom) : path.join(homeDir ?? os.homedir(), ".omega");
  const rawProfile = ownEnv(env, "OMEGA_PROFILE")?.trim().toLowerCase();
  if (rawProfile && rawProfile !== "default" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawProfile)) {
    return path.join(base, "profiles", rawProfile);
  }
  return base;
}

function readJsonFileChecked(
  filePath: string,
  options: { readonly requirePrivatePerms?: boolean } = {}
): { readonly doc?: Record<string, unknown>; readonly error?: string } {
  let linfo;
  try {
    linfo = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    const detail = err instanceof Error ? err.message : String(err);
    return { error: detail.slice(0, 120) };
  }
  if (linfo.isSymbolicLink()) {
    return { error: "symbolic links are not permitted for credential files" };
  }
  if (!linfo.isFile()) {
    return { error: "not a regular file" };
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    if (code === "ELOOP") {
      return { error: "symbolic links are not permitted for credential files" };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { error: detail.slice(0, 120) };
  }
  try {
    const finfo = fstatSync(fd);
    if (!finfo.isFile()) {
      return { error: "not a regular file" };
    }
    if (options.requirePrivatePerms === true && process.platform !== "win32") {
      const mode = finfo.mode & 0o777;
      if ((mode & 0o077) !== 0) {
        return {
          error: `group/other-accessible (mode ${mode.toString(8)}); fix with: chmod 600 ${filePath}`
        };
      }
    }
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { doc: parsed as Record<string, unknown> };
    }
    return { error: "not a JSON object" };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { error: detail.slice(0, 120) };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * Inspect configured credentials from `~/.omega/connect.json`, `~/.omega/auth.json`, and
 * provider environment variables without touching `@omega/core` or revealing any secret value.
 */
export function inspectFastAuthStatus(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string
): FastAuthStatusReport {
  const omegaHome = resolveOmegaHome(env, homeDir);
  const storePath = path.join(omegaHome, "connect.json");
  const connectRead = readJsonFileChecked(storePath, { requirePrivatePerms: true });
  const connectDoc = connectRead.doc;
  const authDoc = readJsonFileChecked(path.join(omegaHome, "auth.json")).doc;
  const explicitProvidersFile = ownEnv(env, "OMEGA_PROVIDERS_FILE")?.trim();
  const providersPath = explicitProvidersFile && explicitProvidersFile.length > 0
    ? path.resolve(explicitProvidersFile)
    : path.join(omegaHome, "providers.json");
  const providersDoc = readJsonFileChecked(providersPath).doc;
  const providerAccounts = Array.isArray(providersDoc?.["accounts"])
    ? (providersDoc["accounts"] as Array<Record<string, unknown>>)
    : [];
  const authProviders =
    typeof authDoc?.["providers"] === "object" && authDoc["providers"] !== null && !Array.isArray(authDoc["providers"])
      ? (authDoc["providers"] as Record<string, Record<string, unknown>>)
      : {};

  const tosAcknowledged = connectDoc?.["tosAcknowledged"] === true;
  const creds =
    typeof connectDoc?.["credentials"] === "object" && connectDoc["credentials"] !== null
      ? (connectDoc["credentials"] as Record<string, Record<string, unknown>>)
      : {};

  const vendors: FastAuthVendorStatus[] = FAST_VENDORS.map(([vendor, envVar]) => {
    const stored = Object.hasOwn(creds, vendor) ? creds[vendor] : undefined;
    if (stored && typeof stored === "object") {
      const secretVal = typeof stored["secret"] === "string" ? stored["secret"].trim() : "";
      const rawKey =
        secretVal.length > 0
          ? secretVal
          : typeof stored["apiKey"] === "string"
            ? stored["apiKey"].trim()
            : typeof stored["accessToken"] === "string"
              ? stored["accessToken"].trim()
              : typeof stored["token"] === "string"
                ? stored["token"].trim()
                : "";
      if (rawKey.length > 0) {
        const authMode = typeof stored["authMode"] === "string" ? stored["authMode"] : "apiKey";
        const quarantined = vendor === "anthropic" && authMode === "oauth";
        const storedSource =
          typeof stored["source"] === "string" && stored["source"].trim().length > 0
            ? stored["source"].trim()
            : secretVal.length > 0
              ? "manual"
              : undefined;
        let expiresAt: string | undefined;
        if (typeof stored["expiresAt"] === "number" && Number.isFinite(stored["expiresAt"])) {
          const d = new Date(stored["expiresAt"]);
          if (!Number.isNaN(d.getTime())) {
            expiresAt = d.toISOString();
          }
        }
        return {
          vendor,
          configured: !quarantined,
          source: "store",
          ...(storedSource !== undefined ? { credentialSource: storedSource } : {}),
          authMode,
          ...(quarantined ? { quarantined: true } : {}),
          preview: secretVal.length > 0 ? redactPreview(rawKey, `${vendor}-${authMode}`) : maskSecretPreview(rawKey),
          ...(expiresAt !== undefined ? { expiresAt } : {})
        };
      }
    }
    const providerAccount = providerAccounts.find(
      (acct) => typeof acct["providerId"] === "string" && acct["providerId"].toLowerCase() === vendor && (Object.hasOwn(acct, "status") ? acct["status"] : undefined) !== "revoked"
    );
    if (providerAccount !== undefined) {
      const hint = typeof providerAccount["hint"] === "string" && providerAccount["hint"].trim().length > 0
        ? providerAccount["hint"].trim()
        : undefined;
      const authMethod = typeof providerAccount["authMethod"] === "string" ? providerAccount["authMethod"] : "apiKey";
      const authMode = authMethod === "oauth" ? "oauth" : "apiKey";
      const quarantined = vendor === "anthropic" && authMode === "oauth";
      return {
        vendor,
        configured: !quarantined,
        source: "store",
        credentialSource: "providers-v2",
        authMode,
        ...(quarantined ? { quarantined: true } : {}),
        ...(hint !== undefined ? { preview: hint } : {})
      };
    }
    const keyringEntry = Object.hasOwn(authProviders, vendor) ? authProviders[vendor] : undefined;
    if (keyringEntry && typeof keyringEntry === "object") {
      const keyringAccessToken = Object.hasOwn(keyringEntry, "accessToken") ? keyringEntry["accessToken"] : undefined;
      const keyringApiKey = Object.hasOwn(keyringEntry, "apiKey") ? keyringEntry["apiKey"] : undefined;
      const rawTok = typeof keyringAccessToken === "string"
        ? keyringAccessToken.trim()
        : typeof keyringApiKey === "string"
          ? keyringApiKey.trim()
          : "";
      if (rawTok.length > 0) {
        const authMethod = typeof keyringEntry["authMethod"] === "string" ? keyringEntry["authMethod"] : "api_key";
        const authMode = authMethod.includes("oauth") ? "oauth" : "apiKey";
        const quarantined = vendor === "anthropic" && authMode === "oauth";
        return {
          vendor,
          configured: !quarantined,
          source: "store",
          credentialSource: "auth-keyring",
          authMode,
          ...(quarantined ? { quarantined: true } : {}),
          preview: maskSecretPreview(rawTok)
        };
      }
    }
    const envCandidates = vendor === "anthropic" ? [envVar, "ANTHROPIC_AUTH_TOKEN"] : [envVar];
    for (const candidateVar of envCandidates) {
      const envVal = ownEnv(env, candidateVar)?.trim();
      if (envVal && envVal.length > 0) {
        return {
          vendor,
          configured: true,
          source: "env",
          authMode: "apiKey",
          envVar: candidateVar
        };
      }
    }
    return {
      vendor,
      configured: false,
      source: "none"
    };
  });

  const gwUser =
    typeof authDoc?.["user"] === "object" && authDoc["user"] !== null
      ? (authDoc["user"] as Record<string, unknown>)
      : undefined;
  const gatewayAuthenticated = typeof authDoc?.["accessToken"] === "string" && authDoc["accessToken"].length > 0;
  const gatewayAccount = typeof gwUser?.["email"] === "string" ? gwUser["email"] : undefined;
  const activeKeyringProvider =
    typeof authDoc?.["activeProvider"] === "string" ? authDoc["activeProvider"] : undefined;

  const rawOneKey = ownEnv(env, "AGENTCC_API_KEY")?.trim() ?? "";
  const oneKeyValid = rawOneKey.length >= 16 && /^sk-agentcc-[\x21-\x7E]+$/.test(rawOneKey);
  const rawOneKeyBase = ownEnv(env, "AGENTCC_BASE_URL")?.trim() || ownEnv(env, "OMEGA_GATEWAY_URL")?.trim();
  const oneKeyBaseUrl = rawOneKeyBase
    ? rawOneKeyBase.replace(/\/+$/u, "").endsWith("/v1")
      ? rawOneKeyBase.replace(/\/+$/u, "")
      : `${rawOneKeyBase.replace(/\/+$/u, "")}/v1`
    : "https://gateway.futureagi.com/v1";

  return {
    storePath,
    ...(connectRead.error !== undefined ? { storeError: connectRead.error } : {}),
    tosAcknowledged,
    gatewayAuthenticated,
    ...(gatewayAccount !== undefined ? { gatewayAccount } : {}),
    ...(activeKeyringProvider !== undefined ? { activeKeyringProvider } : {}),
    ...(oneKeyValid ? { oneKeyGateway: { configured: true as const, envVar: "AGENTCC_API_KEY" as const, baseUrl: oneKeyBaseUrl } } : {}),
    vendors
  };
}

/** Render human-readable `omega auth status` output without printing any raw secrets. */
export function formatFastAuthStatus(report: FastAuthStatusReport): string {
  const lines: string[] = [
    `omega auth · store: ${report.storePath}`,
    `ToS acknowledged for subscription/OAuth paths: ${report.tosAcknowledged ? "yes" : "no"}`,
    ""
  ];
  if (report.storeError !== undefined) {
    lines.push(`  ⚠ WARNING: unreadable credential store (${report.storeError}) — stored credentials could not be loaded.`);
    lines.push(`  Fix: repair or remove ${report.storePath}, then re-run \`omega login\`.`);
    lines.push("");
  }
  if (report.gatewayAuthenticated) {
    lines.push(
      `  future-agi gateway: authenticated${report.gatewayAccount ? ` (${report.gatewayAccount})` : ""}`
    );
  }
  if (report.oneKeyGateway?.configured) {
    lines.push(
      `  future-agi gateway: apiKey (env ${report.oneKeyGateway.envVar} -> ${report.oneKeyGateway.baseUrl}) — one-key routing active`
    );
  }
  const configured = report.vendors.filter((entry) => entry.source !== "none");
  const unconfigured = report.vendors.filter((entry) => entry.source === "none");
  for (const entry of configured) {
    if (entry.source === "store") {
      const exp = entry.expiresAt !== undefined ? ` · expires ${entry.expiresAt}` : "";
      const sourceLabel = entry.credentialSource ?? "stored";
      const quarantineNote = entry.quarantined === true
        ? " · not used, kept in quarantine: use `omega login --reuse` (`omega chat --backend claude-code`) for a Claude subscription, `omega login claude` for an API key, or `omega auth logout --claude-token` to remove"
        : "";
      lines.push(`  ${entry.vendor}: ${entry.authMode ?? "apiKey"} (${sourceLabel}) ${entry.preview ?? "****"}${exp}${quarantineNote}`);
    } else if (entry.source === "env") {
      lines.push(`  ${entry.vendor}: apiKey (env ${entry.envVar}) — not stored; available as a fallback`);
    }
  }
  if (configured.length === 0 && !report.gatewayAuthenticated && !report.oneKeyGateway?.configured && report.storeError === undefined) {
    lines.push("  No model providers configured yet. Run `omega setup` or `omega login <vendor> --api-key`.");
  }
  if (unconfigured.length > 0) {
    lines.push(`  not configured (${unconfigured.length}): ${unconfigured.map((entry) => entry.vendor).join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Execute `omega auth status [--json]` on the zero-`@omega/core` fast path. */
export function runFastAuthStatus(args: readonly string[], io: FastPathIo): number {
  const report = inspectFastAuthStatus(io.env ?? process.env, io.homeDir);
  if (args.includes("--json")) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout.write(formatFastAuthStatus(report));
  }
  return report.storeError !== undefined ? 1 : 0;
}

/**
 * Unified zero-`@omega/core` startup fast-path handler for `--help` and `auth status`.
 * Returns `{ handled: true, exitCode }` when satisfied, or `{ handled: false }` to fall back
 * to `cli-main.ts`.
 */
export function tryRunStartupFastPath(
  args: readonly string[],
  io: FastPathIo = { stdout: process.stdout, stderr: process.stderr, env: process.env },
  options: { readonly harden?: boolean; readonly execArgv?: readonly string[] } = {}
): { readonly handled: true; readonly exitCode: number } | { readonly handled: false } {
  const env = io.env ?? process.env;
  if (!canUseStartupFastPath(args, env, options.execArgv ?? process.execArgv)) {
    return { handled: false };
  }
  if (options.harden !== false) {
    hardenFastPathIntrinsics();
  }
  if (isFastHelpInvocation(args)) {
    io.stdout.write(renderFastTopLevelHelp());
    return { handled: true, exitCode: 0 };
  }
  if (isFastAuthStatusInvocation(args)) {
    const exitCode = runFastAuthStatus(args, io);
    return { handled: true, exitCode };
  }
  return { handled: false };
}
