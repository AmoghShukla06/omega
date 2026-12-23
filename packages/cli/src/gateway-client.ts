import {
  normalizeGatewayUrl,
  type GatewayAuthOrgProfile,
  type GatewayAuthUserProfile,
  type GatewayMonthlyQuota
} from "./gateway-auth-store.js";
import { FUTURE_AGI_TOPUP_URL } from "./auth/plans.js";

export interface GatewayDeviceStartResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export type GatewayDevicePollResponse =
  | { readonly status: "authorization_pending"; readonly interval: number }
  | { readonly status: "expired"; readonly error?: string }
  | { readonly status: "invalid"; readonly error?: string }
  | {
      readonly status: "approved";
      readonly accessToken: string;
      readonly tokenType: string;
      readonly expiresIn?: number;
      readonly expiresAt?: string;
      readonly user: GatewayAuthUserProfile;
      readonly org: GatewayAuthOrgProfile;
      readonly balanceUsd?: number;
      readonly monthlySpendUsd?: number;
      readonly monthlyLimitUsd?: number;
      readonly monthlyLimitSource?: string;
      readonly plan?: string;
      readonly gatewayUrl?: string;
    };

export interface GatewayWhoamiResponse {
  readonly authenticated: true;
  readonly kind: string;
  readonly user: GatewayAuthUserProfile;
  readonly org: GatewayAuthOrgProfile;
  readonly plan: string;
  readonly balanceUsd: number;
  readonly monthlySpendUsd: number;
  /** Effective monthly ceiling after the Gateway applies plan/workspace/key caps. */
  readonly monthlyLimitUsd?: number;
  readonly monthlyLimitSource?: string;
  readonly topUpUrl?: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: string;
  readonly gatewayUrl?: string;
}

export interface GatewayCreditTransactionView {
  readonly id: string;
  readonly type: "topup" | "usage";
  readonly amountUsd: number;
  readonly balanceAfterUsd: number;
  readonly createdAt: string;
  readonly model?: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly note?: string;
}

export interface GatewayCreditsResponse {
  readonly orgId: string;
  readonly plan: string;
  readonly currency: string;
  readonly balanceUsd: number;
  readonly monthlySpendUsd: number;
  /** Effective monthly ceiling, if the Gateway exposes plan/workspace/key caps. */
  readonly monthlyLimitUsd?: number;
  readonly monthlyLimitSource?: string;
  readonly reservedUsd?: number;
  readonly topUpUrl: string;
  readonly transactions: readonly GatewayCreditTransactionView[];
}

export interface GatewayCatalogModel {
  readonly id: string;
  readonly provider: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly pricing?: {
    readonly inputPerM: number;
    readonly outputPerM: number;
  };
  readonly capabilities?: readonly string[];
  readonly description?: string;
}

export interface GatewayCatalogTool {
  readonly id: string;
  readonly name: string;
  readonly connector: string;
  readonly category: string;
  readonly description: string;
}

export interface GatewayClientOptions {
  readonly gatewayUrl: string;
  readonly accessToken?: string;
  readonly fetchImpl?: typeof fetch;
}

function authHeaders(accessToken?: string): Record<string, string> {
  return accessToken ? { authorization: `Bearer ${accessToken}` } : {};
}

const DEFAULT_TOP_UP_URL = FUTURE_AGI_TOPUP_URL;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function unwrapEnvelope(body: unknown): Record<string, unknown> | undefined {
  if (!isRecord(body)) return undefined;
  const data = ownProp(body, "data");
  if (isRecord(data)) return data;
  const result = ownProp(body, "result");
  if (isRecord(result)) return result;
  return body;
}

function balanceUsdFromCallerKey(data: Record<string, unknown>): number {
  const credits = ownProp(data, "credits");
  if (isRecord(credits)) {
    const direct = asNumber(ownProp(credits, "balance_usd")) ?? asNumber(ownProp(credits, "balanceUsd"));
    if (direct !== undefined) return direct;
    const micros = asNumber(ownProp(credits, "balance_micros")) ?? asNumber(ownProp(credits, "balanceMicros"));
    if (micros !== undefined) return micros / 1_000_000;
  }
  return asNumber(ownProp(data, "balance_usd")) ?? asNumber(ownProp(data, "balanceUsd")) ?? 0;
}

type MonthlyLimitDetails = Readonly<{ limitUsd: number; source: string }>;

function monthlyLimitFromRecord(data: Record<string, unknown>): MonthlyLimitDetails | undefined {
  const candidates: MonthlyLimitDetails[] = [];
  const add = (value: unknown, source: string): void => {
    const limitUsd = asNumber(value);
    if (limitUsd !== undefined && limitUsd >= 0) candidates.push({ limitUsd, source });
  };
  const addRecord = (value: unknown, source: string, keys: readonly string[]): void => {
    if (!isRecord(value)) return;
    for (const key of keys) {
      const candidate = asNumber(ownProp(value, key));
      if (candidate !== undefined) {
        add(candidate, source);
        return;
      }
    }
  };

  const explicitSource = asString(ownProp(data, "monthly_limit_source")) ?? asString(ownProp(data, "monthlyLimitSource"));
  add(ownProp(data, "monthly_limit_usd"), explicitSource ?? "monthly cap");
  add(ownProp(data, "monthlyLimitUsd"), explicitSource ?? "monthly cap");
  add(ownProp(data, "monthly_spend_limit_usd"), "workspace cap");
  add(ownProp(data, "monthlySpendLimitUsd"), "workspace cap");
  add(ownProp(data, "monthly_cap_usd"), "workspace cap");
  add(ownProp(data, "monthlyCapUsd"), "workspace cap");
  const topLevelCents = asNumber(ownProp(data, "monthly_console_allowance_usd_cents")) ?? asNumber(ownProp(data, "monthlyConsoleAllowanceUsdCents"));
  if (topLevelCents !== undefined && topLevelCents >= 0) candidates.push({ limitUsd: topLevelCents / 100, source: "plan allowance" });
  const plan = ownProp(data, "plan");
  addRecord(plan, "plan allowance", ["monthly_console_allowance_usd", "monthlyAllowanceUsd", "monthly_limit_usd", "monthlyLimitUsd"]);
  if (isRecord(plan)) {
    const cents = asNumber(ownProp(plan, "monthly_console_allowance_usd_cents")) ?? asNumber(ownProp(plan, "monthlyConsoleAllowanceUsdCents"));
    if (cents !== undefined && cents >= 0) candidates.push({ limitUsd: cents / 100, source: "plan allowance" });
  }
  const org = ownProp(data, "organization") ?? ownProp(data, "org");
  for (const [value, source] of [[ownProp(data, "personal"), "personal cap"], [ownProp(data, "account"), "personal cap"], [ownProp(data, "user"), "personal cap"]] as const) {
    addRecord(value, source, ["monthly_spend_limit_usd", "monthlySpendLimitUsd", "monthly_cap_usd", "monthlyCapUsd"]);
  }
  if (isRecord(org)) {
    add(ownProp(org, "monthly_spend_limit_usd"), "workspace cap");
    add(ownProp(org, "monthlySpendLimitUsd"), "workspace cap");
    const settings = ownProp(org, "settings");
    if (isRecord(settings)) {
      add(ownProp(settings, "monthly_spend_limit_usd"), "workspace cap");
      add(ownProp(settings, "monthlySpendLimitUsd"), "workspace cap");
    }
  }
  const gateway = ownProp(data, "gateway");
  addRecord(gateway, "workspace cap", ["monthly_limit_usd", "monthlyLimitUsd", "monthly_spend_limit_usd", "monthlySpendLimitUsd"]);
  const budget = ownProp(data, "budget");
  if (isRecord(budget)) {
    const period = (asString(ownProp(budget, "period")) ?? "monthly").toLowerCase();
    if (period === "month" || period === "monthly") {
      addRecord(budget, "Gateway budget", ["limit_usd", "limitUsd"]);
      const micros = asNumber(ownProp(budget, "limit_micros")) ?? asNumber(ownProp(budget, "limitMicros"));
      if (micros !== undefined && micros >= 0) candidates.push({ limitUsd: micros / 1_000_000, source: "Gateway budget" });
    }
  }
  return candidates.length > 0
    ? candidates.reduce((lowest, candidate) => candidate.limitUsd < lowest.limitUsd ? candidate : lowest)
    : undefined;
}

/** Convert a server-reported monthly ceiling and spend into one display-safe quota row. */
export function gatewayMonthlyQuota(
  limitUsd: number | undefined,
  spentUsd: number | undefined,
  source = "monthly cap"
): GatewayMonthlyQuota | undefined {
  if (limitUsd === undefined || !Number.isFinite(limitUsd) || limitUsd < 0) return undefined;
  const spent = spentUsd !== undefined && Number.isFinite(spentUsd) ? Math.max(0, spentUsd) : 0;
  const remaining = Math.max(0, limitUsd - spent);
  return {
    ceilingUsd: limitUsd,
    spentUsd: spent,
    remainingUsd: remaining,
    source,
    warning: remaining === 0 || (limitUsd > 0 && remaining / limitUsd <= 0.1)
  };
}

function monthlyFields(details: MonthlyLimitDetails | undefined): Pick<GatewayWhoamiResponse, "monthlyLimitUsd" | "monthlyLimitSource"> {
  return details === undefined
    ? {}
    : { monthlyLimitUsd: details.limitUsd, monthlyLimitSource: details.source };
}

function mapCallerKeyToWhoami(body: unknown, base: string): GatewayWhoamiResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const id = asString(ownProp(data, "id"));
  const keyPrefix = asString(ownProp(data, "key_prefix"));
  const status = asString(ownProp(data, "status"));
  // Recognize real agentcc-gateway GET /v1/key payload shape.
  if (!id && !keyPrefix && !status) return undefined;
  const owner = asString(ownProp(data, "owner"));
  const keyName = asString(ownProp(data, "name"));
  const orgId = asString(ownProp(data, "org_id")) ?? "org_default";
  const orgName = asString(ownProp(data, "org_name")) ?? orgId;
  const isManaged = ownProp(data, "is_managed") === true;
  const keyType = asString(ownProp(data, "key_type")) ?? "api_key";
  const plan = asString(ownProp(data, "plan")) ?? (isManaged ? "managed" : keyType);
  const balanceUsd = balanceUsdFromCallerKey(data);
  const monthlySpendUsd = asNumber(ownProp(data, "monthly_spend_usd")) ?? asNumber(ownProp(data, "monthlySpendUsd")) ?? 0;
  const monthlyLimit = monthlyLimitFromRecord(data);
  const rawScopes = ownProp(data, "allowed_models");
  const scopes = Array.isArray(rawScopes)
    ? rawScopes.filter((item): item is string => typeof item === "string")
    : undefined;
  const expiresAt = asString(ownProp(data, "expires_at")) ?? asString(ownProp(data, "expiresAt"));
  const email = owner && owner.includes("@") ? owner : (owner ?? keyName ?? `${keyPrefix ?? "gateway"}@futureagi.com`);
  const displayName = keyName ?? owner ?? "Future AGI Gateway Key";
  return {
    authenticated: true,
    kind: keyType,
    user: { id: id ?? "key_gateway", email, name: displayName },
    org: { id: orgId, name: orgName, plan },
    plan,
    balanceUsd,
    monthlySpendUsd,
    ...monthlyFields(monthlyLimit),
    topUpUrl: DEFAULT_TOP_UP_URL,
    ...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    gatewayUrl: base
  };
}

function mapCallerKeyToCredits(body: unknown): GatewayCreditsResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const id = asString(ownProp(data, "id"));
  const keyPrefix = asString(ownProp(data, "key_prefix"));
  const status = asString(ownProp(data, "status"));
  if (!id && !keyPrefix && !status) return undefined;
  const orgId = asString(ownProp(data, "org_id")) ?? "org_default";
  const isManaged = ownProp(data, "is_managed") === true;
  const keyType = asString(ownProp(data, "key_type")) ?? "api_key";
  const plan = asString(ownProp(data, "plan")) ?? (isManaged ? "managed" : keyType);
  const budget = ownProp(data, "budget");
  const currency = (isRecord(budget) ? asString(ownProp(budget, "currency")) : undefined) ?? "USD";
  const balanceUsd = balanceUsdFromCallerKey(data);
  const monthlySpendUsd = asNumber(ownProp(data, "monthly_spend_usd")) ?? asNumber(ownProp(data, "monthlySpendUsd")) ?? 0;
  const monthlyLimit = monthlyLimitFromRecord(data);
  return {
    orgId,
    plan,
    currency,
    balanceUsd,
    monthlySpendUsd,
    ...monthlyFields(monthlyLimit),
    topUpUrl: DEFAULT_TOP_UP_URL,
    transactions: []
  };
}

function mapDjangoUserInfoToWhoami(
  body: unknown,
  base: string,
  creditsSummary?: {
    readonly balanceUsd: number;
    readonly monthlySpendUsd: number;
    readonly plan?: string;
    readonly monthlyLimitUsd?: number;
    readonly monthlyLimitSource?: string;
  }
): GatewayWhoamiResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const email = asString(ownProp(data, "email"));
  const id = asString(ownProp(data, "id")) ?? (typeof ownProp(data, "id") === "number" ? String(ownProp(data, "id")) : undefined);
  if (!email && !id) return undefined;
  const firstName = asString(ownProp(data, "first_name")) ?? "";
  const lastName = asString(ownProp(data, "last_name")) ?? "";
  const fullName = asString(ownProp(data, "full_name")) ?? ([firstName, lastName].filter(Boolean).join(" ") || email || "Future AGI User");
  const orgObj = ownProp(data, "organization");
  const orgRecord = isRecord(orgObj) ? orgObj : undefined;
  const orgId = (orgRecord ? asString(ownProp(orgRecord, "id")) : undefined) ?? "org_default";
  const orgName =
    (orgRecord ? asString(ownProp(orgRecord, "display_name")) ?? asString(ownProp(orgRecord, "name")) : undefined) ??
    "Future AGI";
  const plan = creditsSummary?.plan ?? asString(ownProp(data, "organization_role")) ?? "managed";
  return {
    authenticated: true,
    kind: "account",
    user: { id: id ?? "usr_account", email: email ?? "account@example.com", name: fullName },
    org: { id: orgId, name: orgName, plan },
    plan,
    balanceUsd: creditsSummary?.balanceUsd ?? 0,
    monthlySpendUsd: creditsSummary?.monthlySpendUsd ?? 0,
    ...(creditsSummary?.monthlyLimitUsd !== undefined ? { monthlyLimitUsd: creditsSummary.monthlyLimitUsd } : {}),
    ...(creditsSummary?.monthlyLimitSource !== undefined ? { monthlyLimitSource: creditsSummary.monthlyLimitSource } : {}),
    topUpUrl: DEFAULT_TOP_UP_URL,
    gatewayUrl: base
  };
}

function normalizeCreditsResponse(body: unknown): GatewayCreditsResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const balanceUsd = asNumber(ownProp(data, "balanceUsd")) ?? asNumber(ownProp(data, "balance_usd"));
  const monthlySpendUsd = asNumber(ownProp(data, "monthlySpendUsd")) ?? asNumber(ownProp(data, "monthly_spend_usd"));
  const orgId = asString(ownProp(data, "orgId")) ?? asString(ownProp(data, "org_id"));
  const plan = asString(ownProp(data, "plan"));
  const currency = asString(ownProp(data, "currency"));
  if (balanceUsd === undefined || monthlySpendUsd === undefined || orgId === undefined || plan === undefined || currency === undefined) return undefined;
  const limit = monthlyLimitFromRecord(data);
  const reservedUsd = asNumber(ownProp(data, "reservedUsd"));
  const transactions = Array.isArray(ownProp(data, "transactions")) ? ownProp(data, "transactions") as readonly GatewayCreditTransactionView[] : [];
  return {
    orgId,
    plan,
    currency,
    balanceUsd,
    monthlySpendUsd,
    ...monthlyFields(limit),
    ...(reservedUsd !== undefined ? { reservedUsd } : {}),
    topUpUrl: asString(ownProp(data, "topUpUrl")) ?? DEFAULT_TOP_UP_URL,
    transactions
  };
}

function mapDjangoManagedCredits(
  body: unknown,
  entriesBody?: unknown
): GatewayCreditsResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const availableUsd = asNumber(ownProp(data, "available_usd"));
  const settledSpendUsd = asNumber(ownProp(data, "settled_spend_usd"));
  const gatewayObj = ownProp(data, "gateway");
  const gatewayRec = isRecord(gatewayObj) ? gatewayObj : undefined;
  const gwAvailable = gatewayRec ? asNumber(ownProp(gatewayRec, "available_usd")) : undefined;
  const gwSpent = gatewayRec ? asNumber(ownProp(gatewayRec, "spent_usd")) : undefined;
  const gwHeld = gatewayRec ? asNumber(ownProp(gatewayRec, "held_usd")) : undefined;
  const monthlyLimit = monthlyLimitFromRecord(data);
  if (availableUsd === undefined && gwAvailable === undefined && ownProp(data, "enabled") === undefined) {
    return undefined;
  }
  const enabled = ownProp(data, "enabled") === true;
  const transactions: GatewayCreditTransactionView[] = [];
  const entriesContainer = unwrapEnvelope(entriesBody);
  const rawItems = entriesContainer
    ? ownProp(entriesContainer, "entries") ?? ownProp(entriesContainer, "results") ?? (Array.isArray(entriesBody) ? entriesBody : undefined)
    : Array.isArray(entriesBody)
      ? entriesBody
      : undefined;
  if (Array.isArray(rawItems)) {
    for (const item of rawItems) {
      if (!isRecord(item)) continue;
      const amount = asNumber(ownProp(item, "amount_usd")) ?? 0;
      const kind = asString(ownProp(item, "kind")) ?? (amount >= 0 ? "topup" : "usage");
      const model = asString(ownProp(item, "model"));
      const provider = asString(ownProp(item, "provider"));
      transactions.push({
        id: asString(ownProp(item, "id")) ?? `tx_${transactions.length + 1}`,
        type: amount >= 0 ? "topup" : "usage",
        amountUsd: amount,
        balanceAfterUsd: availableUsd ?? gwAvailable ?? 0,
        createdAt: asString(ownProp(item, "occurred_at")) ?? new Date(0).toISOString(),
        ...(model !== undefined ? { model } : {}),
        ...(provider !== undefined && model === undefined ? { note: `${kind} (${provider})` } : { note: kind })
      });
    }
  }
  return {
    orgId: asString(ownProp(data, "org_id")) ?? "org_default",
    plan: enabled ? "managed" : "free",
    currency: "USD",
    balanceUsd: gwAvailable ?? availableUsd ?? 0,
    monthlySpendUsd: gwSpent ?? settledSpendUsd ?? 0,
    ...monthlyFields(monthlyLimit),
    ...(gwHeld !== undefined ? { reservedUsd: gwHeld } : {}),
    topUpUrl: DEFAULT_TOP_UP_URL,
    transactions
  };
}

export async function startGatewayDeviceAuth(
  options: GatewayClientOptions
): Promise<GatewayDeviceStartResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const res = await fetchFn(`${base}/v1/auth/device/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  });
  if (res.status === 401 || res.status === 404 || res.status === 405) {
    throw new Error(
      `Gateway device login is not available on ${base} (HTTP ${res.status}). ` +
        `Create a Gateway API key in Future AGI (AI Gateway > API Keys) and run: omega login --api-key <key> --gateway-url ${base}`
    );
  }
  if (!res.ok) {
    throw new Error(`Gateway device login start failed (HTTP ${res.status}).`);
  }
  return (await res.json()) as GatewayDeviceStartResponse;
}

export async function pollGatewayDeviceAuth(
  options: GatewayClientOptions & { readonly deviceCode: string }
): Promise<GatewayDevicePollResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const res = await fetchFn(`${base}/v1/auth/device/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode: options.deviceCode })
  });
  if (res.status === 202) {
    const body = (await res.json().catch(() => ({}))) as { interval?: number };
    return { status: "authorization_pending", interval: body.interval ?? 2 };
  }
  if (res.status === 410) {
    return { status: "expired", error: "expired_token" };
  }
  if (!res.ok) {
    return { status: "invalid", error: `http_${res.status}` };
  }
  const body = (await res.json()) as GatewayDevicePollResponse;
  return body;
}

export async function fetchGatewayWhoami(
  options: GatewayClientOptions
): Promise<GatewayWhoamiResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const headers = authHeaders(options.accessToken);

  // 1. Real Future AGI release gateway (`agentcc-gateway`): GET /v1/key
  const keyRes = await fetchFn(`${base}/v1/key`, { method: "GET", headers });
  if (keyRes.status === 401) {
    throw new Error("Unauthorized: Gateway session token or API key is invalid or expired.");
  }
  if (keyRes.ok) {
    const mapped = mapCallerKeyToWhoami(await keyRes.json().catch(() => undefined), base);
    if (mapped) return mapped;
  }

  // 2. Hosted/session gateway contract: GET /v1/auth/whoami
  let lastStatus = keyRes.status;
  if (keyRes.status === 404 || keyRes.status === 405) {
    const whoamiRes = await fetchFn(`${base}/v1/auth/whoami`, { method: "GET", headers });
    if (whoamiRes.status === 401) {
      throw new Error("Unauthorized: Gateway session token or API key is invalid or expired.");
    }
    if (whoamiRes.ok) {
      const body = await whoamiRes.json().catch(() => undefined);
      const data = unwrapEnvelope(body);
      if (data) {
        const mapped = {
          ...(body as GatewayWhoamiResponse),
          ...(monthlyFields(monthlyLimitFromRecord(data)))
        };
        return mapped;
      }
    }
    lastStatus = whoamiRes.status;

    // 3. Future AGI Django API backend: GET /accounts/user-info/ (+ /agentcc/managed-credits/)
    if (whoamiRes.status === 404 || whoamiRes.status === 405) {
      const userRes = await fetchFn(`${base}/accounts/user-info/`, { method: "GET", headers });
      if (userRes.status === 401) {
        throw new Error("Unauthorized: Gateway session token or API key is invalid or expired.");
      }
      if (userRes.ok) {
        const userBody = await userRes.json().catch(() => undefined);
        let creditSummary: { readonly balanceUsd: number; readonly monthlySpendUsd: number; readonly plan?: string } | undefined;
        try {
          const creditsRes = await fetchFn(`${base}/agentcc/managed-credits/`, { method: "GET", headers });
          if (creditsRes.ok) {
            const mappedCredits = mapDjangoManagedCredits(await creditsRes.json().catch(() => undefined));
            if (mappedCredits) {
              creditSummary = {
                balanceUsd: mappedCredits.balanceUsd,
                monthlySpendUsd: mappedCredits.monthlySpendUsd,
                plan: mappedCredits.plan,
                ...(mappedCredits.monthlyLimitUsd !== undefined ? { monthlyLimitUsd: mappedCredits.monthlyLimitUsd } : {}),
                ...(mappedCredits.monthlyLimitSource !== undefined ? { monthlyLimitSource: mappedCredits.monthlyLimitSource } : {})
              };
            }
          }
        } catch {
          // Best-effort balance enrichment.
        }
        const mapped = mapDjangoUserInfoToWhoami(userBody, base, creditSummary);
        if (mapped) return mapped;
      }
      lastStatus = userRes.status;
    }
  }

  throw new Error(`Gateway whoami failed (HTTP ${lastStatus}).`);
}

const DEFAULT_GATEWAY_LOGOUT_TIMEOUT_MS = 5_000;

export async function logoutGatewaySession(
  options: GatewayClientOptions & { readonly timeoutMs?: number }
): Promise<boolean> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const headers = authHeaders(options.accessToken);
  const timeoutMs = options.timeoutMs ?? DEFAULT_GATEWAY_LOGOUT_TIMEOUT_MS;
  const postWithTimeout = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Gateway logout request timed out"));
      }, timeoutMs);
      timer.unref?.();
    });
    const req = Promise.resolve().then(() =>
      fetchFn(url, { method: "POST", headers, signal: controller.signal })
    );
    req.catch(() => undefined);
    try {
      return await Promise.race([req, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    const res = await postWithTimeout(`${base}/v1/auth/logout`);
    if (res.ok) return true;
    if (res.status === 404 || res.status === 405) {
      const accountRes = await postWithTimeout(`${base}/accounts/logout/`);
      return accountRes.ok;
    }
    return false;
  } catch {
    return false;
  }
}

export async function fetchGatewayCredits(
  options: GatewayClientOptions
): Promise<GatewayCreditsResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const headers = authHeaders(options.accessToken);

  // 1. Hosted/session gateway billing route: GET /v1/billing/credits
  const billingRes = await fetchFn(`${base}/v1/billing/credits`, { method: "GET", headers });
  if (billingRes.status === 401) {
    throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
  }
  if (billingRes.ok) {
    const body = await billingRes.json().catch(() => undefined);
    return normalizeCreditsResponse(body) ?? (body as GatewayCreditsResponse);
  }

  let lastStatus = billingRes.status;
  if (billingRes.status === 404 || billingRes.status === 405) {
    // 2. Real Future AGI release gateway (`agentcc-gateway`): GET /v1/key
    const keyRes = await fetchFn(`${base}/v1/key`, { method: "GET", headers });
    if (keyRes.status === 401) {
      throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
    }
    if (keyRes.ok) {
      const mapped = mapCallerKeyToCredits(await keyRes.json().catch(() => undefined));
      if (mapped) return mapped;
    }
    lastStatus = keyRes.status;

    // 3. Future AGI Django API backend: GET /agentcc/managed-credits/ + entries/
    if (keyRes.status === 404 || keyRes.status === 405) {
      const managedRes = await fetchFn(`${base}/agentcc/managed-credits/`, { method: "GET", headers });
      if (managedRes.status === 401) {
        throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
      }
      if (managedRes.ok) {
        const managedBody = await managedRes.json().catch(() => undefined);
        let entriesBody: unknown;
        try {
          const entriesRes = await fetchFn(`${base}/agentcc/managed-credits/entries/?limit=8`, { method: "GET", headers });
          if (entriesRes.ok) {
            entriesBody = await entriesRes.json().catch(() => undefined);
          }
        } catch {
          // Best-effort ledger entries.
        }
        const mapped = mapDjangoManagedCredits(managedBody, entriesBody);
        if (mapped) return mapped;
      }
      lastStatus = managedRes.status;
    }
  }

  throw new Error(`Gateway credits query failed (HTTP ${lastStatus}).`);
}

export async function fetchGatewayModels(
  options: GatewayClientOptions & { readonly query?: string }
): Promise<readonly GatewayCatalogModel[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const qs = options.query ? `?q=${encodeURIComponent(options.query)}` : "";
  const res = await fetchFn(`${base}/v1/models${qs}`, {
    method: "GET",
    headers: authHeaders(options.accessToken)
  });
  if (!res.ok) {
    throw new Error(`Gateway models query failed (HTTP ${res.status}).`);
  }
  const body = (await res.json()) as { data?: readonly GatewayCatalogModel[] };
  return Array.isArray(body.data) ? body.data : [];
}

export async function searchGatewayTools(
  options: GatewayClientOptions & { readonly query?: string; readonly limit?: number }
): Promise<{ readonly total: number; readonly matched: number; readonly tools: readonly GatewayCatalogTool[] }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const query = options.query?.trim() ?? "";
  const limit = options.limit ?? 30;
  const res = query
    ? await fetchFn(`${base}/v1/tools/search`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(options.accessToken) },
        body: JSON.stringify({ query, limit })
      })
    : await fetchFn(`${base}/v1/tools?limit=${limit}`, {
        method: "GET",
        headers: authHeaders(options.accessToken)
      });
  if (!res.ok) {
    throw new Error(`Gateway tools query failed (HTTP ${res.status}).`);
  }
  const body = (await res.json()) as {
    total?: number;
    matched?: number;
    tools?: readonly GatewayCatalogTool[];
  };
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return {
    total: typeof body.total === "number" ? body.total : tools.length,
    matched: typeof body.matched === "number" ? body.matched : tools.length,
    tools
  };
}
