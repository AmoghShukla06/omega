/**
 * Secret plugin settings at `<OMEGA_HOME>/plugin-secrets.json`: a private file of their own (0600 in a 0700 home),
 * like `mcp-secrets.json`, so plugin values never share the sign-in credential store. Entries are keyed by the
 * plugin id and its installed root (`id@root`), so a different tree that claims the same id never receives them.
 * Values are never logged.
 */
import path from "node:path";
import { prepareSecretsHome } from "./chat/mcp-secrets.js";
import {
  assertPrivateFileWriteSupported,
  readPrivateFile,
  writePrivateFileAtomic,
} from "./chat/private-file-write.js";
import { connectHomeDir } from "./connect/store.js";

type PluginSecretStore = Record<string, Record<string, string>>;

export function pluginSecretsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "plugin-secrets.json");
}

/** The parser quotes the text around a fault, which here is somebody's secret, so its message is not passed on. */
function parsedStore(file: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(
      `${file} is not valid JSON. Repair it, or move it away and enter the plugins' secrets again.`,
    );
  }
}

function readStore(file: string): PluginSecretStore {
  prepareSecretsHome(file);
  const raw = readPrivateFile(file);
  if (raw === undefined) return {};
  const parsed = parsedStore(file, raw);
  const store: PluginSecretStore = {};
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return store;
  for (const [scope, values] of Object.entries(parsed)) {
    if (values === null || typeof values !== "object" || Array.isArray(values)) continue;
    const strings = Object.fromEntries(
      Object.entries(values).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    if (Object.keys(strings).length > 0) store[scope] = strings;
  }
  return store;
}

function writeStore(file: string, store: PluginSecretStore): void {
  writePrivateFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`);
}

/** For synchronous chat startup. Any failure reads as empty, so the plugin stays needs-config. */
export function readPluginSecretValuesSync(
  env: NodeJS.ProcessEnv = process.env,
): PluginSecretStore {
  try {
    return readStore(pluginSecretsPath(env));
  } catch {
    return {};
  }
}

/** Store (or replace) secret settings for one plugin scope. */
export function setPluginSecrets(
  scope: string,
  values: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  assertPrivateFileWriteSupported();
  const file = pluginSecretsPath(env);
  const store = readStore(file);
  store[scope] = { ...(Object.hasOwn(store, scope) ? store[scope] : {}), ...values };
  writeStore(file, store);
}

/** Forget every secret stored for one plugin id, whichever installed root it was bound to. */
export function removePluginSecrets(pluginId: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = pluginSecretsPath(env);
  const store = readStore(file);
  const kept = Object.fromEntries(
    Object.entries(store).filter(
      ([scope]) => scope !== pluginId && !scope.startsWith(`${pluginId}@`),
    ),
  );
  if (Object.keys(kept).length !== Object.keys(store).length) writeStore(file, kept);
}
