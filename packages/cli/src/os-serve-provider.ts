import {
  projectModelRequestForProviderToolResultMedia,
  type ModelProvider,
  type OmegaModelPrice
} from "@omega/core";
import { profileConnectStore, resolveActiveProfileName } from "./chat/profiles.js";
import {
  resolveConnectBackend,
  vendorForBackend,
  type ConnectCredentialPrincipal
} from "./connect/backend.js";
import { catalogRatesForVendor } from "./connect/models-dev.js";
import { profileSlug } from "./connect/store.js";
import { modelProviderDeclaration } from "@omega/core";

export const OS_SERVE_PROVIDER_IDENTITY_AUTHORITY_ID =
  "named-profile-provider-resolver" as const;
export const OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID =
  "named-profile-credential-store" as const;

export interface OsServeResolvedProviderIdentity {
  /** Must match the public id of the provider composed into the runtime. */
  readonly providerId: string;
  readonly vendor: string;
  readonly model: string;
  readonly authorityId: typeof OS_SERVE_PROVIDER_IDENTITY_AUTHORITY_ID;
}

export interface OsServeProfileBindingIdentity {
  readonly profileName: string;
  readonly bindingId: string;
  readonly credentialSource: "store" | "env" | "key-file" | "local" | "vertex";
  /** True only when resolution used the selected profile's Connect credential store. */
  readonly profileCredential: boolean;
  readonly authorityId: typeof OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID;
}

export type OsServePrincipalIdentity =
  | {
      readonly verifiable: true;
      readonly principalId: string;
      readonly source: "stored-metadata";
      readonly authorityId: typeof OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID;
    }
  | {
      readonly verifiable: false;
      readonly reason:
        | "principal_metadata_unavailable"
        | "credential_not_profile_bound"
        | "provider_has_no_profile_credential";
    };

/** Safe to serialize or inspect. It never contains a credential or a credential-derived value. */
export interface OsServeProviderIdentityProjection {
  readonly provider: OsServeResolvedProviderIdentity;
  readonly profileBinding: OsServeProfileBindingIdentity;
  readonly principal: OsServePrincipalIdentity;
}

export type OsServeProviderResolution =
  | {
      readonly ok: true;
      readonly kind: "vertex";
      readonly backend: "vertex";
      readonly providerName: "vertex";
      readonly model: string;
      readonly identity: OsServeProviderIdentityProjection;
    }
  | {
      readonly ok: true;
      readonly kind: "connect";
      readonly backend: string;
      /** Underlying provider vendor; distinct from a UX backend alias such as `codex`. */
      readonly providerName: string;
      readonly model: string;
      readonly provider: ModelProvider;
      readonly modelPriceTable?: Readonly<Record<string, OmegaModelPrice>>;
      readonly identity: OsServeProviderIdentityProjection;
    }
  | { readonly ok: false; readonly reason: string };

export type OsServeSuccessfulProviderResolution = Extract<
  OsServeProviderResolution,
  { readonly ok: true }
>;

const LIVE_OS_SERVE_PROVIDER_RESOLUTIONS = new WeakSet<object>();

/**
 * True only for the exact successful resolution object issued by
 * {@link resolveOsServeProvider} in this process. Serialized or reconstructed
 * identity projections are descriptive archives, not provider authority.
 */
export function isLiveOsServeProviderResolution(
  value: unknown
): value is OsServeSuccessfulProviderResolution {
  return (
    value !== null &&
    typeof value === "object" &&
    LIVE_OS_SERVE_PROVIDER_RESOLUTIONS.has(value)
  );
}

/** Fail closed unless a successful resolution carries live resolver provenance. */
export function assertLiveOsServeProviderResolution(
  value: OsServeProviderResolution
): OsServeSuccessfulProviderResolution {
  if (!isLiveOsServeProviderResolution(value)) {
    throw new TypeError(
      "daemon provider resolution was not issued by the live named-profile resolver"
    );
  }
  return value;
}

export interface ResolveOsServeProviderOptions {
  readonly backend: string;
  readonly model?: string;
  /**
   * Explicit credential/profile namespace. When omitted, legacy active-profile resolution applies.
   * An explicit value is never overridden by OMEGA_PROFILE or the persisted active profile.
   */
  readonly profile?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
}

/** Resolve an explicitly selected daemon backend without projecting its credential into daemon config or logs. */
export async function resolveOsServeProvider(
  options: ResolveOsServeProviderOptions
): Promise<OsServeProviderResolution> {
  const backend = options.backend.trim().toLowerCase();
  const model = options.model?.trim() || undefined;
  const env = { ...(options.env ?? process.env) } as NodeJS.ProcessEnv;
  const profileName = selectedProfileName(options.profile, env);
  if (profileName === undefined) {
    return {
      ok: false,
      reason: `Invalid daemon provider profile "${options.profile}". Use letters, digits, "-", or "_" with no path separators.`
    };
  }
  if (backend === "vertex") {
    const resolvedModel = model ?? "gemini-3.5-flash";
    const refusal = modelRefusal(env, resolvedModel, "vertex");
    if (refusal !== undefined) return { ok: false, reason: refusal };
    return registerLiveResolution({
      ok: true,
      kind: "vertex",
      backend: "vertex",
      providerName: "vertex",
      model: resolvedModel,
      identity: identityProjection({
        providerId: `vertex:${resolvedModel}`,
        vendor: "vertex",
        model: resolvedModel,
        profileName,
        credentialSource: "vertex"
      })
    });
  }

  const vendor = vendorForBackend(backend);
  if (vendor === undefined) {
    return {
      ok: false,
      reason: `Unsupported daemon backend "${backend}". Use vertex or an Omega Connect vendor.`
    };
  }

  const requestedModel = model ?? (backend === "codex" ? "gpt-5.5" : undefined);
  const store = profileConnectStore(env, profileName);
  const resolved = await resolveConnectBackend({
    vendor,
    store,
    env,
    // Every stored OpenAI OAuth credential uses the ChatGPT-account transport, including
    // the `openai` UX alias. API-key OpenAI routes are unaffected by this OAuth-only check.
    ...(vendor === "openai" ? { requireChatGptAccountBinding: true } : {}),
    includeCredentialPrincipal: true,
    ...(requestedModel !== undefined ? { model: requestedModel } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  });
  if (!resolved.ok) {
    return resolved;
  }
  const refusal = modelRefusal(env, resolved.model, backend);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  if (backend === "codex" && resolved.authMode !== "oauth") {
    return {
      ok: false,
      reason: "The codex backend requires a stored OpenAI OAuth credential. Run `omega login openai`; use --backend openai for OPENAI_API_KEY."
    };
  }

  const rate = catalogRatesForVendor(vendor)[resolved.model];
  const price = modelPrice(rate);
  // Daemon options can be serialized by hosts and diagnostics. Keep all Connect provider
  // credentials, including API keys from environment-backed providers, behind this forwarding
  // surface rather than exposing the concrete provider's credential-bearing own state.
  const provider = withoutSerializableCredentialState(resolved.provider);
  return registerLiveResolution({
    ok: true,
    kind: "connect",
    backend: backend === "codex" ? "codex" : vendor,
    providerName: vendor,
    model: resolved.model,
    provider,
    ...(price !== undefined ? { modelPriceTable: { [provider.id]: price } } : {}),
    identity: identityProjection({
      providerId: provider.id,
      vendor,
      model: resolved.model,
      profileName,
      credentialSource: resolved.source,
      ...(resolved.principal !== undefined ? { principal: resolved.principal } : {})
    })
  });
}

function registerLiveResolution<T extends OsServeSuccessfulProviderResolution>(
  resolution: T
): T {
  const issued = Object.freeze(resolution);
  LIVE_OS_SERVE_PROVIDER_RESOLUTIONS.add(issued);
  return issued;
}

function selectedProfileName(
  explicitProfile: string | undefined,
  env: NodeJS.ProcessEnv
): string | undefined {
  if (explicitProfile === undefined) {
    return resolveActiveProfileName(env);
  }
  return profileSlug(explicitProfile);
}

function identityProjection(input: {
  readonly providerId: string;
  readonly vendor: string;
  readonly model: string;
  readonly profileName: string;
  readonly credentialSource: "store" | "env" | "key-file" | "local" | "vertex";
  readonly principal?: ConnectCredentialPrincipal;
}): OsServeProviderIdentityProjection {
  const profileCredential = input.credentialSource === "store";
  const authorityId = OS_SERVE_CREDENTIAL_IDENTITY_AUTHORITY_ID;
  return Object.freeze({
    provider: Object.freeze({
      providerId: input.providerId,
      vendor: input.vendor,
      model: input.model,
      authorityId: OS_SERVE_PROVIDER_IDENTITY_AUTHORITY_ID
    }),
    profileBinding: Object.freeze({
      profileName: input.profileName,
      bindingId: `profile:${input.profileName}:provider:${input.vendor}`,
      credentialSource: input.credentialSource,
      profileCredential,
      authorityId
    }),
    principal: input.principal !== undefined && profileCredential
      ? Object.freeze({
          verifiable: true as const,
          principalId: `${input.principal.kind}:${input.principal.id}`,
          source: input.principal.source,
          authorityId
        })
      : Object.freeze({
          verifiable: false as const,
          reason: input.credentialSource === "vertex"
            ? "provider_has_no_profile_credential" as const
            : profileCredential
              ? "principal_metadata_unavailable" as const
              : "credential_not_profile_bound" as const
        })
  });
}

/**
 * Keep credential-bearing provider internals out of daemon option serialization and diagnostics.
 *
 * EXHAUSTIVENESS (invariant I8): this rebuilds a provider from a hand-listed set of fields, so any
 * NEW field on `ModelProvider` is silently dropped here unless it is added below. That is exactly
 * how `supportsTemperature` failed to reach the code-worker Codex path. `provider-projection.test.ts`
 * constructs a provider with every projected field set to a distinguishable value and asserts each
 * one survives — a new field added to `ModelProvider` and forgotten here fails that test.
 */
function withoutSerializableCredentialState(provider: ModelProvider): ModelProvider {
  const generate = provider.generate.bind(provider);
  const stream =
    provider.stream === undefined ? undefined : provider.stream.bind(provider);
  const wrapped: ModelProvider = {
    id: provider.id,
    get supports() { return Object.freeze([...provider.supports]); },
    get toolResultMedia() {
      return provider.toolResultMedia === undefined
        ? undefined
        : Object.freeze([...provider.toolResultMedia]);
    },
    ...(provider.honorsMaxOutputTokens !== undefined
      ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens }
      : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    // The route's own self-description. See `model-provider-declaration.ts`: this is the field set whose
    // loss across wrappers kept GATE-EE-001's reservation fix off the wire on all 101 live attempts.
    ...modelProviderDeclaration(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    // Registry-resolved route knowledge. Non-secret by construction, and load-bearing: dropping it
    // would make the daemon path capability-blind again.
    ...(provider.capabilities !== undefined ? { capabilities: provider.capabilities } : {}),
    ...(provider.limits !== undefined ? { limits: provider.limits } : {}),
    ...(provider.route !== undefined ? { route: provider.route } : {}),
    generate: (request) => generate(projectModelRequestForProviderToolResultMedia(provider, request)),
    ...(stream !== undefined
      ? {
          async *stream(request) {
            const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, request);
            yield* stream(physicalRequest);
          }
        }
      : {})
  };
  return Object.freeze(wrapped);
}

/** Exported for the I8 projection test; the daemon path uses it through `resolveOsServeProvider`. */
export const projectProviderWithoutCredentialState = withoutSerializableCredentialState;

function modelPrice(rate: readonly number[] | undefined): OmegaModelPrice | undefined {
  const inputPerMillionUsd = rate?.[0];
  const outputPerMillionUsd = rate?.[1];
  if (
    inputPerMillionUsd === undefined || outputPerMillionUsd === undefined ||
    !Number.isFinite(inputPerMillionUsd) || inputPerMillionUsd <= 0 ||
    !Number.isFinite(outputPerMillionUsd) || outputPerMillionUsd <= 0
  ) {
    return undefined;
  }
  return { inputPerMillionUsd, outputPerMillionUsd };
}
import { modelRefusal } from "./model-policy.js";
