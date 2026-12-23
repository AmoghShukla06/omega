import { EchoModelProvider, createProviderFromModel, resolveOneKeyGateway } from "@omega/core";
import type {
  ModelProvider,
  OmegaAgent,
  ToolDefinition,
} from "@omega/core";
import {
  CONNECT_VENDORS,
  resolveConnectBackend,
  type ConnectBackendResolution,
  type ResolveConnectBackendOptions,
} from "../../connect/backend.js";
import type { ConnectVendor } from "../../connect/store.js";
import { chatAgent, chatToolsForProvider, type ChatOperatingEnvironment } from "../agent-runtime.js";
import {
  resolveCustomProviderBackend,
  type CustomProviderBackendResolution,
  type ResolveCustomProviderBackendOptions,
} from "../custom-providers.js";
import {
  CLAUDE_CODE_BACKEND,
  resolveClaudeCodeChatBackend,
  type ClaudeCodeChatBackendResolution,
  type ResolveClaudeCodeChatBackendOptions,
} from "../claude-code-backend.js";
import {
  resolveVertexChatBackend,
  type ResolveVertexChatBackendOptions,
  type VertexChatBackendResolution,
} from "../vertex-backend.js";
import { loadChatConfig } from "../config.js";
import { createGatewayChatProvider, resolveGatewayModelId } from "../gateway-billed-cost.js";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../../gateway-auth-store.js";
import { coreRouteProvider } from "../../run-spec-file.js";
import { overlayBackendUnavailable } from "../../connect/model-registry-providers.js";
import type { ManagedLoginMethod } from "../managed-settings.js";

export interface TuiResolvedProviderRebind {
  readonly vendor: string;
  readonly model: string;
  readonly providerId: string;
  readonly provider: ModelProvider;
  readonly source: "connect" | "custom" | "vertex" | "claude-code" | "builtin";
  readonly loginMethod?: ManagedLoginMethod;
}

export type TuiProviderRebindResolution =
  | { readonly ok: true; readonly rebind: TuiResolvedProviderRebind }
  | { readonly ok: false; readonly reason: string };

export interface ResolveTuiConnectProviderRebindOptions {
  readonly vendor: string;
  readonly model: string;
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly readCustomProviders?: (path: string) => string;
  readonly resolveBackend?: (options: ResolveConnectBackendOptions) => Promise<ConnectBackendResolution>;
  readonly resolveCustomBackend?: (options: ResolveCustomProviderBackendOptions) => Promise<CustomProviderBackendResolution>;
  readonly resolveVertexBackend?: (options: ResolveVertexChatBackendOptions) => Promise<VertexChatBackendResolution>;
  readonly resolveClaudeCodeBackend?: (options: ResolveClaudeCodeChatBackendOptions) => Promise<ClaudeCodeChatBackendResolution>;
  readonly cwd?: string;
}

export interface ApplyTuiProviderRebindOptions {
  readonly rebind: TuiResolvedProviderRebind;
  readonly tools: readonly ToolDefinition[];
  /** Rebuild provider-sensitive built-ins while preserving MCP and platform tools. */
  readonly rebuildToolsForProvider?: (provider: ModelProvider) => readonly ToolDefinition[];
  readonly viewImageTool?: ToolDefinition;
  readonly getProjectInstructionText: () => string | undefined;
  /** Optional live session context for rebuilding an agent after a model switch. */
  readonly getEnvironment?: () => ChatOperatingEnvironment;
  readonly setModel: (model: string) => void;
  readonly setActiveProviderId: (providerId: string) => void;
  readonly setAgent: (agent: OmegaAgent) => void;
  readonly setLiveProvider: (provider: ModelProvider) => void;
  readonly setTools?: (tools: readonly ToolDefinition[]) => void;
  readonly registerProvider?: (provider: ModelProvider) => void;
  readonly registerAgent?: (agent: OmegaAgent) => void;
}

export interface AppliedTuiProviderRebind {
  readonly agent: OmegaAgent;
  readonly model: string;
  readonly providerId: string;
  readonly liveRebound: boolean;
}

export function isTuiConnectVendor(vendor: string): vendor is ConnectVendor {
  return (CONNECT_VENDORS as readonly string[]).includes(vendor);
}

/**
 * `vertex` is a local built-in like `echo`/`gateway` (see `chat/vertex-backend.ts`), not a
 * `ConnectVendor` — `isTuiConnectVendor` is correctly `false` for it. Without this check, a mid-
 * session switch to the house model — now the picker's first row (`onboarding-wizard.ts`
 * `houseProviderStatus`) — fell through to `resolveCustomProviderBackend` and failed closed with
 * "unknown custom provider: vertex", the same defect class BLOCKER 1 fixed at chat startup.
 */
export function isTuiVertexBackend(vendor: string): boolean {
  const normalized = vendor.trim().toLowerCase();
  return (
    normalized === "vertex" ||
    normalized === "vertex-ai" ||
    normalized === "gcp-vertex" ||
    normalized === "google-vertex"
  );
}

export function isTuiClaudeCodeBackend(vendor: string): boolean {
  const normalized = vendor.trim().toLowerCase();
  return normalized === CLAUDE_CODE_BACKEND || normalized === "claude-sub" || normalized === "claude-subscription";
}

function withOneKeyGatewayUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env["AGENTCC_BASE_URL"]?.trim()) return env;
  const gwUrl = env["OMEGA_GATEWAY_URL"]?.trim();
  if (!gwUrl) return env;
  return { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(gwUrl) };
}

export async function resolveTuiConnectProviderRebind(
  options: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  if (!isTuiConnectVendor(options.vendor)) {
    return {
      ok: false,
      reason: `provider is not a built-in Connect provider: ${options.vendor}`,
    };
  }
  const resolveBackend = options.resolveBackend ?? resolveConnectBackend;
  const resolved = await resolveBackend({
    vendor: options.vendor,
    model: options.model,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  if (!resolved.ok) {
    const env = options.env ?? process.env;
    const oneKeyEnv = withOneKeyGatewayUrl(env);
    if (options.resolveBackend === undefined && resolveOneKeyGateway(oneKeyEnv).configured) {
      try {
        const provider = createProviderFromModel(`${options.vendor}:${options.model}`, {
          env: oneKeyEnv,
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
        return {
          ok: true,
          rebind: {
            vendor: options.vendor,
            model: options.model,
            providerId: provider.id,
            provider,
            source: "connect",
            loginMethod: "gateway",
          },
        };
      } catch {
        // Fall through to the Connect refusal below.
      }
    }
    return { ok: false, reason: resolved.reason };
  }
  const connectLoginMethod: ManagedLoginMethod =
    resolved.source === "local"
      ? "custom"
      : resolved.authMode === "oauth"
        ? "oauth-browser"
        : "api-key";
  return {
    ok: true,
    rebind: {
      vendor: options.vendor,
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "connect",
      loginMethod: connectLoginMethod,
    },
  };
}

export async function resolveTuiVertexProviderRebind(
  options: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  const resolveVertexBackend = options.resolveVertexBackend ?? resolveVertexChatBackend;
  const resolved = await resolveVertexBackend({
    model: options.model,
    env: options.env ?? process.env,
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  return {
    ok: true,
    rebind: {
      vendor: "vertex",
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "vertex",
    },
  };
}

export async function resolveTuiClaudeCodeProviderRebind(
  options: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  const resolveClaudeCodeBackend = options.resolveClaudeCodeBackend ?? resolveClaudeCodeChatBackend;
  const resolved = await resolveClaudeCodeBackend({
    model: options.model,
    env: options.env ?? process.env,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  return {
    ok: true,
    rebind: {
      vendor: CLAUDE_CODE_BACKEND,
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "claude-code",
    },
  };
}

export async function resolveTuiProviderRebind(
  options: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  if (options.vendor === "echo") {
    const provider = new EchoModelProvider();
    return { ok: true, rebind: { vendor: "echo", model: "echo", providerId: provider.id, provider, source: "builtin" } };
  }
  // SC-004 — in-session `/model` switching on `--backend gateway` (OMEGA_MODEL_BASE_URL, stored gateway auth, or AGENTCC_API_KEY one-key gateway).
  if (options.vendor === "gateway") {
    const gatewayEnv = options.env ?? process.env;
    const storedGateway = !gatewayEnv["OMEGA_MODEL_BASE_URL"]?.trim() ? loadGatewayAuth(gatewayEnv) : undefined;
    const oneKeyEnv = withOneKeyGatewayUrl(gatewayEnv);
    const oneKey =
      !gatewayEnv["OMEGA_MODEL_BASE_URL"]?.trim() && storedGateway === undefined
        ? resolveOneKeyGateway(oneKeyEnv)
        : undefined;
    if (!gatewayEnv["OMEGA_MODEL_BASE_URL"]?.trim() && storedGateway === undefined && !oneKey?.configured) {
      return { ok: false, reason: "The gateway backend needs OMEGA_MODEL_BASE_URL or a signed-in gateway session." };
    }
    const effectiveEnv: NodeJS.ProcessEnv = storedGateway !== undefined
      ? {
          ...gatewayEnv,
          OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(storedGateway.gatewayUrl),
          OMEGA_MODEL_API_KEY: storedGateway.accessToken,
        }
      : oneKey?.configured && oneKey.baseUrl !== undefined && oneKeyEnv["AGENTCC_API_KEY"]?.trim()
        ? {
            ...gatewayEnv,
            OMEGA_MODEL_BASE_URL: oneKey.baseUrl,
            OMEGA_MODEL_API_KEY: oneKeyEnv["AGENTCC_API_KEY"]!.trim(),
          }
        : gatewayEnv;
    const resolvedModel = resolveGatewayModelId(effectiveEnv, options.model.trim().replace(/^gateway[/:]/iu, ""));
    const gatewayContextWindow =
      options.workspaceRoot !== undefined || gatewayEnv.OMEGA_HOME !== undefined || gatewayEnv.HOME !== undefined
        ? loadChatConfig(options.workspaceRoot ?? process.cwd(), gatewayEnv).gateway?.contextWindow
        : undefined;
    const provider = createGatewayChatProvider(effectiveEnv, resolvedModel, {
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(gatewayContextWindow !== undefined ? { contextWindow: gatewayContextWindow } : {}),
    });
    return { ok: true, rebind: { vendor: "gateway", model: resolvedModel, providerId: provider.id, provider, source: "builtin", loginMethod: "gateway" } };
  }
  if (isTuiConnectVendor(options.vendor)) {
    return await resolveTuiConnectProviderRebind(options);
  }
  if (isTuiVertexBackend(options.vendor)) {
    return await resolveTuiVertexProviderRebind(options);
  }
  if (isTuiClaudeCodeBackend(options.vendor)) {
    return await resolveTuiClaudeCodeProviderRebind(options);
  }
  const resolveCustomBackend = options.resolveCustomBackend ?? resolveCustomProviderBackend;
  const resolved = await resolveCustomBackend({
    vendor: options.vendor,
    model: options.model,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.readCustomProviders !== undefined ? { read: options.readCustomProviders } : {}),
  });
  if (!resolved.ok) {
    const normalizedVendor = options.vendor.trim().toLowerCase();
    const env = options.env ?? process.env;
    const unusedOverlay =
      normalizedVendor === "bedrock" && overlayBackendUnavailable(normalizedVendor, env) === resolved.reason;
    if (
      normalizedVendor === "bedrock" &&
      (unusedOverlay || resolved.reason.startsWith("unknown custom provider:"))
    ) {
      const core = coreRouteProvider(normalizedVendor, options.model, env, {
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      });
      if ("provider" in core) {
        return {
          ok: true,
          rebind: {
            vendor: normalizedVendor,
            model: options.model,
            providerId: core.provider.id,
            provider: core.provider,
            source: "builtin",
          },
        };
      }
      return { ok: false, reason: core.reason };
    }
    return { ok: false, reason: resolved.reason };
  }
  return {
    ok: true,
    rebind: {
      vendor: resolved.definition.id,
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "custom",
      loginMethod: "custom",
    },
  };
}

export function applyTuiProviderRebind(
  options: ApplyTuiProviderRebindOptions,
): AppliedTuiProviderRebind {
  // Construct and register every fallible runtime object before mutating the controller's visible
  // binding. A registration failure may leave an unused provider entry, but it cannot leave the
  // session split between old route metadata and a partially applied new model/agent/tool set.
  const tools = chatToolsForProvider(
    options.rebind.provider,
    options.tools,
    options.viewImageTool,
    options.rebuildToolsForProvider,
  );
  const agent = chatAgent(
    options.rebind.providerId,
    tools,
    options.getProjectInstructionText(),
    options.getEnvironment?.(),
  );
  options.registerProvider?.(options.rebind.provider);
  options.registerAgent?.(agent);
  options.setTools?.(tools);
  options.setModel(options.rebind.model);
  options.setActiveProviderId(options.rebind.providerId);
  options.setLiveProvider(options.rebind.provider);
  options.setAgent(agent);
  return {
    agent,
    model: options.rebind.model,
    providerId: options.rebind.providerId,
    liveRebound: options.registerProvider !== undefined && options.registerAgent !== undefined,
  };
}
