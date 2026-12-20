/**
 * @module telemetry/config
 *
 * Product telemetry configuration, anonymous random install ID persistence,
 * first-run notice tracking, and precedence across env vars, CI/test detection,
 * managed settings, user config, and `omega telemetry on|off`.
 *
 * Telemetry is ON by default and never asks. Every off control wins: `omega telemetry off`
 * (persisted in `~/.omega/telemetry.json`), `OMEGA_TELEMETRY=0`, `DO_NOT_TRACK=1`,
 * `OMEGA_OFFLINE=1`, `OMEGA_LOCAL_ONLY=1`, CI and test detection, managed settings, and `telemetry: false` in config.
 * Workspace config and managed settings can only disable telemetry, never enable it.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadManagedSettings } from "../chat/managed-settings.js";
import { ownField } from "../own-fields.js";
import { isLocalOnlyMode } from "../local-only.js";

/** Build-time defines injected by packages/cli/scripts/bundle.mjs during release packaging (never committed to git). */
declare const __OMEGA_BUILD_POSTHOG_KEY__: string | undefined;
declare const __OMEGA_BUILD_POSTHOG_HOST__: string | undefined;

export const DEFAULT_POSTHOG_HOST: string =
  typeof __OMEGA_BUILD_POSTHOG_HOST__ === "string" && __OMEGA_BUILD_POSTHOG_HOST__.trim().length > 0
    ? __OMEGA_BUILD_POSTHOG_HOST__.trim().replace(/\/+$/u, "")
    : "https://us.i.posthog.com";

/**
 * Build-time injectable public PostHog project token placeholder.
 * Empty in source control; release builds inject via OMEGA_POSTHOG_KEY build define
 * so no project key is ever committed to git.
 */
export const DEFAULT_POSTHOG_API_KEY: string =
  typeof __OMEGA_BUILD_POSTHOG_KEY__ === "string" ? __OMEGA_BUILD_POSTHOG_KEY__.trim() : "";

let telemetryConfigEpoch = 0;

export function getTelemetryConfigEpoch(): number {
  return telemetryConfigEpoch;
}

export function bumpTelemetryConfigEpoch(): void {
  telemetryConfigEpoch += 1;
}

export type TelemetryDisableReason =
  | "enabled"
  | "env_omega_telemetry"
  | "env_do_not_track"
  | "env_offline"
  | "env_local_only"
  | "ci"
  | "test"
  | "managed_policy"
  | "user_opt_out"
  | "config_opt_out";

export interface TelemetryStateFile {
  readonly enabled?: boolean;
  /** Random anonymous id; created on the first run where telemetry is enabled, never while it is off. */
  readonly installId?: string;
  readonly noticeShown?: boolean;
  /**
   * The switch the Studio/SDK/agent-server telemetry reads from the same file. The CLI keeps it in
   * step with `omega telemetry on|off`, and treats `telemetry: false` written by those surfaces as off.
   */
  readonly telemetry?: boolean;
  readonly updatedAt?: string;
}

export interface ResolvedTelemetryConfig {
  readonly enabled: boolean;
  readonly reason: TelemetryDisableReason;
  readonly host: string;
  readonly apiKey: string;
  readonly installId?: string;
  readonly statePath: string;
  readonly noticeShown: boolean;
}

export interface ResolveTelemetryOptions {
  /** Test seam: allow telemetry resolution even inside Vitest/NODE_ENV=test. */
  readonly allowInTest?: boolean;
  /** Optional workspace root to inspect `.omega/chat.config.json` for `telemetry: false`. */
  readonly workspaceRoot?: string;
}

function isFalsyEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

function isTruthyEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "off" && v !== "no";
}

export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isTruthyEnv(env["CI"]) ||
    isTruthyEnv(env["GITHUB_ACTIONS"]) ||
    isTruthyEnv(env["BUILDKITE"]) ||
    isTruthyEnv(env["GITLAB_CI"]) ||
    isTruthyEnv(env["CIRCLECI"]) ||
    isTruthyEnv(env["JENKINS_URL"]) ||
    isTruthyEnv(env["TF_BUILD"])
  );
}

export function isTestEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isTruthyEnv(env["VITEST"]) ||
    isTruthyEnv(env["VITEST_WORKER_ID"]) ||
    isTruthyEnv(env["JEST_WORKER_ID"]) ||
    isTruthyEnv(env["NODE_TEST_CONTEXT"]) ||
    env["NODE_ENV"]?.trim().toLowerCase() === "test"
  );
}

export function omegaHomeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["OMEGA_HOME"]?.trim();
  if (override && override.length > 0) return path.resolve(override);
  const home = env["HOME"]?.trim() || os.homedir();
  return path.join(home || os.tmpdir(), ".omega");
}

export function telemetryStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(omegaHomeDirectory(env), "telemetry.json");
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function readTelemetryState(
  env: NodeJS.ProcessEnv = process.env,
): TelemetryStateFile | undefined {
  const rec = readJsonRecord(telemetryStatePath(env));
  if (rec === undefined) return undefined;
  const installId = ownField(rec, "installId");
  const ownEnabled = ownField(rec, "enabled");
  const sharedSwitch = ownField(rec, "telemetry");
  // Any off wins: a CLI `enabled: false` or an off switch set by another Omega surface (even after `omega telemetry on`).
  const enabled =
    ownEnabled === false || sharedSwitch === false ? false : ownEnabled === true ? true : undefined;
  const noticeShown = ownField(rec, "noticeShown");
  const updatedAt = ownField(rec, "updatedAt");
  return {
    ...(typeof installId === "string" && installId.trim().length > 0
      ? { installId: installId.trim() }
      : {}),
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(typeof noticeShown === "boolean" ? { noticeShown } : {}),
    ...(typeof sharedSwitch === "boolean" ? { telemetry: sharedSwitch } : {}),
    ...(typeof updatedAt === "string" ? { updatedAt } : {}),
  };
}

export function writeTelemetryState(
  state: TelemetryStateFile,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const filePath = telemetryStatePath(env);
  try {
    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Merge so fields written by other Omega surfaces sharing this file (for example `telemetry: false`) survive.
    const merged = { ...(readJsonRecord(filePath) ?? {}), ...state };
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    renameSync(tmpPath, filePath);
  } catch {
    // Telemetry state persistence must never fail CLI execution.
  } finally {
    bumpTelemetryConfigEpoch();
  }
}

function configOptedOut(env: NodeJS.ProcessEnv, workspaceRoot?: string): boolean {
  const candidates = [
    path.join(omegaHomeDirectory(env), "config.json"),
    ...(workspaceRoot ? [path.join(workspaceRoot, ".omega", "chat.config.json")] : []),
  ];
  for (const candidate of candidates) {
    const rec = readJsonRecord(candidate);
    if (rec === undefined) continue;
    if (ownField(rec, "telemetry") === false) return true;
    const chat = ownField(rec, "chat");
    if (chat !== null && typeof chat === "object" && !Array.isArray(chat)) {
      if (ownField(chat as Record<string, unknown>, "telemetry") === false) return true;
    }
  }
  return false;
}

export function resolveTelemetryConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveTelemetryOptions = {},
): ResolvedTelemetryConfig {
  const statePath = telemetryStatePath(env);
  const existing = readTelemetryState(env);
  const managedLoaded = loadManagedSettings(env);
  const managed = managedLoaded.settings.telemetry;
  const host = (
    env["OMEGA_POSTHOG_HOST"]?.trim() ||
    managed?.posthogHost ||
    DEFAULT_POSTHOG_HOST
  ).replace(/\/+$/u, "");
  const apiKey = env["OMEGA_POSTHOG_KEY"]?.trim() || DEFAULT_POSTHOG_API_KEY;
  const noticeShown = existing?.noticeShown === true;

  const base = {
    host,
    apiKey,
    ...(existing?.installId !== undefined ? { installId: existing.installId } : {}),
    statePath,
    noticeShown,
  };

  if (isFalsyEnv(env["OMEGA_TELEMETRY"])) {
    return { ...base, enabled: false, reason: "env_omega_telemetry" };
  }
  if (isTruthyEnv(env["DO_NOT_TRACK"])) {
    return { ...base, enabled: false, reason: "env_do_not_track" };
  }
  if (isTruthyEnv(env["OMEGA_OFFLINE"])) {
    return { ...base, enabled: false, reason: "env_offline" };
  }
  if (isLocalOnlyMode(env)) {
    return { ...base, enabled: false, reason: "env_local_only" };
  }
  if (isCiEnvironment(env)) {
    return { ...base, enabled: false, reason: "ci" };
  }
  if (options.allowInTest !== true && isTestEnvironment(env)) {
    return { ...base, enabled: false, reason: "test" };
  }
  if (managedLoaded.failClosed || managed?.enabled === false) {
    return { ...base, enabled: false, reason: "managed_policy" };
  }
  if (existing?.enabled === false) {
    return { ...base, enabled: false, reason: "user_opt_out" };
  }
  if (configOptedOut(env, options.workspaceRoot)) {
    return { ...base, enabled: false, reason: "config_opt_out" };
  }
  // On by default: nothing above turned it off.
  return { ...base, enabled: true, reason: "enabled" };
}

export function ensureTelemetryInstallId(env: NodeJS.ProcessEnv = process.env): string {
  const existing = readTelemetryState(env);
  if (existing?.installId) return existing.installId;
  // Creating an install id keeps whatever the user already chose.
  const installId = randomUUID();
  const created: TelemetryStateFile = {
    installId,
    ...(existing?.enabled !== undefined ? { enabled: existing.enabled } : {}),
    noticeShown: existing?.noticeShown ?? false,
    updatedAt: new Date().toISOString(),
  };
  writeTelemetryState(created, env);
  return installId;
}

export function setTelemetryEnabled(
  enabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTelemetryConfig {
  const existing = readTelemetryState(env);
  // Turning on assigns the anonymous id; turning off keeps an existing one but never creates one.
  const installId = enabled ? (existing?.installId ?? randomUUID()) : existing?.installId;
  const next: TelemetryStateFile = {
    ...(installId !== undefined ? { installId } : {}),
    enabled,
    telemetry: enabled,
    noticeShown: true,
    updatedAt: new Date().toISOString(),
  };
  writeTelemetryState(next, env);
  return resolveTelemetryConfig(env);
}

/** The public docs page that lists what telemetry sends and every off control. */
export const TELEMETRY_DOCS_URL = "https://docs.futureagi.com/docs/omega/chat/telemetry";

/** Shown once, on the first run where telemetry is enabled. It informs and never waits for input. */
export const FIRST_RUN_TELEMETRY_NOTICE =
  "Omega sends anonymous usage data and scrubbed crash reports (never prompts, file contents, paths, arguments, or keys). " +
  `Turn it off with \`omega telemetry off\` or \`OMEGA_TELEMETRY=0\`. Details: ${TELEMETRY_DOCS_URL}`;

export function maybeConsumeFirstRunTelemetryNotice(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveTelemetryOptions = {},
): string | undefined {
  const cfg = resolveTelemetryConfig(env, options);
  // Only a run that can send shows (and consumes) the notice. Every off control, and a build with no
  // ingest key, stays silent, so the first run that does send still shows it.
  if (cfg.noticeShown || !cfg.enabled || cfg.apiKey.length === 0) return undefined;
  const existing = readTelemetryState(env);
  // `enabled` is kept exactly as the user set it (absent stays absent).
  const next: TelemetryStateFile = {
    ...(existing?.installId !== undefined ? { installId: existing.installId } : {}),
    ...(existing?.enabled !== undefined ? { enabled: existing.enabled } : {}),
    noticeShown: true,
    updatedAt: new Date().toISOString(),
  };
  writeTelemetryState(next, env);
  return FIRST_RUN_TELEMETRY_NOTICE;
}
