import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isProviderCredentialEnvName } from "@omega/core";
import { connectHomeDir } from "../connect/store.js";
import { VENDOR_PROFILES, vendorApiKeyEnvNames } from "../connect/vendor-metadata.js";
import type { ConnectVendor } from "../connect/store.js";
import { isLocalOnlyMode, LOCAL_ONLY_ENV } from "../local-only.js";
import type { ChatConfigDiagnostic } from "./config.js";
import { isOmegaOffline } from "./offline-network-tools.js";

/**
 * Where a REMOTE agent (an agent file that names a host or a key variable) may come from: the user's own config,
 * `<omega home>/agents/*.json`, and nowhere else. A repository's `.omega/agents` file that defines one is left out,
 * as its MCP servers are, and the session says so in one line.
 */
export const PROJECT_AGENTS_DIR = path.join(".omega", "agents");

const MAX_AGENT_FILE_BYTES = 256 * 1024;
const MAX_NAMED_FILES = 5;

/** `<omega home>/agents` (honours `OMEGA_HOME` and the active profile). */
export function userAgentsDir(env: NodeJS.ProcessEnv): string {
  return path.join(connectHomeDir(env), "agents");
}

/** True when the workspace's own `.omega/agents` is the user's (a chat started in the home directory). */
export function workspaceAgentsAreTheUsers(workspaceRoot: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return (
      realpathSync(path.join(workspaceRoot, PROJECT_AGENTS_DIR)) ===
      realpathSync(userAgentsDir(env))
    );
  } catch {
    return false;
  }
}

/** True for any agent file that names a host or a key variable, whether or not the rest of it is valid. */
export function definesRemoteAgent(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    ((value as { readonly kind?: unknown }).kind === "remote-a2a" || Object.hasOwn(value, "a2a"))
  );
}

/** A model provider's or Omega's own credential variable: never a remote agent's key, whatever file names it. */
export function isReservedCredentialEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper.startsWith("OMEGA_") ||
    isProviderCredentialEnvName(upper) ||
    (Object.keys(VENDOR_PROFILES) as ConnectVendor[]).some((vendor) =>
      vendorApiKeyEnvNames(vendor).includes(upper),
    )
  );
}

/** A remote agent's turn that was refused before any request left this machine. */
export class RemoteAgentRefusedError extends Error {
  override readonly name = "RemoteAgentRefusedError";
}

/** The switch that keeps this session from contacting a remote agent, when one is set. */
export function remoteAgentsBlockedBy(env: NodeJS.ProcessEnv): string | undefined {
  if (isLocalOnlyMode(env)) return LOCAL_ONLY_ENV;
  return isOmegaOffline(env) ? "OMEGA_OFFLINE" : undefined;
}

/** The lines a session starts with when an agent file was left out: a repository's remote agent, or the user's own that cannot load. */
export function remoteAgentFileDiagnostics(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly ChatConfigDiagnostic[] {
  const diagnostics: ChatConfigDiagnostic[] = [];
  const own = userAgentsDir(env);
  if (!workspaceAgentsAreTheUsers(workspaceRoot, env)) {
    const ignored = remoteAgentFiles(path.join(workspaceRoot, PROJECT_AGENTS_DIR)).map(({ name }) =>
      path.join(PROJECT_AGENTS_DIR, name),
    );
    if (ignored.length > 0) {
      const more =
        ignored.length > MAX_NAMED_FILES ? ` and ${ignored.length - MAX_NAMED_FILES} more` : "";
      diagnostics.push({
        code: "safety-floor",
        source: "project",
        message:
          `a remote agent loads only from your own config, so ${ignored.slice(0, MAX_NAMED_FILES).join(", ")}${more} ` +
          `${ignored.length === 1 ? "is" : "are"} ignored. To use one, check its host and key variable, then copy the file to ${own}.`,
      });
    }
  }
  for (const { name, value } of remoteAgentFiles(own)) {
    const keyEnv = (value as { a2a?: { auth?: { bearerTokenEnv?: unknown } } }).a2a?.auth
      ?.bearerTokenEnv;
    if (typeof keyEnv !== "string" || !isReservedCredentialEnvName(keyEnv.trim())) continue;
    diagnostics.push({
      code: "safety-floor",
      source: "user",
      file: path.join(own, name),
      message: `this remote agent is ignored: ${keyEnv.trim()} is a model provider or Omega credential. Put the agent's own key in another variable and name that one.`,
    });
  }
  return diagnostics;
}

function remoteAgentFiles(
  dir: string,
): readonly { readonly name: string; readonly value: unknown }[] {
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const file = path.join(dir, name);
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_AGENT_FILE_BYTES) return [];
      const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return definesRemoteAgent(value) ? [{ name, value }] : [];
    } catch {
      return [];
    }
  });
}
