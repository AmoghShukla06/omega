/**
 * Shared managed-policy launch preflight for both the interactive Ink TUI and classic/line-mode chat.
 *
 * Ensures fail-closed handling of malformed admin files, model allowlists, login/provider/org policy,
 * permission mode locks, `--permission-profile`, and `--sandbox-network` flags are enforced identically
 * across both surfaces before a session starts.
 */
import {
  checkManagedLoginPolicy,
  checkManagedModePolicy,
  checkManagedModelPolicy,
  inferActiveManagedLoginMethod,
  loadManagedSettings,
  normalizeSandboxNetworkPolicy,
  type LoadedManagedSettings,
  type ManagedLoginMethod,
} from "./managed-settings.js";
import { launchRequestsFullAccess, type ChatPermissionMode } from "./operator-state.js";
import { resolvePermissionProfile, type PermissionProfile } from "./permission-profiles.js";
import type { ChatSandboxPolicyOptions } from "./sandbox-policy.js";

export interface ManagedLaunchEvaluationInput {
  readonly args: readonly string[];
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly resolvedModel?: string;
  readonly resolvedVendor?: string;
  readonly loginMethod?: ManagedLoginMethod;
  /** True when evaluating before full startup runtime resolves model/provider (e.g. before TUI entry). */
  readonly preflightOnly?: boolean;
}

export type ManagedLaunchEvaluationResult =
  | {
      readonly ok: true;
      readonly managed: LoadedManagedSettings;
      readonly profile?: PermissionProfile;
      readonly sandboxPolicyOptions: ChatSandboxPolicyOptions;
      readonly requestedMode?: ChatPermissionMode;
    }
  | {
      readonly ok: false;
      readonly blockedByManagedSettings: boolean;
      readonly reason: string;
    };

function launchArgValue(args: readonly string[], flagName: string): string | undefined {
  const eqPrefix = `${flagName}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith(eqPrefix)) return arg.slice(eqPrefix.length).trim() || undefined;
    if (arg === flagName && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) {
      return args[i + 1]!.trim() || undefined;
    }
  }
  return undefined;
}

function parseExplicitMode(raw: string | undefined): ChatPermissionMode | undefined {
  if (raw === "default" || raw === "auto-edit" || raw === "plan" || raw === "full-access") {
    return raw;
  }
  return undefined;
}

export function evaluateChatManagedLaunchPolicy(
  input: ManagedLaunchEvaluationInput,
): ManagedLaunchEvaluationResult {
  const managed = loadManagedSettings(input.env);
  if (managed.failClosed === true) {
    const detail = managed.errors.join("; ") || "unreadable or malformed managed settings file";
    return {
      ok: false,
      blockedByManagedSettings: true,
      reason: `Managed settings failed closed (${detail}). Fix or remove the system managed settings file before launching chat.`,
    };
  }

  const rawSandboxFlag = launchArgValue(input.args, "--sandbox");
  const parsedSandboxMode = rawSandboxFlag === undefined || rawSandboxFlag === "local" || rawSandboxFlag === "docker"
    ? rawSandboxFlag
    : undefined;
  if (rawSandboxFlag !== undefined && parsedSandboxMode === undefined) {
    return {
      ok: false,
      blockedByManagedSettings: false,
      reason: `Invalid --sandbox value "${rawSandboxFlag}". Expected: local or docker.`,
    };
  }

  const rawSandboxNetworkFlag = launchArgValue(input.args, "--sandbox-network");
  const parsedSandboxNetwork =
    rawSandboxNetworkFlag !== undefined
      ? normalizeSandboxNetworkPolicy(rawSandboxNetworkFlag)
      : undefined;
  if (rawSandboxNetworkFlag !== undefined && parsedSandboxNetwork === undefined) {
    return {
      ok: false,
      blockedByManagedSettings: false,
      reason: `Invalid --sandbox-network value "${rawSandboxNetworkFlag}". Expected: full, allowlist (or egress), or off (or none).`,
    };
  }

  const rawEgressAllowlistFlag = launchArgValue(input.args, "--sandbox-egress-allowlist");
  const parsedEgressAllowlist =
    rawEgressAllowlistFlag !== undefined
      ? rawEgressAllowlistFlag
          .split(/[,\s]+/u)
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      : undefined;

  const explicitModel = launchArgValue(input.args, "--model");
  const explicitBackend = launchArgValue(input.args, "--backend");
  const effectiveModel = input.resolvedModel ?? explicitModel;
  const effectiveVendor = input.resolvedVendor ?? explicitBackend;

  if (effectiveModel !== undefined && effectiveModel.length > 0) {
    const modelCheck = checkManagedModelPolicy(managed.settings, effectiveModel, effectiveVendor);
    if (!modelCheck.allowed) {
      return { ok: false, blockedByManagedSettings: true, reason: modelCheck.reason };
    }
  }

  const orgId = launchArgValue(input.args, "--org") ?? input.env["OMEGA_ORG_ID"]?.trim();
  const inferredMethod =
    input.loginMethod ??
    inferActiveManagedLoginMethod({
      ...(effectiveVendor !== undefined ? { backend: effectiveVendor } : {}),
      env: input.env,
    });
  const hasAuthPolicy = managed.settings.auth !== undefined;
  const shouldCheckAuth =
    hasAuthPolicy &&
    (!input.preflightOnly ||
      effectiveVendor !== undefined ||
      orgId !== undefined ||
      managed.settings.auth?.forceOrgId !== undefined ||
      managed.settings.auth?.forceLoginMethod !== undefined ||
      (managed.settings.auth?.allowedLoginMethods?.length ?? 0) > 0);
  if (shouldCheckAuth) {
    const loginCheck = checkManagedLoginPolicy(managed.settings, {
      ...(inferredMethod !== undefined ? { method: inferredMethod } : {}),
      ...(effectiveVendor !== undefined && effectiveVendor.length > 0
        ? { provider: effectiveVendor }
        : {}),
      ...(orgId !== undefined && orgId.length > 0 ? { orgId } : {}),
    });
    if (!loginCheck.allowed) {
      return { ok: false, blockedByManagedSettings: true, reason: loginCheck.reason };
    }
  }

  const requestedProfileName =
    launchArgValue(input.args, "--permission-profile") ??
    managed.settings.defaultPermissionProfile ??
    managed.settings.modes?.defaultProfile;
  let profile: PermissionProfile | undefined;
  if (requestedProfileName !== undefined && requestedProfileName.length > 0) {
    const resolvedProfile = resolvePermissionProfile(
      requestedProfileName,
      input.workspaceRoot,
      input.env,
    );
    if (!resolvedProfile.ok) {
      return { ok: false, blockedByManagedSettings: true, reason: resolvedProfile.reason };
    }
    profile = resolvedProfile.profile;
  }

  const explicitMode = parseExplicitMode(launchArgValue(input.args, "--mode"));
  const requestedMode: ChatPermissionMode | undefined = launchRequestsFullAccess(input.args)
    ? "full-access"
    : (explicitMode ?? profile?.mode);

  if (requestedMode !== undefined) {
    const modeCheck = checkManagedModePolicy(managed.settings, requestedMode);
    if (!modeCheck.allowed) {
      return { ok: false, blockedByManagedSettings: true, reason: modeCheck.reason };
    }
  }

  const sandboxPolicyOptions: ChatSandboxPolicyOptions = {
    env: input.env,
    ...(parsedSandboxMode !== undefined ? { mode: parsedSandboxMode } : {}),
    ...(parsedSandboxNetwork !== undefined
      ? { network: parsedSandboxNetwork }
      : profile?.sandboxNetwork !== undefined
        ? { network: profile.sandboxNetwork }
        : {}),
    ...(parsedEgressAllowlist !== undefined && parsedEgressAllowlist.length > 0
      ? { egressAllowlist: parsedEgressAllowlist }
      : profile?.egressAllowlist !== undefined
        ? { egressAllowlist: profile.egressAllowlist }
        : {}),
    ...(profile?.confineShell !== undefined ? { confineShell: profile.confineShell } : {}),
  };

  return {
    ok: true,
    managed,
    ...(profile !== undefined ? { profile } : {}),
    sandboxPolicyOptions,
    ...(requestedMode !== undefined ? { requestedMode } : {}),
  };
}
