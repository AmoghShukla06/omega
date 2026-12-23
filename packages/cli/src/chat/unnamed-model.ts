import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveVertexCredentialsPath } from "@omega/core";
import { getProviderCredential, normalizeProviderId } from "../auth/keyring.js";
import { isUnusedClaudeToken, type ConnectAuthMode, type ConnectVendor } from "../connect/store.js";
import { CONNECT_VENDORS, VENDOR_PROFILES, vendorEnvApiKey } from "../connect/vendor-metadata.js";
import { resolveVertexServiceAccount } from "../connect/vertex-service-account.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { writeChatConfigFileAtomically } from "./config.js";
import { profileConnectStore, profileHome } from "./profiles.js";
import { valueAfter } from "./utils.js";

/**
 * Which model a plain `omega chat` runs on when nothing names one: no `--backend`, no `--model` and no saved
 * choice. A provider the person signed in to, or whose key they saved, is used without a flag, in the full screen and
 * in line mode, and one line says which. With several, the one used last wins, else the first in the order `omega
 * setup` lists them. A key that is only in the environment is not a choice and never decides here.
 */
export interface StoredChatChoice {
  readonly vendor: ConnectVendor;
  /** How the saved credential signs in; it decides the default model. */
  readonly authMode: ConnectAuthMode;
  /** What answers for this vendor: a saved sign-in, a saved key, or the variable that is set and wins over a saved key. */
  readonly credential: "sign-in" | "key" | { readonly envVar: string };
  /** True when several providers are saved and this is the one used last. */
  readonly usedLast: boolean;
  /** Another saved provider, for the line that says how to change; absent when this is the only one. */
  readonly other?: ConnectVendor;
}

/** The value of `--backend=openai`: the chat's launch check lets this form through, and the resolver does not read it. */
function gluedFlagValue(args: readonly string[], flag: string): string | undefined {
  return args
    .find((arg) => arg.startsWith(`${flag}=`))
    ?.slice(flag.length + 1)
    .trim();
}

/** Whether the launch arguments, a saved gateway login or the environment already name where the chat goes. */
export function chatRouteNamed(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (valueAfter(args, "--backend") !== undefined || valueAfter(args, "--model") !== undefined)
    return true;
  // `--demo` is the offline show, also without a full screen.
  if (args.includes("--demo") || gluedFlagValue(args, "--model") === "echo") return true;
  if (loadGatewayAuth(env) !== undefined || Boolean(env["OMEGA_CHAT_LIVE"]?.trim())) return true;
  // Only a readable Vertex key routes the chat; one that can not be read does not hide a saved provider.
  const vertexKey = resolveVertexCredentialsPath(env);
  return vertexKey !== undefined && resolveVertexServiceAccount(vertexKey).ok;
}

/** The vendors with a saved sign-in or key, in setup order. A store that can not be read counts as empty. */
export async function storedChatVendors(
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<ConnectVendor, ConnectAuthMode>> {
  const found = new Map<ConnectVendor, ConnectAuthMode>();
  const connect = await profileConnectStore(env)
    .load()
    .then((config) => config.credentials)
    .catch(() => undefined);
  const accounts = await new OmegaProviderStore({ env })
    .list()
    .then((view) => view.accounts)
    .catch(() => []);
  for (const vendor of CONNECT_VENDORS) {
    const credential = connect?.[vendor];
    if (credential !== undefined) {
      if (!isUnusedClaudeToken(vendor, credential.authMode)) found.set(vendor, credential.authMode);
      continue;
    }
    // `omega providers add` and `omega login --provider` save in their own files; `--backend <vendor>` reads both.
    if (
      accounts.some(
        (account) =>
          account.providerId === vendor &&
          account.status !== "revoked" &&
          (Object.hasOwn(account, "provenance") ? account.provenance : undefined) !== "connect-v1",
      )
    ) {
      found.set(vendor, "apiKey");
      continue;
    }
    const keyringId = normalizeProviderId(vendor);
    const saved = keyringId === undefined ? undefined : getProviderCredential(keyringId, env);
    if (saved?.accessToken?.trim())
      found.set(vendor, saved.authMethod?.includes("oauth") ? "oauth" : "apiKey");
  }
  return found;
}

/** The saved provider a plain launch uses, or `undefined` when something names a route or nothing is saved. */
export async function storedChatChoice(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<StoredChatChoice | undefined> {
  if (chatRouteNamed(args, env)) return undefined;
  const stored = await storedChatVendors(env);
  // `--backend=echo` never turns into a paid provider; `--backend=groq` is the saved Groq or nothing.
  const glued = gluedFlagValue(args, "--backend");
  const vendors = [...stored.keys()].filter((vendor) => glued === undefined || vendor === glued);
  const last = readChatModelMemory(env).lastVendor;
  const usedLast = vendors.length > 1 && vendors.some((vendor) => vendor === last);
  const vendor = vendors.find((candidate) => usedLast && candidate === last) ?? vendors[0];
  const authMode = vendor === undefined ? undefined : stored.get(vendor);
  if (vendor === undefined || authMode === undefined) return undefined;
  const other = vendors.find((candidate) => candidate !== vendor);
  // The order `resolveConnectBackend` applies: a saved sign-in, then the key variable, then a saved key.
  const envKey = vendorEnvApiKey(vendor, env);
  const envWins =
    envKey !== undefined &&
    (authMode !== "oauth" ||
      (vendor.startsWith("openai") && Boolean(env["OPENAI_BASE_URL"]?.trim())));
  return {
    vendor,
    authMode,
    credential: envWins ? { envVar: envKey.envVar } : authMode === "oauth" ? "sign-in" : "key",
    usedLast,
    ...(other !== undefined ? { other } : {}),
  };
}

/** The vendor's name without its own bracket: `Anthropic`, not `Anthropic (Claude)`, before `(<model>)`. */
export function chatVendorName(vendor: ConnectVendor): string {
  return VENDOR_PROFILES[vendor].label.replace(/ \(.*\)$/u, "");
}

/** `Using OpenAI (gpt-4o) with your saved key.`, and with several saved providers why this one and how to change it. */
export function storedChatChoiceLine(choice: StoredChatChoice, model: string): string {
  const credential =
    typeof choice.credential === "object"
      ? `the key in ${choice.credential.envVar}`
      : `your saved ${choice.credential}`;
  const using = `Using ${chatVendorName(choice.vendor)} (${model}) with ${credential}`;
  if (choice.other === undefined) return `${using}.`;
  return (
    `${using}, ${choice.usedLast ? "the provider you used last" : "the first of your saved providers"}. ` +
    `To change it: /model in the chat, or start with --backend ${choice.other}.`
  );
}

/** What the last chats taught: the provider used last, and the key variables the person said yes to. Never a key. */
export interface ChatModelMemory {
  readonly lastVendor?: string;
  readonly envKeys: readonly string[];
}

const CHAT_MODEL_MEMORY_FILE = "chat-model-choice.json";

/** Reads the memory. A missing or broken file reads as empty. */
export function readChatModelMemory(env: NodeJS.ProcessEnv): ChatModelMemory {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(profileHome(env), CHAT_MODEL_MEMORY_FILE), "utf8"),
    ) as Record<string, unknown>;
    return {
      ...(typeof raw["lastVendor"] === "string" ? { lastVendor: raw["lastVendor"] } : {}),
      envKeys: Array.isArray(raw["envKeys"])
        ? raw["envKeys"].filter((name): name is string => typeof name === "string")
        : [],
    };
  } catch {
    return { envKeys: [] };
  }
}

function writeChatModelMemory(env: NodeJS.ProcessEnv, memory: ChatModelMemory): void {
  try {
    writeChatConfigFileAtomically(path.join(profileHome(env), CHAT_MODEL_MEMORY_FILE), {
      ...memory,
    });
  } catch {
    // A read-only home costs the memory, never the chat.
  }
}

/** Remembers the provider a chat just used, when it is one the person saved. */
export async function rememberChatVendor(env: NodeJS.ProcessEnv, vendor: string): Promise<void> {
  const memory = readChatModelMemory(env);
  if (memory.lastVendor === vendor || !(await storedChatVendors(env)).has(vendor as ConnectVendor))
    return;
  writeChatModelMemory(env, { ...memory, lastVendor: vendor });
}
