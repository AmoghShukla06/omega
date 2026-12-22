import { checkManagedLoginPolicy, loadManagedSettings, type ManagedLoginMethod } from "../chat/managed-settings.js";
import { defaultOpenBrowser } from "../open-browser.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { fetchGatewayCredits } from "../gateway-client.js";
import { gatewayLoginCommand } from "../gateway-cli-commands.js";
import { OmegaConnectStore } from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import {
  ALL_AUTH_PROVIDERS,
  listProviderSummaries,
  loadAuthKeyring,
  normalizeProviderId,
  removeProviderCredential,
  switchActiveProvider,
  type AuthProviderId
} from "./keyring.js";
import {
  connectProviderWithToken,
  MULTI_PROVIDER_PROFILES,
  refreshProviderTokenIfNeeded,
  runStandardDeviceCodeFlow,
  runStandardOAuthPkceFlow
} from "./oauth.js";
import {
  CANONICAL_COMPUTE_PRICING,
  formatSubscribeCliView,
  FUTURE_AGI_PLANS,
  FUTURE_AGI_SUBSCRIBE_URL,
  FUTURE_AGI_TOPUP_URL,
  type SubscribeViewData
} from "./plans.js";

export interface MultiProviderCliIo {
  readonly stdout: { write(value: string): boolean };
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly isTty?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onAuthorizeUrl?: (info: {
    readonly authorizeUrl: string;
    readonly redirectUri: string;
    readonly state: string;
    readonly codeChallenge: string;
  }) => void | Promise<void>;
  readonly onDevicePrompt?: (info: {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly verificationUriComplete?: string;
    readonly expiresIn: number;
  }) => void | Promise<void>;
}

function writeOut(io: MultiProviderCliIo, text: string): void {
  io.stdout.write(text);
}

function writeErr(io: MultiProviderCliIo, text: string): void {
  (io.stderr ?? io.stdout).write(text);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith(prefix)) {
      const val = arg.slice(prefix.length);
      return val.length > 0 ? val : undefined;
    }
    if (arg === flag) {
      const val = args[i + 1];
      return val !== undefined && !val.startsWith("-") ? val : undefined;
    }
  }
  return undefined;
}

/** Whether `omega login <args>` explicitly passed `--provider <id>`. */
export function hasExplicitLoginProviderFlag(args: readonly string[]): boolean {
  return valueAfter(args, "--provider") !== undefined || args.some((a) => a.startsWith("--provider="));
}

function parseProviderFlag(args: readonly string[]): string | undefined {
  const after = valueAfter(args, "--provider");
  if (after !== undefined) return after;
  const eq = args.find((a) => a.startsWith("--provider="));
  return eq ? eq.slice("--provider=".length) : undefined;
}

/**
 * `omega subscribe [--json]` — Direct Future AGI Subscription plans, exact canonical compute pricing,
 * live Gateway credit balance (when logged in), and direct subscribe / top-up URLs.
 */
export async function subscribeCliCommand(args: readonly string[], io: MultiProviderCliIo): Promise<number> {
  const env = io.env ?? process.env;
  const json = args.includes("--json");

  if (args.includes("--help") || args.includes("-h")) {
    writeOut(
      io,
      [
        "Usage: omega subscribe [--plan <tier>] [--offline] [--json]",
        "",
        "View Future AGI Pricing V2 plans (Developer $0 · Team $29/mo ($312/yr) · Business $150/mo ($1,620/yr) · Enterprise from $30K/yr),",
        "live Gateway credit balance, active vCPU-only compute rates (0% model markup), and subscribe/top-up URLs.",
        "",
        "Options:",
        "  --plan <tier>  Filter or highlight a plan tier (developer, team, business, enterprise)",
        "  --offline      Skip live Gateway credit balance lookup and use cached state",
        "  --json         Emit structured JSON output",
        ""
      ].join("\n")
    );
    return 0;
  }

  let requestedPlan: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json" || arg === "--offline" || arg === "--help" || arg === "-h") continue;
    if (arg === "--plan") {
      const val = args[i + 1];
      if (val === undefined || val.startsWith("-")) {
        const msg = "Option \"--plan\" requires a tier value (developer, team, business, enterprise).";
        if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
        else writeErr(io, `${msg}\n`);
        return 2;
      }
      requestedPlan = val.trim().toLowerCase();
      i += 1;
      continue;
    }
    if (arg.startsWith("--plan=")) {
      const val = arg.slice("--plan=".length).trim().toLowerCase();
      if (val.length === 0) {
        const msg = "Option \"--plan\" requires a tier value (developer, team, business, enterprise).";
        if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
        else writeErr(io, `${msg}\n`);
        return 2;
      }
      requestedPlan = val;
      continue;
    }
    const msg = `Unknown subscribe option "${arg}". Run \`omega subscribe --help\` for supported flags.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }
  if (requestedPlan !== undefined) {
    const validPlans = FUTURE_AGI_PLANS.map((p) => p.id.toLowerCase());
    if (!validPlans.includes(requestedPlan)) {
      const msg = `Unknown plan tier "${requestedPlan}". Choose one of: ${validPlans.join(", ")}.`;
      if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      else writeErr(io, `${msg}\n`);
      return 2;
    }
  }

  const stored = loadGatewayAuth(env);
  let balanceUsd = stored?.cachedBalanceUsd;
  let monthlySpendUsd = stored?.cachedMonthlySpendUsd;
  let activePlan = stored?.org.plan ?? "developer";
  let topUpUrl = stored?.topUpUrl ?? FUTURE_AGI_TOPUP_URL;

  if (stored && !args.includes("--offline")) {
    try {
      const live = await fetchGatewayCredits({
        gatewayUrl: stored.gatewayUrl,
        accessToken: stored.accessToken,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
      });
      balanceUsd = live.balanceUsd;
      monthlySpendUsd = live.monthlySpendUsd;
      activePlan = live.plan || activePlan;
      topUpUrl = live.topUpUrl || topUpUrl;
    } catch {
      // Keep cached values cleanly when offline or unreachable.
    }
  }

  const view: SubscribeViewData = {
    authenticated: stored !== undefined,
    activePlan,
    ...(stored !== undefined ? { accountLabel: stored.user.email, orgName: stored.org.name } : {}),
    ...(balanceUsd !== undefined ? { balanceUsd } : {}),
    ...(monthlySpendUsd !== undefined ? { monthlySpendUsd } : {}),
    subscribeUrl: FUTURE_AGI_SUBSCRIBE_URL,
    topUpUrl
  };

  const selectedPlans = requestedPlan !== undefined
    ? FUTURE_AGI_PLANS.filter((p) => p.id.toLowerCase() === requestedPlan)
    : FUTURE_AGI_PLANS;

  if (json) {
    writeOut(
      io,
      `${JSON.stringify(
        {
          ok: true,
          ...view,
          ...(requestedPlan !== undefined ? { selectedPlan: requestedPlan } : {}),
          pricing: CANONICAL_COMPUTE_PRICING,
          plans: selectedPlans
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  writeOut(io, formatSubscribeCliView(view));
  if (requestedPlan !== undefined && selectedPlans[0] !== undefined) {
    const plan = selectedPlans[0];
    writeOut(io, `\nSelected plan: ${plan.name} (${plan.id}) — ${plan.priceLabel}\n`);
  }
  return 0;
}

/**
 * `omega login --provider <future-agi|openai|anthropic|google|github-copilot|openrouter|custom>`
 * Supports:
 * - Standards-compliant OAuth 2.0 PKCE (`--oauth` / `--pkce`), except for API-key-only providers (`anthropic`)
 * - Standards-compliant OAuth 2.0 Device Code (`--device`), except for API-key-only providers (`anthropic`)
 * - Official API-key / bearer-token connect (`--api-key <key>` or `--token <token>` or env fallback)
 */
export async function multiProviderLoginCommand(args: readonly string[], io: MultiProviderCliIo): Promise<number> {
  const env = io.env ?? process.env;
  const json = args.includes("--json");
  const rawProvider = parseProviderFlag(args);

  // Always handle --help / -h before reading env keys or touching credentials.
  if (args.includes("--help") || args.includes("-h")) {
    const providerLabel = rawProvider ? ` --provider ${rawProvider}` : ` --provider <${ALL_AUTH_PROVIDERS.join("|")}>`;
    writeOut(
      io,
      [
        `Usage: omega login${providerLabel} [--api-key <key> | --token <token>${isApiKeyOnlyProvider(rawProvider) ? "" : " | --oauth | --device"}] [--json]`,
        "",
        "Connect a model provider credential without printing secrets.",
        `Supported providers: ${ALL_AUTH_PROVIDERS.join(", ")}.`,
        "",
        "Options:",
        "  --provider <id>     Provider to authenticate",
        "  --api-key <key>     Store an API key directly (or set the provider's env var)",
        "  --token <token>     Store a bearer token",
        ...(isApiKeyOnlyProvider(rawProvider) ? ["  (Anthropic takes an API key only: Omega does not sign in to Claude plans)"] : ["  --oauth, --pkce     Authenticate with OAuth 2.0 PKCE"]),
        ...(isApiKeyOnlyProvider(rawProvider) ? [] : ["  --device            Authenticate with OAuth 2.0 device flow"]),
        "  --base-url <url>    Custom API/gateway base URL",
        "  --account <label>   Optional account label",
        "  --json              Emit machine-readable JSON output",
        "  -h, --help          Show this usage message without modifying credentials",
        ""
      ].join("\n")
    );
    return 0;
  }

  if (!rawProvider) {
    const msg = `Missing provider value. Use --provider <${ALL_AUTH_PROVIDERS.join("|")}>.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  }

  const provider = normalizeProviderId(rawProvider);
  if (!provider) {
    const msg = `Unsupported provider "${rawProvider}". Supported providers: ${ALL_AUTH_PROVIDERS.join(", ")}.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  }

  const profile = MULTI_PROVIDER_PROFILES[provider];
  const apiKeyFlag = valueAfter(args, "--api-key") ?? valueAfter(args, "--key");
  const tokenFlag = valueAfter(args, "--token");
  const useDevice = args.includes("--device");
  const usePkce = args.includes("--oauth") || args.includes("--pkce");
  const orgFlag = valueAfter(args, "--org") ?? env["OMEGA_ORG_ID"]?.trim();
  const managedLoginMethod: ManagedLoginMethod =
    (apiKeyFlag !== undefined || tokenFlag !== undefined)
      ? "api-key"
      : useDevice
        ? "oauth-device"
        : usePkce
          ? "oauth-browser"
          : provider === "future-agi"
            ? "gateway"
            : "api-key";
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    const msg = `Managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, blockedByManagedSettings: true, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }
  const managedAuthCheck = checkManagedLoginPolicy(
    loadedManaged.settings,
    {
      method: managedLoginMethod,
      provider,
      ...(orgFlag !== undefined && orgFlag.length > 0 ? { orgId: orgFlag } : {})
    }
  );
  if (!managedAuthCheck.allowed) {
    const msg = managedAuthCheck.reason;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }
  const baseUrl = valueAfter(args, "--base-url") ?? valueAfter(args, "--gateway-url");
  const accountLabel = valueAfter(args, "--account");
  const clientId = valueAfter(args, "--client-id") ?? env[profile.clientIdEnvVar]?.trim();
  const authorizeUrl =
    valueAfter(args, "--authorize-url") ??
    env[`OMEGA_OAUTH_${provider.toUpperCase().replace(/-/gu, "_")}_AUTHORIZE_URL`]?.trim() ??
    profile.authorizeUrl;
  const tokenUrl =
    valueAfter(args, "--token-url") ??
    env[`OMEGA_OAUTH_${provider.toUpperCase().replace(/-/gu, "_")}_TOKEN_URL`]?.trim() ??
    profile.tokenUrl;
  const deviceUrl =
    valueAfter(args, "--device-url") ??
    env[`OMEGA_OAUTH_${provider.toUpperCase().replace(/-/gu, "_")}_DEVICE_URL`]?.trim() ??
    profile.deviceAuthorizationUrl;
  const scopesArg = valueAfter(args, "--scopes");
  const scopes = scopesArg ? scopesArg.split(/[\s,]+/u).filter(Boolean) : profile.defaultScopes;

  // For `future-agi` with `--device` and no custom OAuth client ID, delegate directly to Gateway device login.
  if (provider === "future-agi" && !usePkce && !tokenFlag && !clientId) {
    const stripped = args.filter((a, i) => a !== "--provider" && args[i - 1] !== "--provider" && !a.startsWith("--provider="));
    return gatewayLoginCommand(stripped, {
      stdout: io.stdout,
      ...(io.stderr !== undefined ? { stderr: io.stderr } : {}),
      env,
      ...(io.isTty !== undefined ? { isTty: io.isTty } : {}),
      ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      ...(io.openBrowser !== undefined ? { openBrowser: io.openBrowser } : {}),
      ...(io.sleep !== undefined ? { sleep: io.sleep } : {})
    });
  }

  // 1. Direct API-Key / Bearer-Token connect (never echoes token).
  if (apiKeyFlag !== undefined || tokenFlag !== undefined || (!usePkce && !useDevice)) {
    const rawSecret =
      apiKeyFlag ??
      tokenFlag ??
      env[profile.apiKeyEnvVar]?.trim() ??
      (provider === "future-agi" ? env["AGENTCC_API_KEY"]?.trim() : undefined);
    if (!rawSecret) {
      const msg = isApiKeyOnlyProvider(provider)
        ? `No credential provided for ${profile.label}. Pass --api-key <key> or set ${profile.apiKeyEnvVar}. ` +
          `${profile.label} takes an API key only: Omega does not sign in to Claude plans.`
        : `No credential provided for ${profile.label}. Pass --api-key <key>, --token <token>, ` +
          `set ${profile.apiKeyEnvVar}, or use --oauth / --device with --client-id <id>.`;
      if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      else writeErr(io, `${msg}\n`);
      return 1;
    }
    try {
      const saved = connectProviderWithToken({
        provider,
        token: rawSecret,
        authMethod: tokenFlag !== undefined ? "bearer_token" : "api_key",
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(accountLabel !== undefined ? { accountLabel } : {}),
        setActive: true,
        env
      });
      // Mirror standard Connect vendors into connect.json so whoami, auth status, provider check,
      // and omega chat immediately agree with `omega login --provider`.
      const connectVendor = vendorForBackend(provider);
      if (connectVendor !== undefined) {
        try {
          const connectStore = new OmegaConnectStore({ env });
          await connectStore.setCredential({
            vendor: connectVendor,
            authMode: "apiKey",
            secret: new RedactedSecret(rawSecret, `${connectVendor}-apiKey`),
            source: "login",
            ...(baseUrl !== undefined ? { meta: { baseUrl } } : {})
          });
        } catch {
          // Keep auth.json save intact even if connect.json is locked or read-only.
        }
      }
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: true, filePath: saved.filePath, provider: saved.summary }, null, 2)}\n`);
      } else {
        writeOut(
          io,
          [
            `✓ Connected ${saved.summary.label} (${saved.summary.authMethod})`,
            `  Token  : ${saved.summary.maskedToken} (masked — never echoed)`,
            `  Active : yes`,
            `  Stored : ${saved.filePath} (mode 0600)`,
            ""
          ].join("\n")
        );
      }
      return 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      else writeErr(io, `Connect failed: ${msg}\n`);
      return 1;
    }
  }

  // OAuth (PKCE or device code) is never offered for an API-key-only provider: refuse before any flow starts.
  if (isApiKeyOnlyProvider(provider)) {
    const msg =
      `OAuth sign-in isn't available for ${provider}; use \`omega login --provider ${provider} --api-key <key>\` ` +
      `or set ${profile.apiKeyEnvVar}. Omega does not sign in to Claude plans.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }

  // 2. Standards-compliant OAuth 2.0 Device-Code flow (RFC 8628).
  if (useDevice) {
    if (!clientId || !deviceUrl || !tokenUrl) {
      const msg =
        `OAuth Device-Code flow for ${profile.label} requires --client-id (or ${profile.clientIdEnvVar}), ` +
        `--device-url, and --token-url (never uses spoofed private client credentials).`;
      if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      else writeErr(io, `${msg}\n`);
      return 1;
    }
    try {
      const result = await runStandardDeviceCodeFlow({
        provider,
        deviceAuthorizationUrl: deviceUrl,
        tokenUrl,
        clientId,
        scopes,
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(accountLabel !== undefined ? { accountLabel } : {}),
        env,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.sleep !== undefined ? { sleep: io.sleep } : {}),
        onDevicePrompt: async (info) => {
          if (!json) {
            writeOut(
              io,
              [
                `${profile.label} — OAuth 2.0 Device Authorization`,
                `  1. Open: ${info.verificationUriComplete ?? info.verificationUri}`,
                `  2. Enter code: ${info.userCode}`,
                "  Waiting for authorization...",
                ""
              ].join("\n")
            );
          }
          if (io.onDevicePrompt) await io.onDevicePrompt(info);
        }
      });
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: true, filePath: result.filePath, provider: result.summary }, null, 2)}\n`);
      } else {
        writeOut(
          io,
          [
            `✓ Connected ${result.summary.label} via OAuth 2.0 Device Code`,
            `  Token   : ${result.summary.maskedToken} (refreshable: ${result.summary.hasRefreshToken ? "yes" : "no"})`,
            `  Stored  : ${result.filePath} (mode 0600)`,
            ""
          ].join("\n")
        );
      }
      return 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      else writeErr(io, `OAuth Device-Code login failed: ${msg}\n`);
      return 1;
    }
  }

  // 3. Standards-compliant OAuth 2.0 PKCE flow (RFC 7636 + RFC 8252).
  if (!clientId || !authorizeUrl || !tokenUrl) {
    const msg =
      `OAuth 2.0 PKCE for ${profile.label} requires --client-id (or ${profile.clientIdEnvVar}), ` +
      `--authorize-url, and --token-url (never uses spoofed private client credentials).`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  }

  try {
    const opener =
      args.includes("--no-open")
        ? undefined
        : io.openBrowser ?? (io.isTty ? defaultOpenBrowser : undefined);
    const result = await runStandardOAuthPkceFlow({
      provider,
      authorizeUrl,
      tokenUrl,
      clientId,
      scopes,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(accountLabel !== undefined ? { accountLabel } : {}),
      env,
      ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      ...(opener !== undefined ? { openBrowser: opener } : {}),
      ...(io.onAuthorizeUrl !== undefined ? { onAuthorizeUrl: io.onAuthorizeUrl } : {})
    });
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: true, filePath: result.filePath, provider: result.summary }, null, 2)}\n`);
    } else {
      writeOut(
        io,
        [
          `✓ Connected ${result.summary.label} via OAuth 2.0 PKCE`,
          `  Token   : ${result.summary.maskedToken} (refreshable: ${result.summary.hasRefreshToken ? "yes" : "no"})`,
          `  Stored  : ${result.filePath} (mode 0600)`,
          ""
        ].join("\n")
      );
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `OAuth PKCE login failed: ${msg}\n`);
    return 1;
  }
}

/** Whether `omega auth <args>` targets the Wave-11 multi-provider keyring subcommands (`list|providers|switch|remove|refresh`). */
export function isMultiProviderAuthSubcommand(args: readonly string[]): boolean {
  const first = args[0]?.toLowerCase();
  return first === "list" || first === "providers" || first === "switch" || first === "remove" || first === "refresh";
}

/**
 * CLI handler for:
 *   - `omega auth list [--json]` (alias: `omega auth providers`)
 *   - `omega auth switch <provider> [--json]`
 *   - `omega auth remove <provider> [--json]`
 *   - `omega auth refresh <provider> [--json]`
 */
export async function multiProviderAuthCommand(args: readonly string[], io: MultiProviderCliIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    writeOut(
      io,
      [
        "Usage: omega auth <list|providers|switch|remove|refresh> [provider] [--json]",
        "",
        "Manage multi-provider OAuth/API-key credentials stored in ~/.omega/auth.json:",
        "  omega auth list [--json]                 List all connected auth providers",
        "  omega auth providers [--json]            Alias of `omega auth list`",
        "  omega auth switch <provider> [--json]    Switch the active default provider",
        "  omega auth remove <provider> [--json]    Remove stored credentials for a provider",
        "  omega auth refresh <provider> [--json]   Refresh an OAuth token for a provider",
        ""
      ].join("\n")
    );
    return 0;
  }
  const env = io.env ?? process.env;
  const json = args.includes("--json");
  const sub = args[0]?.toLowerCase() ?? "list";

  if (sub === "list" || sub === "providers") {
    const keyring = loadAuthKeyring(env);
    const summaries = listProviderSummaries(env);
    if (json) {
      writeOut(
        io,
        `${JSON.stringify({ ok: true, activeProvider: keyring.activeProvider, providers: summaries }, null, 2)}\n`
      );
      return 0;
    }
    const lines = [
      `Ω Connected Auth Providers (active: ${keyring.activeProvider})`,
      ""
    ];
    for (const s of summaries) {
      const dot = s.connected ? (s.active ? "●" : "◐") : "○";
      const state = s.connected
        ? `${s.authMethod} · ${s.maskedToken}${s.hasRefreshToken ? " · auto-refresh" : ""}${s.active ? " · ACTIVE" : ""}`
        : "not connected";
      lines.push(`  ${dot} ${s.provider.padEnd(16)} ${s.label.padEnd(20)} ${state}`);
    }
    lines.push("", "Commands: `omega login --provider <id>` · `omega auth switch <id>` · `omega auth remove <id>`", "");
    writeOut(io, lines.join("\n"));
    return 0;
  }

  const rawTarget = args.slice(1).find((a) => !a.startsWith("-"));
  const target: AuthProviderId | undefined = normalizeProviderId(rawTarget);
  if (!target) {
    const msg = `Specify a valid provider (${ALL_AUTH_PROVIDERS.join(", ")}).`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  }

  if (sub === "switch") {
    const policyRefusal = checkManagedProviderSwitchPolicy(target, env);
    if (policyRefusal !== undefined) {
      if (json) writeOut(io, `${JSON.stringify({ ok: false, blockedByManagedSettings: true, error: policyRefusal })}\n`);
      else writeErr(io, `${policyRefusal}\n`);
      return 2;
    }
    const res = switchActiveProvider(target, env);
    if (json) {
      writeOut(io, `${JSON.stringify(res, null, 2)}\n`);
      return res.ok ? 0 : 1;
    }
    if (!res.ok) {
      writeErr(io, `${res.error}\n`);
      return 1;
    }
    writeOut(io, `✓ Active provider switched to ${res.activeProvider}\n`);
    return 0;
  }

  if (sub === "remove") {
    const res = removeProviderCredential(target, env);
    if (json) {
      writeOut(io, `${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    writeOut(
      io,
      res.removed
        ? `✓ Removed ${target} credentials from ~/.omega/auth.json (active: ${res.activeProvider}).\n`
        : `Provider ${target} was not connected.\n`
    );
    return 0;
  }

  if (sub === "refresh") {
    try {
      const res = await refreshProviderTokenIfNeeded({
        provider: target,
        force: true,
        env,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
      });
      if (json) {
        writeOut(
          io,
          `${JSON.stringify({ ok: true, refreshed: res.refreshed, reason: res.reason, provider: res.summary }, null, 2)}\n`
        );
        return 0;
      }
      if (res.refreshed && res.summary) {
        writeOut(io, `✓ Refreshed ${res.summary.label} token (${res.summary.maskedToken}).\n`);
      } else {
        writeOut(io, `ℹ No refresh performed for ${target} (${res.reason ?? "up to date"}).\n`);
      }
      return 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      else writeErr(io, `Refresh failed: ${msg}\n`);
      return 1;
    }
  }

  writeErr(io, `Unknown auth subcommand "${sub}".\n`);
  return 1;
}

/** Providers Omega connects with an API key only; `--oauth` / `--pkce` / `--device` are refused for them. */
function isApiKeyOnlyProvider(raw: string | undefined): boolean {
  return normalizeProviderId(raw) === "anthropic";
}

function managedLoginKindForStoredAuthMethod(
  provider: AuthProviderId,
  authMethod: StoredProviderCredential["authMethod"]
): string {
  if (authMethod === "oauth_pkce") return "oauth-browser";
  if (authMethod === "oauth_device") return "oauth-device";
  if (authMethod === "bearer_token" && provider === "future-agi") return "gateway";
  return "api-key";
}

/**
 * Shared managed-policy check for provider switches (`omega auth switch` and the TUI `/auth` panel).
 * Checks fail-closed state, passes the stored credential's login method into `checkManagedLoginPolicy`,
 * and refuses on `models` only when the target vendor has no permitted model.
 */
export function checkManagedProviderSwitchPolicy(
  target: string,
  env: NodeJS.ProcessEnv | undefined
): string | undefined {
  const effectiveEnv = env ?? process.env;
  const loaded = loadManagedSettings(effectiveEnv);
  if (loaded.failClosed === true) {
    return `Provider switch blocked: managed settings failed closed (${loaded.errors.join("; ") || "malformed admin file"}).`;
  }
  const normalizedTarget = normalizeProviderId(target);
  const effectiveTarget = normalizedTarget ?? target;
  const storedCred = normalizedTarget !== undefined ? loadAuthKeyring(effectiveEnv).providers[normalizedTarget] : undefined;
  const connectAuthKind =
    storedCred !== undefined && normalizedTarget !== undefined
      ? managedLoginKindForStoredAuthMethod(normalizedTarget, storedCred.authMethod)
      : undefined;
  const method = inferActiveManagedLoginMethod({
    backend: effectiveTarget,
    env: effectiveEnv,
    ...(connectAuthKind !== undefined ? { connectAuthKind } : {})
  });
  const orgId = effectiveEnv.OMEGA_ORG_ID?.trim();
  const loginCheck = checkManagedLoginPolicy(loaded.settings, {
    ...(method !== undefined ? { method } : {}),
    provider: effectiveTarget,
    ...(orgId !== undefined && orgId.length > 0 ? { orgId } : {})
  });
  if (!loginCheck.allowed) return loginCheck.reason;
  const vendor = vendorForBackend(effectiveTarget);
  if (vendor !== undefined) {
    const envModel = effectiveEnv[VENDOR_PROFILES[vendor].modelEnv]?.trim();
    const candidates = [
      DEFAULT_MODELS[vendor],
      ...modelAliasTargets(vendor),
      ...(envModel !== undefined && envModel.length > 0 ? [canonicalizeModelAlias(vendor, envModel)] : [])
    ];
    const modelCheck = checkManagedProviderHasPermittedModel(loaded.settings, vendor, candidates);
    if (!modelCheck.allowed) return modelCheck.reason;
  }
  return undefined;
}

// Imported last (imports are hoisted) so cited line numbers above stay put.
import { checkManagedProviderHasPermittedModel, inferActiveManagedLoginMethod } from "../chat/managed-settings.js";
import { canonicalizeModelAlias, modelAliasTargets } from "../connect/model-aliases.js";
import { DEFAULT_MODELS, VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import type { StoredProviderCredential } from "./keyring.js";
