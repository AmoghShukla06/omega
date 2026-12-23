/**
 * `omega providers` — the user-facing surface of the credential plane and the registry.
 *
 *   omega providers list                       every configured account (NEVER a secret)
 *   omega providers catalog [<provider>]       every provider/endpoint/model Omega can route to
 *   omega providers add <provider> --key-stdin add an account
 *   omega providers edit <accountId> [--label <name>] [--endpoint <id>]
 *   omega providers rotate <accountId> (--key-stdin | interactive masked prompt)
 *   omega providers remove <accountId>
 *   omega providers default <provider> <accountId>
 *   omega providers capabilities <ref>         what a route can do, and WHY we believe it
 *   omega providers check <ref> [--live]       the key a route binds (sends nothing; --live asks the vendor)
 *
 * ARGV DISCIPLINE: `--key-stdin` and the masked prompt are the supported ways to supply a key.
 * `--key <value>` is accepted (scripts exist) but WARNS, because argv is visible in `ps` output and
 * in shell history. `omega login` already refuses argv for OAuth material on exactly this reasoning.
 */
import {
  builtinModelRegistry,
  parseModelRef,
  MODEL_CAPABILITY_KEYS,
  type AuthMethodId,
  type ModelRegistry
} from "@omega/core";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaProviderStore } from "./provider-store.js";
import { describeAccount, type ProviderAccount, type ProviderSecretMaterial } from "./account.js";
import { boundApiKeyForLiveCheck, resolveModelSelection } from "./resolve-selection.js";
import { isLiveCheckRoute, liveCheckCustomModelsUrl, liveCheckHostMismatch, liveKeyCheck, vendorApiKeyCheckEndpoint, verifyVendorApiKey, type LiveCheckVendor, type VendorApiKeyVerification } from "./live-key-check.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog.js";
import { catalogBackedRegistry } from "./catalog-registry.js";
import { CONNECT_VENDORS, vendorEnvApiKey } from "../connect/backend.js";
import { readStdinBounded } from "../stdin-input.js";

export interface ProvidersCommandIo {
  readonly stdout: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: OmegaProviderStore;
  readonly registry?: ModelRegistry;
  /** Where the models.dev cache lives. Defaults to the profile-scoped Connect home. */
  readonly cacheDir?: string;
  /** Injected for tests; defaults to reading stdin to EOF. */
  readonly readStdin?: () => Promise<string>;
  /** Override TTY detection for `--key-stdin` interactive masked prompting. */
  readonly isTty?: boolean;
  /** Interactive masked input for commands such as `rotate` and `--key-stdin` on a TTY. */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean }) => Promise<string>;
  /** Injected network seam for credential verification. */
  readonly fetch?: typeof fetch;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

async function readAllStdin(): Promise<string> {
  return readStdinBounded(process.stdin);
}

const PROVIDERS_USAGE = [
  "omega provider <list|catalog|add|edit|rotate|remove|default|capabilities|check>",
  "",
  "  list          show configured provider accounts",
  "  catalog       show the known provider/model catalog",
  "  add           add a provider account (add --openai-compatible <base-url> [--auth-env NAME] [--discover]: a custom endpoint)",
  "  edit          change an account label or endpoint in place",
  "  rotate        check and replace an account's stored API key",
  "  remove        remove a provider account, or a custom provider by id (alias: rm)",
  "  default       set the default provider account",
  "  capabilities  show a provider's resolved capabilities (alias: caps)",
  "  check         resolve a model reference to its key (add --live to check the key with the vendor)",
  "",
  "  (`omega providers` is the same command. discover <id> lists a custom provider's /models into ~/.omega/models.json; confirm <id> --base-url <address> puts a provider of this project's file in use.)",
  ""
].join("\n");

export async function providersCommand(
  args: readonly string[],
  io: ProvidersCommandIo
): Promise<number> {
  const write = (line: string): void => {
    io.stdout.write(`${line}\n`);
  };
  const warn = (line: string): void => {
    (io.stderr ?? io.stdout).write(`${line}\n`);
  };
  const env = io.env ?? process.env;
  const store = io.store ?? new OmegaProviderStore({ env });
  // The catalog is layered in wherever it is available; without it every model capability resolves
  // `unknown`, which is safe but uninformative. Offline-first: a missing cache is not an error.
  const registry =
    io.registry ??
    (await catalogBackedRegistry({ env, ...(io.cacheDir !== undefined ? { cacheDir: io.cacheDir } : {}) }))
      .registry;
  const sub = args[0] ?? "list"; const custom = await customProviderCommand(args, io); if (custom !== undefined) return custom; // add --openai-compatible · discover · remove <custom id>

  // `--help` is a help request, not an unknown subcommand: render the inventory and exit 0.
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    write(PROVIDERS_USAGE);
    return 0;
  }

  switch (sub) {
    case "list":
      return await listAccounts({ args, store, env, write, json: args.includes("--json") });
    case "catalog":
      return catalog({ args, registry, write, json: args.includes("--json") });
    case "add":
      return await addAccount({ args, store, registry, write, warn, io });
    case "edit":
      return await editAccount({ args, store, registry, write, warn });
    case "rotate":
      return await rotateAccount({ args, store, registry, write, warn, io });
    case "remove":
    case "rm":
      return await removeAccount({ args, store, write, warn });
    case "default":
      return await setDefault({ args, store, write, warn });
    case "capabilities":
    case "caps":
      return capabilities({ args, registry, write, warn, json: args.includes("--json") });
    case "check":
      return await check({ args, store, registry, env, write, warn });
    default:
      warn(`Unknown subcommand "${sub}".\n${PROVIDERS_USAGE}`);
      return 1;
  }
}

/**
 * A vendor key read from the environment: the same lookup `omega auth status`, `omega doctor` and chat
 * use ({@link vendorEnvApiKey}). Only the variable NAME is reported, never its value.
 */
export interface EnvironmentProviderCredential {
  readonly providerId: string;
  readonly envVar: string;
  readonly stored: false;
}

export function environmentProviderCredentials(
  env: Readonly<Record<string, string | undefined>>
): EnvironmentProviderCredential[] {
  const found: EnvironmentProviderCredential[] = [];
  for (const vendor of CONNECT_VENDORS) {
    const fromEnv = vendorEnvApiKey(vendor, env);
    if (fromEnv !== undefined) found.push({ providerId: vendor, envVar: fromEnv.envVar, stored: false });
  }
  return found;
}

async function listAccounts(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly write: (line: string) => void;
  readonly json: boolean;
}): Promise<number> {
  const view = await input.store.list();
  const environment = environmentProviderCredentials(input.env);
  if (input.json) {
    // The view is `ProviderAccount[]` + defaults. There is no secret field to redact, by design;
    // `environment` names the variables only.
    input.write(JSON.stringify({ ...view, environment, ...customProvidersJsonField(input.env) }, null, 2));
    return 0;
  }
  if (view.accounts.length === 0 && environment.length === 0) {
    input.write("No provider accounts configured. Add one: omega provider add <provider> --key-stdin"); for (const line of customProvidersListLines({ env: input.env as NodeJS.ProcessEnv })) input.write(line);
    return 0;
  }
  if (view.accounts.length > 0) {
    input.write(`${view.accounts.length} account(s):`);
    for (const account of view.accounts) {
      const isDefault = view.defaults[account.providerId] === account.id;
      input.write(`  ${isDefault ? "*" : " "} ${describeAccount(account)}`);
    }
  } else {
    input.write("No stored provider accounts.");
  }
  if (environment.length > 0) {
    input.write("");
    input.write("From the environment (env, not stored):");
    for (const credential of environment) {
      input.write(`    ${credential.providerId}  apiKey (env ${credential.envVar})`);
    }
  }
  input.write("");
  input.write(view.accounts.length > 0 ? "* = this provider's default. Keys are never printed." : "Keys are never printed."); for (const line of customProvidersListLines({ env: input.env as NodeJS.ProcessEnv })) input.write(line);
  return 0;
}

function catalog(input: {
  readonly args: readonly string[];
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly json: boolean;
}): number {
  if (input.args.includes("--help") || input.args.includes("-h")) {
    input.write("Usage: omega provider catalog [<provider>] [--json]\n\n  every provider, endpoint and model Omega can route to; name a provider (or alias) to narrow it");
    return 0;
  }
  // The filter is the first POSITIONAL after `catalog`: taking args[1] blindly made `catalog --json`
  // filter on a provider named "--json" and print [] (MZ-08).
  const only = input.args.slice(1).find((arg) => !arg.startsWith("-"));
  const providers = input.registry
    .listProviders()
    .filter((provider) => only === undefined || provider.id === input.registry.providerId(only));
  if (input.json) {
    input.write(
      JSON.stringify(
        providers.map((provider) => ({
          id: provider.id,
          label: provider.label,
          aliases: provider.aliases,
          keyless: provider.keyless === true,
          endpoints: input.registry.listEndpoints(provider.id).map((endpoint) => ({
            id: endpoint.id,
            label: endpoint.label,
            transport: endpoint.transport,
            baseUrl: endpoint.baseUrl,
            authMethods: endpoint.authMethods,
            defaultModel: endpoint.defaultModel,
            modelAllowlist: endpoint.modelAllowlist
          })),
          models: input.registry.listModelIds(provider.id)
        })),
        null,
        2
      )
    );
    return 0;
  }
  for (const provider of providers) {
    input.write(`${provider.id}  ${provider.label}${provider.keyless === true ? "  (keyless, local)" : ""}`);
    for (const endpoint of input.registry.listEndpoints(provider.id)) {
      const models = endpoint.modelAllowlist ?? input.registry.listModelIds(provider.id);
      const shown = models.slice(0, 6).join(", ");
      const more = models.length > 6 ? `, … (${models.length})` : "";
      input.write(
        `    ${provider.id}/${endpoint.id}  ${endpoint.transport}  auth=${endpoint.authMethods.join("|")}  default=${endpoint.defaultModel ?? "-"}`
      );
      if (models.length > 0) input.write(`        models: ${shown}${more}`);
    }
  }
  return 0;
}

async function addAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly io: ProvidersCommandIo;
}): Promise<number> {
  const requested = input.args[1];
  if (requested === undefined) {
    input.warn("Usage: omega provider add <provider> [--endpoint <id>] [--label <name>] --key-stdin");
    return 1;
  }
  const provider = input.registry.provider(requested);
  if (provider === undefined) {
    input.warn(
      `Unknown provider "${maskEchoedSpan(requested)}". See: omega provider catalog. Known: ${maskEchoedSpan(input.registry
        .listProviders()
        .map((candidate) => candidate.id)
        .join(", "))}.`
    );
    return 1;
  }
  const endpointId = valueAfter(input.args, "--endpoint");
  if (endpointId !== undefined && input.registry.endpoint(provider.id, endpointId) === undefined) {
    input.warn(
      `Provider "${maskEchoedSpan(provider.id)}" has no endpoint "${maskEchoedSpan(endpointId)}". Known: ${maskEchoedSpan(input.registry.endpointIds(provider.id).join(", "))}.`
    );
    return 1;
  }

  let material: ProviderSecretMaterial;
  let authMethod: AuthMethodId;
  if (provider.keyless === true && !input.args.includes("--key-stdin") && valueAfter(input.args, "--key") === undefined) {
    material = { kind: "none" };
    authMethod = "none";
  } else {
    const inline = valueAfter(input.args, "--key");
    let raw: string | undefined;
    if (input.args.includes("--key-stdin")) {
      if (input.io.readStdin !== undefined) {
        raw = (await input.io.readStdin()).trim();
      } else if (input.io.prompt !== undefined || (input.io.isTty ?? Boolean(process.stdin.isTTY))) {
        const { readLine, closeInteractivePrompt, PromptInterruptedError } = await import("../auth-command.js");
        try {
          raw = (await (input.io.prompt ?? readLine)("Paste API key (input hidden): ", { masked: true })).trim();
        } catch (error) {
          if (error instanceof PromptInterruptedError) {
            input.warn("Cancelled; nothing stored.");
            return error.signal === "SIGINT" ? 130 : 1;
          }
          throw error;
        } finally {
          if (input.io.prompt === undefined) closeInteractivePrompt();
        }
      } else {
        raw = (await readAllStdin()).trim();
      }
    } else if (inline !== undefined) {
      // Not removed — scripts exist — but argv is visible in `ps` and in shell history.
      input.warn(
        "warning: --key puts the credential in process arguments, which are visible to other " +
          "processes and recorded in shell history. Prefer --key-stdin."
      );
      raw = inline.trim();
    }
    if (raw === undefined || raw.length === 0) {
      input.warn("No key supplied. Pipe it in: printf %s \"$KEY\" | omega provider add <provider> --key-stdin");
      return 1;
    }
    material = { kind: "api-key", secret: new RedactedSecret(raw, `${provider.id}-api-key`) };
    authMethod = "api-key";
  }

  const account = await input.store.addAccount({
    providerId: provider.id,
    ...(endpointId !== undefined ? { endpointId } : {}),
    label: valueAfter(input.args, "--label") ?? `${provider.label} key`,
    authMethod,
    material,
    ...(input.args.includes("--default") ? { makeDefault: true } : {})
  });
  // The RESPONSE is a ProviderAccount: there is no field on it that could carry the key back out.
  input.write(`Added ${describeAccount(account)}`);
  return 0;
}

async function editAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const accountId = input.args[1];
  if (accountId === undefined) {
    input.warn("Usage: omega provider edit <accountId> [--label <name>] [--endpoint <id>]");
    return 1;
  }
  const account = await input.store.account(accountId);
  if (account === undefined) {
    input.warn(`No account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  if (account.provenance === "connect-v1") {
    input.warn(`"${maskEchoedSpan(accountId)}" comes from the legacy connect.json store and is read-only here. Use: omega logout ${maskEchoedSpan(account.providerId)}`);
    return 1;
  }
  const endpointId = valueAfter(input.args, "--endpoint");
  if (endpointId !== undefined && input.registry.endpoint(account.providerId, endpointId) === undefined) {
    input.warn(`Provider "${maskEchoedSpan(account.providerId)}" has no endpoint "${maskEchoedSpan(endpointId)}". Known: ${maskEchoedSpan(input.registry.endpointIds(account.providerId).join(", "))}.`);
    return 1;
  }
  const label = valueAfter(input.args, "--label");
  if (label === undefined && endpointId === undefined) {
    input.warn("Usage: omega provider edit <accountId> [--label <name>] [--endpoint <id>]");
    return 1;
  }
  const updated = await input.store.updateAccount(accountId, { ...(label !== undefined ? { label } : {}), ...(endpointId !== undefined ? { endpointId } : {}) });
  if (updated === undefined) {
    input.warn(`Could not update account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  input.write(`Updated ${describeAccount(updated)}`);
  return 0;
}

async function rotateAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly io: ProvidersCommandIo;
}): Promise<number> {
  const accountId = input.args[1];
  if (accountId === undefined) {
    input.warn("Usage: omega provider rotate <accountId> [--key-stdin]");
    return 1;
  }
  const account = await input.store.account(accountId);
  if (account === undefined) {
    input.warn(`No account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  if (account.provenance === "connect-v1") {
    input.warn(`"${maskEchoedSpan(accountId)}" comes from the legacy connect.json store and is read-only here. Use: omega logout ${maskEchoedSpan(account.providerId)}`);
    return 1;
  }
  if (account.authMethod !== "api-key" && account.authMethod !== "none") {
    input.warn(`"${maskEchoedSpan(accountId)}" is a sign-in account (${account.authMethod}), so it has no API key to replace. Add a key with: omega provider add ${maskEchoedSpan(account.providerId)}`);
    return 1;
  }
  let raw: string | undefined;
  if (input.args.includes("--key-stdin")) {
    raw = (await (input.io.readStdin ?? readAllStdin)()).trim();
  } else if (valueAfter(input.args, "--key") !== undefined) {
    input.warn("warning: --key puts the credential in process arguments, which are visible to other processes and recorded in shell history. Prefer a masked prompt or --key-stdin.");
    raw = valueAfter(input.args, "--key")!.trim();
  } else if (input.io.prompt !== undefined) {
    raw = (await input.io.prompt("New API key: ", { masked: true })).trim();
  }
  if (raw === undefined || raw.length === 0) {
    input.warn("No key supplied. Run interactively for a masked prompt or pipe it in: printf %s \"$KEY\" | omega provider rotate <accountId> --key-stdin");
    return 1;
  }
  const verification = await checkReplacementKey(account, raw, input);
  if (verification.status === "rejected") {
    const detail = verification.reason !== undefined ? `: ${maskEchoedSpan(verification.reason)}` : "";
    input.warn(`${maskEchoedSpan(account.providerId)} rejected the new key (HTTP ${verification.httpStatus}${detail}). The old key is still active.`);
    return 1;
  }
  const updated = await input.store.replaceSecret(accountId, { kind: "api-key", secret: new RedactedSecret(raw, `${account.providerId}-api-key`) });
  if (updated === undefined) {
    input.warn(`Could not rotate account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  input.write(
    `Rotated ${describeAccount(updated)}. The old key was replaced` +
      (verification.status === "verified"
        ? " after verification."
        : `, and the new key was not checked (${maskEchoedSpan(verification.reason)}).`) +
      " A chat that is already open uses the old key until you restart it."
  );
  return 0;
}

/**
 * Checks a replacement key as `omega login` checks a new one: only a key the vendor rejects is refused, and a check that
 * cannot run says why. An account on an endpoint of its own holds a key for that host, so nothing is sent to the vendor's.
 */
async function checkReplacementKey(
  account: ProviderAccount,
  key: string,
  input: { readonly registry: ModelRegistry; readonly io: ProvidersCommandIo }
): Promise<VendorApiKeyVerification> {
  const vendor = CONNECT_VENDORS.find((candidate) => candidate === account.providerId);
  if (vendor === undefined) return { status: "unsupported", reason: `Omega has no key check for ${account.providerId}` };
  const checkUrl = vendorApiKeyCheckEndpoint(vendor)?.url;
  const ownUrl = account.endpointId === undefined
    ? undefined
    : input.registry.endpoint(account.providerId, account.endpointId)?.baseUrl;
  if (checkUrl !== undefined && ownUrl !== undefined && hostOf(ownUrl) !== hostOf(checkUrl)) {
    return { status: "unsupported", reason: `the account uses ${hostOf(ownUrl) ?? "its own endpoint"}, not ${hostOf(checkUrl)}` };
  }
  return await verifyVendorApiKey(vendor, key, {
    env: input.io.env ?? process.env,
    ...(input.io.fetch !== undefined ? { fetch: input.io.fetch } : {})
  });
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

async function removeAccount(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const accountId = input.args[1];
  if (accountId === undefined) {
    input.warn("Usage: omega provider remove <accountId>");
    return 1;
  }
  const account = await input.store.account(accountId);
  if (account?.provenance === "connect-v1") {
    input.warn(
      `"${maskEchoedSpan(accountId)}" comes from the legacy connect.json store and is read-only here. Use: omega logout ${maskEchoedSpan(account.providerId)}`
    );
    return 1;
  }
  if (!(await input.store.removeAccount(accountId))) {
    input.warn(`No account "${maskEchoedSpan(accountId)}".`);
    return 1;
  }
  input.write(`Removed ${accountId}.`);
  return 0;
}

async function setDefault(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const [, providerId, accountId] = input.args;
  if (providerId === undefined || accountId === undefined) {
    input.warn("Usage: omega provider default <provider> <accountId>");
    return 1;
  }
  if (!(await input.store.setDefault(providerId, accountId))) {
    input.warn(`"${maskEchoedSpan(accountId)}" is not an account for provider "${maskEchoedSpan(providerId)}".`);
    return 1;
  }
  input.write(`${providerId} now defaults to ${accountId}.`);
  return 0;
}

function capabilities(input: {
  readonly args: readonly string[];
  readonly registry: ModelRegistry;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly json: boolean;
}): number {
  const raw = input.args[1];
  if (raw === undefined) {
    input.warn("Usage: omega provider capabilities <provider>/<endpoint>/<model>");
    return 1;
  }
  const parsed = parseModelRef(raw, {
    providerIds: (candidate) => input.registry.providerId(candidate),
    endpointIds: (providerId) => input.registry.endpointIds(providerId)
  });
  if (parsed.kind !== "ref") {
    input.warn(
      parsed.kind === "error"
        ? parsed.message
        : `"${maskEchoedSpan(raw)}" is a bare model id. Qualify it: <provider>/<model> or <provider>/<endpoint>/<model>.`
    );
    return 1;
  }
  const routing = input.registry.resolveRoute({ ref: parsed.ref, allowUnlistedModel: true });
  if (!routing.ok) {
    input.warn(routing.message);
    return 1;
  }
  const route = routing.route;
  if (input.json) {
    input.write(
      JSON.stringify(
        {
          ref: route.ref,
          transport: route.transport,
          baseUrl: route.endpoint.baseUrl,
          modelKnown: route.modelKnown,
          status: route.status,
          limits: route.limits,
          price: route.price,
          capabilities: route.capabilities
        },
        null,
        2
      )
    );
    return 0;
  }
  input.write(
    `${route.ref.providerId}/${route.ref.endpointId}/${route.ref.modelId}   transport=${route.transport}` +
      `   catalogued=${route.modelKnown ? "yes" : "NO (all model capabilities unknown)"}`
  );
  input.write("");
  for (const key of MODEL_CAPABILITY_KEYS) {
    const capability = route.capabilities[key];
    const note = capability.note !== undefined ? `  — ${capability.note}` : "";
    input.write(`  ${key.padEnd(22)} ${capability.value.padEnd(8)} ${capability.source.padEnd(10)}${note}`);
  }
  input.write("");
  input.write(
    `  limits: context=${route.limits.contextTokens?.value ?? "unknown"}` +
      `  input=${route.limits.inputTokens?.value ?? "unknown"}` +
      `  output=${route.limits.outputTokens?.value ?? "unknown"}`
  );
  return 0;
}

/**
 * Resolve a reference all the way to a bound provider, WITHOUT sending a request: the key is found, not checked. With
 * `--live` (Anthropic and OpenAI), one GET to the vendor's models endpoint with that key says whether the vendor
 * accepts it: active (exit 0), refused, unreachable or not checked (exit 1).
 */
async function check(input: {
  readonly args: readonly string[];
  readonly store: OmegaProviderStore;
  readonly registry: ModelRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly write: (line: string) => void;
  readonly warn: (line: string) => void;
}): Promise<number> {
  const raw = input.args.slice(1).find((arg) => !arg.startsWith("--"));
  const live = input.args.includes("--live");
  if (raw === undefined) {
    input.warn("Usage: omega provider check <provider>/<endpoint>/<model> [--live]");
    return 1;
  }
  const parsed = parseModelRef(raw, {
    providerIds: (candidate) => input.registry.providerId(candidate),
    endpointIds: (providerId) => input.registry.endpointIds(providerId)
  });
  if (parsed.kind !== "ref") {
    input.warn(`"${maskEchoedSpan(raw)}" is not a qualified model reference.`);
    return 1;
  }
  const resolution = await resolveModelSelection({
    selection: { ref: parsed.ref },
    store: input.store,
    registry: input.registry,
    env: input.env
  });
  if (!resolution.ok) {
    input.warn(`${maskEchoedSpan(resolution.code)}: ${maskEchoedSpan(resolution.message)}`);
    return 1;
  }
  const route = resolution.route.ref;
  const name = `${route.providerId}/${route.endpointId}/${route.modelId}`;
  const account = resolution.account !== undefined ? `  account=${resolution.account.id}` : "";
  const credential = `credential=${resolution.credentialSource}${account}`;
  const checkable = isLiveCheckRoute(route.providerId, route.endpointId);
  if (live && !checkable) {
    input.warn(`--live checks anthropic, openai, and openrouter keys on their api endpoints; ${maskEchoedSpan(`${route.providerId}/${route.endpointId}`)} is not one of them. Without --live, check resolves the key and sends nothing.`);
    return 1;
  }
  if (!live) {
    if (resolution.credentialSource === "keyless") {
      input.write(`ok  ${name}  transport=${resolution.route.transport}  ${credential}`);
      return 0;
    }
    const offer = checkable ? "; add --live to check it" : "";
    input.write(`key found  ${name}  transport=${resolution.route.transport}  ${credential}  (not checked with ${route.providerId}${offer})`);
    return 0;
  }
  const vendor = route.providerId as LiveCheckVendor;
  const checkEnv = input.env ?? process.env;
  const envBaseOverride = vendor === "anthropic"
    ? (checkEnv.ANTHROPIC_BASE_URL?.trim() || undefined)
    : vendor === "openai"
      ? (checkEnv.OPENAI_BASE_URL?.trim() || undefined)
      : vendor === "openrouter"
        ? (checkEnv.OPENROUTER_BASE_URL?.trim() || undefined)
        : undefined;
  const target = {
    label: `${route.providerId}/${route.endpointId}`,
    baseUrl: envBaseOverride ?? (resolution.route.endpoint.baseUrl as unknown),
    ...(envBaseOverride !== undefined ? { allowCustomBaseUrl: true as const } : {})
  };
  const mismatch = envBaseOverride !== undefined
    ? (liveCheckCustomModelsUrl(vendor, envBaseOverride) === undefined
        ? liveCheckHostMismatch(vendor, target.label, target.baseUrl)
        : undefined)
    : liveCheckHostMismatch(vendor, target.label, target.baseUrl);
  if (mismatch !== undefined) {
    input.write(maskEchoedSpan(`not checked  ${name}  ${credential}`));
    input.write(maskEchoedSpan(mismatch));
    return 1;
  }
  const key = await boundApiKeyForLiveCheck({ selection: { ref: parsed.ref }, store: input.store, registry: input.registry, env: input.env });
  if (key === undefined) {
    input.warn(`--live checks API keys; the credential for ${maskEchoedSpan(name)} (${maskEchoedSpan(resolution.credentialSource)}) is not one.`);
    return 1;
  }
  const keyEnv = chatProviderCatalogEntryForBackend(vendor)?.apiKeyEnv;
  const fix = resolution.credentialSource === "env" && keyEnv !== undefined
    ? `Set ${keyEnv} to a valid key and run again.`
    : `Save a valid key with omega provider add ${vendor} --key-stdin, then check again.`;
  const result = await liveKeyCheck(vendor, key, fix, target);
  if (result.outcome === "active") {
    input.write(maskEchoedSpan(`active  ${name}  ${credential}  (${vendor} accepted the key: GET ${result.url} ${result.status})`));
    return 0;
  }
  input.write(maskEchoedSpan(`${result.outcome === "not-checked" ? "not checked" : result.outcome}  ${name}  ${credential}`));
  input.write(maskEchoedSpan(result.line));
  return 1;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "../environment-variable-name.js";
import { customProvidersListJson, customProvidersListLines, isProvidersRegistryInvocation, providersRegistryCommand } from "../models-registry-command.js";

/** `omega providers add --openai-compatible …`, `discover <id>` and `remove <custom id>`: the model registry overlay's providers. */
async function customProviderCommand(args: readonly string[], io: ProvidersCommandIo): Promise<number | undefined> {
  const registryIo = { stdout: io.stdout, ...(io.stderr !== undefined ? { stderr: io.stderr } : {}), ...(io.env !== undefined ? { env: io.env } : {}), ...(io.store !== undefined ? { store: io.store } : {}), ...(io.readStdin !== undefined ? { readStdin: io.readStdin } : {}) };
  return isProvidersRegistryInvocation(args, registryIo) ? await providersRegistryCommand(args, registryIo) : undefined;
}

/** `{ custom: [...] }` for `omega providers list --json` when models.json defines providers; `{}` otherwise (the shape is unchanged). */
function customProvidersJsonField(env: Readonly<Record<string, string | undefined>>): { readonly custom?: readonly Record<string, unknown>[] } {
  const custom = customProvidersListJson({ env: env as NodeJS.ProcessEnv });
  return custom !== undefined ? { custom } : {};
}
