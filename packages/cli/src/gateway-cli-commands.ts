import { defaultOpenBrowser } from "./open-browser.js";
import { CONNECT_VENDORS, vendorEnvApiKey, vendorForBackend } from "./connect/vendor-metadata.js";
import { configuredOAuthProviderIds } from "./connect/providers.js";
import { looksLikePastedCredential } from "./connect/vendor-argument.js";
import { OmegaConnectStore, isUnusedClaudeToken } from "./connect/store.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { getProviderCredential, maskSecret, normalizeProviderId, removeGatewayCredentialOnly, scrubAuthKeyringBackup } from "./auth/keyring.js";
import {
  DEFAULT_GATEWAY_URL,
  loadGatewayAuth,
  loadGatewayAuthStrict,
  normalizeGatewayUrl,
  redactGatewayAuth,
  resolveGatewayAuthPath,
  saveGatewayAuth,
  updateStoredGatewayBalance,
  type StoredGatewayAuth
} from "./gateway-auth-store.js";
import {
  fetchGatewayCredits,
  fetchGatewayWhoami,
  gatewayMonthlyQuota,
  logoutGatewaySession,
  pollGatewayDeviceAuth,
  startGatewayDeviceAuth
} from "./gateway-client.js";

export interface GatewayCliIo {
  readonly stdout: { write(value: string): boolean };
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly isTty?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onDeviceCode?: (info: {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUri: string;
  }) => void | Promise<void>;
}

function writeOut(io: GatewayCliIo, text: string): void {
  io.stdout.write(text);
}

function writeErr(io: GatewayCliIo, text: string): void {
  (io.stderr ?? io.stdout).write(text);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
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
      const candidate = args[i + 1];
      if (candidate === undefined || candidate.startsWith("-")) return undefined;
      return candidate;
    }
  }
  return undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveGatewayUrlFromArgs(args: readonly string[], env: NodeJS.ProcessEnv): string {
  const fromFlag = valueAfter(args, "--gateway-url");
  if (fromFlag) return normalizeGatewayUrl(fromFlag);
  const fromEnv = env["OMEGA_GATEWAY_URL"]?.trim() || env["AGENTCC_BASE_URL"]?.trim();
  if (fromEnv) return normalizeGatewayUrl(fromEnv);
  const stored = loadGatewayAuth(env);
  if (stored?.gatewayUrl) return stored.gatewayUrl;
  return DEFAULT_GATEWAY_URL;
}

function resolveGatewayEnvToken(env: NodeJS.ProcessEnv): string | undefined {
  const candidate = env["AGENTCC_API_KEY"]?.trim() || env["OMEGA_GATEWAY_API_KEY"]?.trim();
  return candidate && candidate.length > 0 ? candidate : undefined;
}

/**
 * Decides whether `omega login <args...>` should run the Future AGI AI Gateway product login
 * (device code / API key / gateway URL) instead of the legacy BYOK vendor login (`omega login openai`).
 */
export function shouldRouteToGatewayLogin(args: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (hasFlag(args, "--gateway-url")) {
    return true;
  }
  const firstPositional = args.find((arg) => !arg.startsWith("-"));
  if (firstPositional !== undefined) {
    const lower = firstPositional.toLowerCase();
    if (lower === "gateway" || lower === "futureagi" || lower === "future-agi") {
      return true;
    }
    // `omega login <vendor> --oauth --device` is a vendor OAuth device-code login, not Gateway login.
    if (vendorForBackend(lower) !== undefined) {
      return false;
    }
  }
  // A vendor named as a flag (`omega login --openai --device`) is a vendor login, not Gateway login.
  if (args.some((arg) => vendorForBackend(/^--([^=]+)$/.exec(arg)?.[1]) !== undefined)) {
    return false;
  }
  // `--device` alone is the Gateway device login; with `--oauth` it is a vendor OAuth flag.
  if (hasFlag(args, "--device") && !hasFlag(args, "--oauth")) {
    return true;
  }
  // `omega login --api-key <key>` with no BYOK vendor targets Future AGI Gateway.
  if (valueAfter(args, "--api-key") !== undefined) {
    return true;
  }
  // If `OMEGA_GATEWAY_URL` is configured and no vendor was named, route bare `omega login` to Gateway.
  if (args.length === 0 && Boolean(env["OMEGA_GATEWAY_URL"]?.trim())) {
    return true;
  }
  return false;
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** `omega login [--api-key <key> | --device | --gateway-url <url>]` */
export async function gatewayLoginCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");

  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega login [--device | --api-key <key>] [--gateway-url <url>] [--json]",
        "",
        "Sign in to Future AGI AI Gateway (stores credentials in ~/.omega/auth.json with 0600 permissions):",
        "  omega login --device                     Browser device-code login (default)",
        "  omega login --api-key <key>              Authenticate with a Future AGI Gateway API key",
        "  omega login --gateway-url <url>          Target a specific Future AGI Gateway URL",
        "  omega login <vendor>                     Connect a BYOK model vendor (openai, anthropic, google, ...)",
        ""
      ].join("\n")
    );
    return 0;
  }

  const gatewayUrl = resolveGatewayUrlFromArgs(args, env);
  const apiKey = valueAfter(args, "--api-key");

  if (apiKey !== undefined) {
    try {
      const whoami = await fetchGatewayWhoami({
        gatewayUrl,
        accessToken: apiKey,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
      });
      const monthlyQuota = gatewayMonthlyQuota(whoami.monthlyLimitUsd, whoami.monthlySpendUsd, whoami.monthlyLimitSource);
      const authPath = saveGatewayAuth(
        {
          gatewayUrl: whoami.gatewayUrl ?? gatewayUrl,
          authMode: "api_key",
          accessToken: apiKey,
          user: whoami.user,
          org: whoami.org,
          cachedBalanceUsd: whoami.balanceUsd,
          cachedMonthlySpendUsd: whoami.monthlySpendUsd,
          ...(monthlyQuota !== undefined ? { monthlyQuota } : {}),
          ...(whoami.topUpUrl !== undefined ? { topUpUrl: whoami.topUpUrl } : {}),
          ...(whoami.expiresAt !== undefined ? { expiresAt: whoami.expiresAt } : {})
        },
        env
      );
      const saved = loadGatewayAuth(env)!;
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: true, authPath, ...redactGatewayAuth(saved) }, null, 2)}\n`);
      } else {
        writeOut(
          io,
          [
            `✓ Logged in to Future AGI AI Gateway (${saved.gatewayUrl})`,
            `  Account : ${saved.user.name} <${saved.user.email}>`,
            `  Org     : ${saved.org.name} (${saved.org.plan} plan)`,
            `  Credits : ${formatUsd(whoami.balanceUsd)} available`,
            `  Stored  : ${authPath} (mode 0600)`,
            ""
          ].join("\n")
        );
      }
      return 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
      } else {
        writeErr(io, `Login failed: ${msg}\n`);
      }
      return 1;
    }
  }

  // Device-code login flow
  try {
    const started = await startGatewayDeviceAuth({
      gatewayUrl,
      ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
    });

    if (!json) {
      writeOut(
        io,
        [
          "Future AGI AI Gateway — Device Login",
          `  1. Open: ${started.verificationUriComplete ?? started.verificationUri}`,
          `  2. Enter code: ${started.userCode}`,
          "  Waiting for approval...",
          ""
        ].join("\n")
      );
    }

    if (io.onDeviceCode) {
      await io.onDeviceCode({
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        verificationUri: started.verificationUriComplete ?? started.verificationUri
      });
    }

    if (!hasFlag(args, "--no-open") && (io.isTty === true || io.openBrowser !== undefined)) {
      const opener = io.openBrowser ?? defaultOpenBrowser;
      await opener(started.verificationUriComplete ?? started.verificationUri);
    }

    const pollIntervalMsRaw = Number(valueAfter(args, "--poll-interval-ms") ?? started.interval * 1000);
    const pollIntervalMs = Number.isFinite(pollIntervalMsRaw) && pollIntervalMsRaw >= 10 ? pollIntervalMsRaw : 1000;
    const timeoutMsRaw = Number(valueAfter(args, "--timeout-ms") ?? started.expiresIn * 1000);
    const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : 600_000;
    const deadline = Date.now() + timeoutMs;
    const sleepFn = io.sleep ?? defaultSleep;

    while (Date.now() < deadline) {
      const polled = await pollGatewayDeviceAuth({
        gatewayUrl,
        deviceCode: started.deviceCode,
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
      });
      if (polled.status === "approved") {
        const monthlyQuota = gatewayMonthlyQuota(polled.monthlyLimitUsd, polled.monthlySpendUsd, polled.monthlyLimitSource);
        const authPath = saveGatewayAuth(
          {
            gatewayUrl: polled.gatewayUrl ?? gatewayUrl,
            authMode: "device",
            accessToken: polled.accessToken,
            user: polled.user,
            org: polled.org,
            ...(polled.balanceUsd !== undefined ? { cachedBalanceUsd: polled.balanceUsd } : {}),
            ...(polled.monthlySpendUsd !== undefined ? { cachedMonthlySpendUsd: polled.monthlySpendUsd } : {}),
            ...(monthlyQuota !== undefined ? { monthlyQuota } : {}),
            ...(polled.expiresAt !== undefined ? { expiresAt: polled.expiresAt } : {})
          },
          env
        );
        const saved = loadGatewayAuth(env)!;
        if (json) {
          writeOut(io, `${JSON.stringify({ ok: true, authPath, ...redactGatewayAuth(saved) }, null, 2)}\n`);
        } else {
          writeOut(
            io,
            [
              `✓ Logged in as ${saved.user.name} <${saved.user.email}> (${saved.org.name} · ${saved.org.plan})`,
              ...(polled.balanceUsd !== undefined ? [`  Credits : ${formatUsd(polled.balanceUsd)} available`] : []),
              `  Gateway : ${saved.gatewayUrl}`,
              `  Stored  : ${authPath} (mode 0600)`,
              ""
            ].join("\n")
          );
        }
        return 0;
      }
      if (polled.status === "expired") {
        const msg = "Device login code expired. Run `omega login --device` to try again.";
        if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      if (polled.status === "invalid") {
        const msg = "Device login code was rejected or already consumed.";
        if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      await sleepFn(pollIntervalMs);
    }

    const msg = "Device login timed out waiting for approval.";
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `Login failed: ${msg}\n`);
    return 1;
  }
}

/**
 * Decides whether `omega logout <args...>` targets a model vendor or `--all` / `--claude-token`
 * instead of the bare Future AGI AI Gateway logout (`omega logout [--json]`).
 */
export function shouldRouteLogoutToAuth(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const configured = new Set<string>(configuredOAuthProviderIds(env));
  let afterDoubleDash = false;
  for (const raw of args) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (!afterDoubleDash && trimmed === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && trimmed.startsWith("-")) {
      const eq = trimmed.indexOf("=");
      const flag = eq > 0 ? trimmed.slice(0, eq) : trimmed;
      if (
        flag === "--all" ||
        flag === "--claude-token" ||
        flag === "--vendor" ||
        flag === "--provider"
      ) {
        return true;
      }
      const bare = flag.startsWith("--") ? flag.slice(2) : "";
      if (bare.length > 0 && eq < 0 && (vendorForBackend(bare) !== undefined || configured.has(bare))) {
        return true;
      }
      continue;
    }
    if (afterDoubleDash && trimmed.startsWith("-")) {
      continue;
    }
    if (trimmed.toLowerCase() !== "gateway") {
      return true;
    }
  }
  return false;
}

const GATEWAY_LOGOUT_KNOWN_FLAGS = new Set(["--json", "--help", "-h", "--yes", "-y"]);

function formatUnknownLogoutFlag(flag: string): string {
  const bare = flag.replace(/^-+/, "");
  if (flag.length <= 32 && /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(flag) && !looksLikePastedCredential(bare)) {
    return flag;
  }
  return "(not shown)";
}

/** `omega logout [--json]` */
export async function gatewayLogoutCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega logout [--json]",
        "",
        "Sign out of Future AGI AI Gateway, revoke the active session, and remove local ~/.omega/auth.json.",
        ""
      ].join("\n")
    );
    return 0;
  }
  for (const arg of args) {
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    if (!GATEWAY_LOGOUT_KNOWN_FLAGS.has(arg)) {
      writeErr(
        io,
        `Warning: ignoring unrecognized logout option ${formatUnknownLogoutFlag(arg)}. Run \`omega logout --help\` for supported flags.\n`
      );
    }
  }
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");
  let existing: StoredGatewayAuth | undefined;
  try {
    existing = loadGatewayAuthStrict(env);
  } catch (error) {
    const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
    const msg = `Could not read auth store (${resolveGatewayAuthPath(env)}): ${detail}`;
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, error: msg })}\n`);
    } else {
      writeErr(io, `${msg}\n`);
    }
    return 1;
  }

  if (!existing) {
    try {
      scrubAuthKeyringBackup("future-agi", env);
    } catch (error) {
      const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
      const msg = `Could not update auth store backup (${resolveGatewayAuthPath(env)}.bak): ${detail}`;
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, error: msg })}\n`);
      } else {
        writeErr(io, `${msg}\n`);
      }
      return 1;
    }
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: true, loggedOut: false, message: "Not logged in." })}\n`);
    } else {
      writeOut(io, "Not currently logged in to Future AGI AI Gateway.\n");
    }
    return 0;
  }

  const revokedRemote = await logoutGatewaySession({
    gatewayUrl: existing.gatewayUrl,
    accessToken: existing.accessToken,
    ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
  });
  let removedLocal = false;
  try {
    removedLocal = removeGatewayCredentialOnly(env);
  } catch (error) {
    const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
    const msg = `Could not update auth store (${resolveGatewayAuthPath(env)}): ${detail}`;
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, revokedRemote, removedLocal: false, error: msg })}\n`);
    } else {
      writeErr(io, `${msg}\n`);
    }
    return 1;
  }
  try {
    scrubAuthKeyringBackup("future-agi", env);
  } catch (error) {
    const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
    const msg = `Could not update auth store backup (${resolveGatewayAuthPath(env)}.bak): ${detail}`;
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: false, loggedOut: false, revokedRemote, removedLocal, error: msg })}\n`);
    } else {
      writeErr(io, `${msg}\n`);
    }
    return 1;
  }

  if (json) {
    writeOut(io, `${JSON.stringify({ ok: true, loggedOut: true, revokedRemote, removedLocal })}\n`);
  } else {
    writeOut(
      io,
      `✓ Logged out from ${existing.org.name} (${existing.user.email}). Local credentials removed.\n`
    );
    if (!revokedRemote) {
      writeErr(
        io,
        "Warning: local gateway credential removed, but remote session revocation failed; the session may still be active on the server.\n"
      );
    }
  }
  return 0;
}

/** `omega whoami [--gateway-url <url>] [--json]` */
export async function gatewayWhoamiCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega whoami [--gateway-url <url>] [--json]",
        "",
        "Show the authenticated Future AGI AI Gateway user, organization, plan, and live credit balance.",
        ""
      ].join("\n")
    );
    return 0;
  }
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");
  const stored = loadGatewayAuth(env);
  const envToken = stored === undefined ? resolveGatewayEnvToken(env) : undefined;
  const accessToken = stored?.accessToken ?? envToken;

  if (!accessToken) {
    const store = new OmegaConnectStore({ env });
    const localProviders: Array<{
      readonly vendor: string;
      readonly source: "store" | "env";
      readonly authMode: string;
      readonly preview?: string;
      readonly envVar?: string;
    }> = [];
    let loadedConnect: Awaited<ReturnType<OmegaConnectStore["load"]>> | undefined;
    try {
      loadedConnect = await store.load();
    } catch {
      loadedConnect = undefined;
    }
    const storedCreds = loadedConnect?.credentials ?? {};
    const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
      ? new OmegaProviderStore({ env })
      : new OmegaProviderStore({ env, dir: store.dir });
    for (const vendor of CONNECT_VENDORS) {
      const cred = Object.hasOwn(storedCreds, vendor) ? storedCreds[vendor] : undefined;
      if (cred !== undefined && !isUnusedClaudeToken(vendor, cred.authMode)) {
        localProviders.push({
          vendor,
          source: "store",
          authMode: cred.authMode,
          preview: cred.secret.preview()
        });
        continue;
      }
      const accounts = (await providerStore.accountsFor(vendor).catch(() => [])).filter((a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1");
      if (accounts.length > 0) {
        localProviders.push({
          vendor,
          source: "store",
          authMode: "apiKey",
          preview: "****"
        });
        continue;
      }
      const authId = normalizeProviderId(vendor);
      const keyringCred = authId !== undefined ? getProviderCredential(authId, env) : undefined;
      if (keyringCred !== undefined && !isUnusedClaudeToken(vendor, keyringCred.authMethod === "oauth_pkce" || keyringCred.authMethod === "oauth_device" ? "oauth" : "apiKey")) {
        localProviders.push({
          vendor,
          source: "store",
          authMode: keyringCred.authMethod,
          preview: maskSecret(keyringCred.accessToken)
        });
        continue;
      }
      const envKey = vendorEnvApiKey(vendor, env);
      if (envKey !== undefined) {
        localProviders.push({
          vendor,
          source: "env",
          authMode: "apiKey",
          envVar: envKey.envVar
        });
      }
    }
    if (localProviders.length > 0) {
      if (json) {
        writeOut(
          io,
          `${JSON.stringify({
            authenticated: true,
            mode: "local-providers",
            gatewayAuthenticated: false,
            storePath: store.file,
            providers: localProviders
          }, null, 2)}\n`
        );
      } else {
        const summary = localProviders
          .map((p) => (p.source === "store" ? `${p.vendor} (${p.authMode}, stored ${p.preview ?? "****"})` : `${p.vendor} (env ${p.envVar})`))
          .join(", ");
        writeOut(
          io,
          [
            "Local model auth (no Future AGI Gateway session):",
            `  Providers  : ${summary}`,
            `  Auth store : ${store.file}`,
            "Run `omega auth status` for full details, or `omega login --api-key <gateway-key>` to sign in to Future AGI Gateway.",
            ""
          ].join("\n")
        );
      }
      return 0;
    }
    if (json) {
      writeOut(io, `${JSON.stringify({ authenticated: false, gatewayAuthenticated: false, providers: [] })}\n`);
    } else {
      writeOut(
        io,
        "Not logged in (no model providers or Future AGI Gateway session configured).\n" +
          "Run `omega setup` or `omega login <vendor> --api-key` to connect a model, or `omega login --api-key <gateway-key>` for Future AGI Gateway.\n"
      );
    }
    return 1;
  }

  const gatewayUrl = valueAfter(args, "--gateway-url")
    ? normalizeGatewayUrl(valueAfter(args, "--gateway-url"))
    : env["OMEGA_GATEWAY_URL"]?.trim()
      ? normalizeGatewayUrl(env["OMEGA_GATEWAY_URL"])
      : stored?.gatewayUrl ?? resolveGatewayUrlFromArgs(args, env);

  try {
    const live = await fetchGatewayWhoami({
      gatewayUrl,
      accessToken,
      ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
    });
    const monthlyQuota = gatewayMonthlyQuota(live.monthlyLimitUsd, live.monthlySpendUsd, live.monthlyLimitSource);
    if (stored !== undefined) {
      updateStoredGatewayBalance(
        {
          balanceUsd: live.balanceUsd,
          monthlySpendUsd: live.monthlySpendUsd,
          ...(monthlyQuota !== undefined ? { monthlyQuota } : {})
        },
        env
      );
    }
    const payload = {
      authenticated: true,
      gatewayUrl: live.gatewayUrl ?? gatewayUrl,
      authMode: stored?.authMode ?? "api_key",
      user: live.user,
      org: live.org,
      plan: live.plan,
      balanceUsd: live.balanceUsd,
      monthlySpendUsd: live.monthlySpendUsd,
      ...(live.monthlyLimitUsd !== undefined ? { monthlyLimitUsd: live.monthlyLimitUsd } : {}),
      ...(live.monthlyLimitSource !== undefined ? { monthlyLimitSource: live.monthlyLimitSource } : {}),
      ...(live.topUpUrl !== undefined ? { topUpUrl: live.topUpUrl } : {})
    };
    if (json) {
      writeOut(io, `${JSON.stringify(payload, null, 2)}\n`);
    } else {
      writeOut(
        io,
        [
          `${live.user.name} <${live.user.email}>`,
          `  Organization : ${live.org.name} (${live.plan} plan)`,
          `  Gateway      : ${payload.gatewayUrl}`,
          `  Credits      : ${formatUsd(live.balanceUsd)} remaining (monthly spend: ${formatUsd(live.monthlySpendUsd)})`,
          ""
        ].join("\n")
      );
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) {
      writeOut(io, `${JSON.stringify({ authenticated: false, error: msg })}\n`);
    } else {
      writeErr(io, `Session check failed: ${msg}\n`);
    }
    return 1;
  }
}

/** `omega credits [--gateway-url <url>] [--json]` */
export async function gatewayCreditsCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(
      io,
      [
        "Usage: omega credits [--gateway-url <url>] [--json]",
        "",
        "Show live Future AGI AI Gateway credit balance, monthly spend, top-up URL, and recent transactions.",
        ""
      ].join("\n")
    );
    return 0;
  }
  const env = io.env ?? process.env;
  const json = hasFlag(args, "--json");
  const stored = loadGatewayAuth(env);
  const envToken = stored === undefined ? resolveGatewayEnvToken(env) : undefined;
  const accessToken = stored?.accessToken ?? envToken;

  if (!accessToken) {
    const msg = "Not logged in to Future AGI AI Gateway. Run `omega login --api-key <gateway-key>` first.";
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  }

  const gatewayUrl = valueAfter(args, "--gateway-url")
    ? normalizeGatewayUrl(valueAfter(args, "--gateway-url"))
    : env["OMEGA_GATEWAY_URL"]?.trim()
      ? normalizeGatewayUrl(env["OMEGA_GATEWAY_URL"])
      : stored?.gatewayUrl ?? resolveGatewayUrlFromArgs(args, env);

  try {
    const credits = await fetchGatewayCredits({
      gatewayUrl,
      accessToken,
      ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {})
    });
    const monthlyQuota = gatewayMonthlyQuota(credits.monthlyLimitUsd, credits.monthlySpendUsd, credits.monthlyLimitSource);
    if (stored !== undefined) {
      updateStoredGatewayBalance(
        {
          balanceUsd: credits.balanceUsd,
          monthlySpendUsd: credits.monthlySpendUsd,
          ...(monthlyQuota !== undefined ? { monthlyQuota } : {})
        },
        env
      );
    }
    if (json) {
      writeOut(io, `${JSON.stringify(credits, null, 2)}\n`);
    } else {
      const orgLabel = stored?.org.name ?? credits.orgId;
      const lines = [
        `Future AGI Gateway Credits — ${orgLabel} (${credits.plan} plan)`,
        `  Balance       : ${formatUsd(credits.balanceUsd)} ${credits.currency}`,
        `  Monthly spend : ${formatUsd(credits.monthlySpendUsd)}`,
        ...(credits.monthlyLimitUsd !== undefined
          ? [`  Monthly limit : ${formatUsd(credits.monthlyLimitUsd)} (${formatUsd(Math.max(0, credits.monthlyLimitUsd - credits.monthlySpendUsd))} remaining · ${credits.monthlyLimitSource ?? "Gateway cap"})`]
          : []),
        `  Top up        : ${credits.topUpUrl}`
      ];
      if (credits.transactions.length > 0) {
        lines.push("", "  Recent transactions:");
        for (const tx of credits.transactions.slice(0, 8)) {
          const sign = tx.amountUsd >= 0 ? "+" : "-";
          const detail = tx.model ?? tx.note ?? tx.type;
          lines.push(`    ${tx.createdAt.slice(0, 19).replace("T", " ")}  ${sign}${formatUsd(Math.abs(tx.amountUsd))}  ${detail}  (bal ${formatUsd(tx.balanceAfterUsd)})`);
        }
      }
      lines.push("");
      writeOut(io, lines.join("\n"));
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `Credits check failed: ${msg}\n`);
    return 1;
  }
}

/** Top-level `omega logout <args...>` dispatch: routes vendor/`--all`/`--claude-token` to `authCommand`, else gateway logout. */
export async function runCliLogoutCommand(args: readonly string[], io: GatewayCliIo): Promise<number> {
  if (shouldRouteLogoutToAuth(args, io.env ?? process.env)) {
    const { authCommand } = await import("./auth-command.js");
    return await authCommand(["logout", ...args], {
      stdout: io.stdout,
      ...(io.stderr !== undefined ? { stderr: io.stderr } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.isTty !== undefined ? { isTty: io.isTty } : {}),
      ...(io.fetchImpl !== undefined ? { fetch: io.fetchImpl } : {})
    });
  }
  return await gatewayLogoutCommand(args, io);
}
