// @omega/managed-client - typed billing control-plane resource (`omega.billing.*`).
//
// This module is intentionally fetch-only and structural. It mirrors the public JSON contract without
// importing `@omega/billing`, keeping the HTTP client browser-safe and the managed billing implementation
// outside the OSS dependency graph.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaJsonValue,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

export type OmegaBillingJsonObject = Readonly<Record<string, OmegaJsonValue>>;

export interface OmegaBillingAccount {
  readonly id: string;
  readonly name?: string;
  readonly createdAt: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingCreateAccountRequest {
  readonly id?: string;
  readonly name?: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingPageQuery {
  readonly limit?: number;
  readonly offset?: number;
}

export interface OmegaBillingAccountsPage extends OmegaBillingPageQuery {
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly items: readonly OmegaBillingAccount[];
}

export type OmegaBillingLimitDimension =
  | "agentProcesses"
  | "sandboxMinutes"
  | "artifactGb"
  | "memoryEvents"
  | "seats"
  | "concurrentTasks";

export interface OmegaBillingPlanLimits {
  readonly agentProcesses: number;
  readonly sandboxMinutes: number;
  readonly artifactGb: number;
  readonly memoryEvents: number;
  readonly seats: number;
  readonly concurrentTasks: number;
}

export interface OmegaBillingPlanFeatures {
  readonly society: boolean;
  readonly modelClasses: readonly ("basic" | "premium" | "all")[];
  readonly chatMessagesPerDay: number;
  readonly monthlyConsoleAllowanceUsdCents: number;
}

export interface OmegaBillingPlan {
  readonly id: string;
  readonly name: string;
  readonly priceUsdMonthly: number;
  readonly pricePerSeatUsdMonthly?: number;
  readonly limits: OmegaBillingPlanLimits;
  readonly overageUsdCents?: Partial<Record<OmegaBillingLimitDimension, number>>;
  readonly provisional: boolean;
  readonly custom?: boolean;
  readonly rank: number;
  readonly plane?: "consumer" | "platform" | "bridge";
  readonly features?: OmegaBillingPlanFeatures;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingPlanCatalog {
  readonly version: string;
  readonly plans: readonly OmegaBillingPlan[];
}

export interface OmegaBillingCreditPack {
  readonly id: string;
  readonly name: string;
  readonly priceUsdCents: number;
  readonly creditCents: number;
  readonly provisional: boolean;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingCreditPackCatalog {
  readonly version: string;
  readonly packs: readonly OmegaBillingCreditPack[];
}

export interface OmegaBillingPeriod {
  readonly start: string;
  readonly end: string;
}

export type OmegaBillingUsageKind = "process_spend" | "sandbox_exec" | "artifact_store" | "task_run";
export type OmegaBillingUsageUnit = "usd" | "token" | "ms" | "byte" | "run";

export interface OmegaBillingRecordUsageRequest {
  readonly kind: OmegaBillingUsageKind;
  readonly quantity: number;
  readonly at: string;
  readonly sourceRef: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingUsageKindTotal {
  readonly quantity: number;
  readonly unit: OmegaBillingUsageUnit;
  readonly events: number;
  readonly distinctSources: number;
}

export interface OmegaBillingAggregatedUsage {
  readonly accountId: string;
  readonly period: OmegaBillingPeriod;
  readonly totals: Record<OmegaBillingUsageKind, OmegaBillingUsageKindTotal>;
}

export interface OmegaBillingEntitlementRequest {
  readonly dimension: OmegaBillingLimitDimension;
  readonly amount: number;
  readonly directUsage?: Partial<Record<OmegaBillingLimitDimension, number>>;
}

export interface OmegaBillingEntitlementAllowed {
  readonly allowed: true;
  readonly dimension: OmegaBillingLimitDimension;
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly warning?: { readonly fractionUsed: number; readonly message: string };
  readonly viaCredits?: boolean;
  readonly overageCents?: number;
  readonly overUnits?: number;
}

export interface OmegaBillingEntitlementDenied {
  readonly allowed: false;
  readonly code: "over_limit" | "unknown_plan" | "corrupt_usage" | "unmetered_dimension";
  readonly dimension: OmegaBillingLimitDimension;
  readonly limit?: number;
  readonly used?: number;
  readonly upgradeHint?: { readonly planId: string; readonly planName: string; readonly limit: number };
  readonly overageCents?: number;
}

export type OmegaBillingEntitlementDecision =
  | OmegaBillingEntitlementAllowed
  | OmegaBillingEntitlementDenied;

export type OmegaBillingSubscriptionStatus =
  | "none"
  | "checkout_pending"
  | "active"
  | "past_due"
  | "canceled";

export interface OmegaBillingSubscription {
  readonly accountId: string;
  readonly status: OmegaBillingSubscriptionStatus;
  readonly planId?: string;
  readonly providerRef?: string;
  readonly updatedAt?: string;
  readonly transitions: number;
}

export interface OmegaBillingCheckout {
  readonly url?: string;
  readonly sessionRef: string;
}

export interface OmegaBillingInvoiceLineItem {
  readonly kind: "subscription" | OmegaBillingUsageKind;
  readonly description: string;
  readonly quantity: number;
  readonly unit: OmegaBillingUsageUnit | "month";
  readonly unitAmountCents: number;
  readonly amountCents: number;
}

export interface OmegaBillingInvoice {
  readonly protocol: "omega-invoice/v0";
  readonly id: string;
  readonly accountId: string;
  readonly planId: string;
  readonly period: OmegaBillingPeriod;
  readonly issuedAt: string;
  readonly currency: "usd";
  readonly lineItems: readonly OmegaBillingInvoiceLineItem[];
  readonly subtotalCents: number;
  readonly totalCents: number;
}

export interface OmegaBillingCreditLedgerEntry {
  readonly protocol: "omega-credit-ledger-log/v0";
  readonly accountId: string;
  readonly kind: "grant" | "debit";
  readonly cents: number;
  readonly at: string;
  readonly idempotencyKey: string;
  readonly packId?: string;
  readonly providerRef?: string;
  readonly reason?: string;
  readonly context?: OmegaBillingJsonObject;
}

export interface OmegaBillingCreditBalance {
  readonly accountId: string;
  readonly balanceCents: number;
  readonly entries: readonly OmegaBillingCreditLedgerEntry[];
  readonly total: number;
}

export interface OmegaBillingToolChargeRequest {
  readonly cents: number;
  readonly kind?: "build" | "call";
  readonly sourceRef: string;
  readonly idempotencyKey: string;
  readonly at?: string;
  readonly connectorId?: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingToolChargeResult {
  readonly ok: true;
  readonly schemaVersion: "omega-billing-tool-charge/v1";
  readonly kind: "build" | "call";
  readonly debitedCents: number;
  readonly balanceCents: number;
  readonly usageRecorded: true;
}

export interface OmegaBillingIntegrity {
  readonly usage: boolean;
  readonly subscription: boolean;
  readonly credits: boolean;
}

/** Billing routes exposed to authenticated SDK consumers. Provider webhooks are deliberately excluded. */
export const BILLING_CLIENT_SURFACE = {
  billing: {
    listPlans: { method: "GET", path: "/billing/plans" },
    listCreditPacks: { method: "GET", path: "/billing/credit-packs" },
    listAccounts: { method: "GET", path: "/billing/accounts" },
    createAccount: { method: "POST", path: "/billing/accounts" },
    startCheckout: { method: "POST", path: "/billing/accounts/:id/checkout" },
    chargeTool: { method: "POST", path: "/billing/accounts/:id/tool-charge" },
    recordUsage: { method: "POST", path: "/billing/accounts/:id/usage" },
    getUsage: { method: "GET", path: "/billing/accounts/:id/usage" },
    checkEntitlement: { method: "POST", path: "/billing/accounts/:id/entitlement" },
    enforceEntitlement: { method: "POST", path: "/billing/accounts/:id/enforce" },
    getSubscription: { method: "GET", path: "/billing/accounts/:id/subscription" },
    getInvoice: { method: "GET", path: "/billing/accounts/:id/invoice" },
    verifyIntegrity: { method: "GET", path: "/billing/accounts/:id/integrity" },
    getCredits: { method: "GET", path: "/billing/accounts/:id/credits" },
    startCreditCheckout: { method: "POST", path: "/billing/accounts/:id/credits/checkout" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** Account, subscription, metering, entitlement, invoice, and prepaid-credit operations. */
export class OmegaBillingResource {
  constructor(private readonly t: OmegaTransport) {}

  listPlans<T = OmegaBillingPlanCatalog>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/billing/plans", ...overrides(options) });
  }

  listCreditPacks<T = OmegaBillingCreditPackCatalog>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/billing/credit-packs", ...overrides(options) });
  }

  listAccounts<T = OmegaBillingAccountsPage>(query: OmegaBillingPageQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/billing/accounts",
      query: { limit: query.limit, offset: query.offset },
      ...overrides(options)
    });
  }

  createAccount<T = OmegaBillingAccount>(body: OmegaBillingCreateAccountRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/billing/accounts", body, ...overrides(options) });
  }

  startCheckout<T = OmegaBillingCheckout>(accountId: string, planId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "checkout"), body: { planId }, ...overrides(options) });
  }

  chargeTool<T = OmegaBillingToolChargeResult>(accountId: string, body: OmegaBillingToolChargeRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: accountPath(accountId, "tool-charge"),
      body,
      idempotencyKey: body.idempotencyKey,
      ...overrides(options)
    });
  }

  recordUsage<T = { readonly recorded: true; readonly accountId: string }>(
    accountId: string,
    body: OmegaBillingRecordUsageRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "usage"), body, ...overrides(options) });
  }

  getUsage<T = OmegaBillingAggregatedUsage>(accountId: string, period: OmegaBillingPeriod, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "usage"), query: periodQuery(period), ...overrides(options) });
  }

  checkEntitlement<T = OmegaBillingEntitlementDecision>(
    accountId: string,
    period: OmegaBillingPeriod,
    body: OmegaBillingEntitlementRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "entitlement"), query: periodQuery(period), body, ...overrides(options) });
  }

  enforceEntitlement<T = { readonly allowed: true; readonly decision: OmegaBillingEntitlementAllowed }>(
    accountId: string,
    period: OmegaBillingPeriod,
    body: OmegaBillingEntitlementRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "enforce"), query: periodQuery(period), body, ...overrides(options) });
  }

  getSubscription<T = OmegaBillingSubscription>(accountId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "subscription"), ...overrides(options) });
  }

  getInvoice<T = OmegaBillingInvoice>(accountId: string, period: OmegaBillingPeriod, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "invoice"), query: periodQuery(period), ...overrides(options) });
  }

  verifyIntegrity<T = OmegaBillingIntegrity>(accountId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "integrity"), ...overrides(options) });
  }

  getCredits<T = OmegaBillingCreditBalance>(accountId: string, query: OmegaBillingPageQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: accountPath(accountId, "credits"),
      query: { limit: query.limit, offset: query.offset },
      ...overrides(options)
    });
  }

  startCreditCheckout<T = OmegaBillingCheckout>(accountId: string, packId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/billing/accounts/${seg(accountId)}/credits/checkout`,
      body: { packId },
      ...overrides(options)
    });
  }
}

function accountPath(accountId: string, action: string): string {
  return `/billing/accounts/${seg(accountId)}/${action}`;
}


function periodQuery(period: OmegaBillingPeriod): Readonly<Record<string, string>> {
  return { start: period.start, end: period.end };
}

function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
