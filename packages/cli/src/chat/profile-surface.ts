import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { DEFAULT_PROFILE_NAME, OMEGA_PROFILE_ENV } from "../connect/store.js";
import { cutForDisplay } from "../display-cut.js";
import { ownField, regExpExec, regExpReplace, regExpTest, splitLiteral } from "../own-fields.js";
import {
  assertProfileAccess,
  captureProfileRequester,
  createProfile,
  exportProfile,
  loadProfileRegistry,
  profileConnectStore,
  profileConnection,
  profileHome,
  resolveActiveProfileName,
  setActiveProfile,
  setProfileBudget,
  setProfileConnection,
  type ProfileBudget,
  type ProfileConnection,
  type ProfileRecord,
  type ProfileRequester,
  type SignedProfileExport,
} from "./profiles.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

/**
 * W3-14 `/profiles` — the operator surface over the tenant model in {@link file://./profiles.ts}.
 * Thin shell: parse the sub-command, call the pure profile store, format truthfully. It NEVER prints
 * secret material — `export` and the credential inventory show vendor names + auth mode only.
 *
 * Copy speaks mechanisms: switching the active profile takes effect on the NEXT launch (or a launch
 * with `OMEGA_PROFILE=<name>`), because a running session already resolved its credentials/namespace;
 * the surface says so instead of pretending it hot-swaps the tenant mid-turn.
 */

const PROFILES_PROTOCOL_UI = "omega-chat-profiles/v0";

export interface ProfilesSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly now?: () => Date;
}

export function createProfilesSlashCommand<Ctx>(input: ProfilesSlashCommandInput): ChatSlashCommand<Ctx> {
  const requester = captureProfileRequester(ownField(input.io, "env") ?? process.env);
  return {
    name: "/profiles",
    summary: "named tenants — separate credentials, budget, memory (one local user; not a security boundary); /profiles [new|use|budget|connection|export]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      writeOut(input.io, await runProfilesCommand(input, line, requester));
    },
  };
}

interface ParsedArgs {
  readonly sub: string;
  readonly name?: string;
  readonly label?: string;
  readonly tokens?: number;
  readonly usd?: number;
  readonly json: boolean;
}

function parseArgs(input: ProfilesSlashCommandInput, line: string): ParsedArgs {
  const token = slashToken(line);
  let rest = token.length > 0 ? line.trim().slice(token.length).trim() : "";
  // Extract `--label` first (quote-aware) so a multi-word label survives whitespace tokenization.
  let label: string | undefined;
  const labelMatch = regExpExec(/--label\s+(?:"([^"]*)"|(\S+))/u, rest);
  if (labelMatch !== null) {
    label = (labelMatch[1] ?? labelMatch[2])?.trim();
    rest = `${rest.slice(0, labelMatch.index)}${rest.slice(labelMatch.index + labelMatch[0].length)}`.trim();
  }
  const parts = rest.length > 0 ? splitLiteral(regExpReplace(rest, /\s+/gu, " "), " ") : [];
  const json = input.json || parts.includes("--json");
  const positional: string[] = [];
  let tokens: number | undefined;
  let usd: number | undefined;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part === "--json") {
      continue;
    }
    if (part === "--tokens") {
      tokens = toPositive(parts[i + 1]);
      i += 1;
      continue;
    }
    if (part === "--usd") {
      usd = toPositive(parts[i + 1]);
      i += 1;
      continue;
    }
    positional.push(part);
  }
  return {
    sub: (positional[0] ?? "list").toLowerCase(),
    ...(positional[1] !== undefined ? { name: positional[1] } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(usd !== undefined ? { usd } : {}),
    json,
  };
}

function toPositive(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Route the line. Returns the output text (never throws — store errors become a rendered message). */
export async function runProfilesCommand(
  input: ProfilesSlashCommandInput, line: string,
  requester: ProfileRequester = captureProfileRequester(ownField(input.io, "env") ?? process.env)
): Promise<string> {
  const env = ownField(input.io, "env") ?? process.env;
  const rest = line.trim().slice(slashToken(line).length).trim();
  if (regExpTest(/^connection(?:\s|$)/iu, rest)) return renderConnection(input, env, rest.slice("connection".length).trim(), requester);
  const args = parseArgs(input, line);
  try {
    switch (args.sub) {
      case "new":
      case "create":
        return renderCreate(input, env, args);
      case "use":
      case "switch":
        return renderUse(input, env, args);
      case "budget":
        return renderBudget(input, env, args, requester);
      case "export":
        return await renderExport(input, env, args, requester);
      case "list":
      case "":
        return renderList(input, env, args);
      default:
        return renderError(args.json, `unknown sub-command "${args.sub}" — try /profiles [list|new|use|budget|connection|export].`);
    }
  } catch (error) {
    return renderError(args.json, error instanceof Error ? error.message : String(error));
  }
}

const CONNECTION_SET = "/profiles connection set [name] [--studio-server <url>] [--control-plane <url>] [--token-file <absolute-path>] [--control-plane-token-file <absolute-path>]";
const CONNECTION_NOTE = "tokenFile is the file holding the Studio token (datasets, experiment, evaluators); controlPlaneTokenFile holds the deploy management token.";
const CONNECTION_REPLACEMENT = "connection set replaces the whole connection. To keep Studio when adding deploy, repeat studioServer and tokenFile.";
const CONNECTION_EXAMPLE = "/profiles connection set staging --studio-server https://studio.example.test --token-file /secure/studio.token --control-plane https://deploy.example.test --control-plane-token-file /secure/deploy.token";
const CONNECTION_USAGE = `usage: ${CONNECTION_SET} [--json]; connection show [name] [--json]; connection clear [name] [--json]. Omit name for this session's profile (unchanged by /profiles use). ${CONNECTION_NOTE} ${CONNECTION_REPLACEMENT} Example: ${CONNECTION_EXAMPLE}`;
const CONNECTION_FLAGS = new Map<string, keyof ProfileConnection>([
  ["--studio-server", "studioServer"], ["--control-plane", "controlPlane"],
  ["--token-file", "tokenFile"], ["--control-plane-token-file", "controlPlaneTokenFile"],
]);

function connectionWords(line: string): string[] {
  const words: string[] = [];
  let rest = line.trim();
  while (rest.length > 0) {
    const match = regExpExec(/^(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?:\s+|$)/u, rest);
    if (match === null) throw new Error(CONNECTION_USAGE);
    words.push(match[1] ?? match[2] ?? match[3] ?? "");
    rest = rest.slice(match[0].length);
  }
  return words;
}

function renderConnection(
  input: ProfilesSlashCommandInput, env: NodeJS.ProcessEnv, line: string, requester: ProfileRequester
): string {
  const json = input.json || regExpTest(/(?:^|\s)--json(?:\s|$)/u, line);
  try {
    const words = connectionWords(line), action = words.shift();
    if (action !== "set" && action !== "show" && action !== "clear") throw new Error(CONNECTION_USAGE);
    const target = words[0] !== undefined && !words[0].startsWith("--") ? words.shift()! : requester.name;
    const settings: Partial<Record<keyof ProfileConnection, string>> = Object.create(null);
    const seen = new Set<string>();
    for (let i = 0; i < words.length; i += 1) {
      const flag = words[i]!;
      if (seen.has(flag)) throw new Error(CONNECTION_USAGE);
      seen.add(flag);
      if (flag === "--json") continue;
      const field = CONNECTION_FLAGS.get(flag);
      const value = words[i + 1];
      if (action !== "set" || field === undefined || value === undefined || value.startsWith("--")) throw new Error(CONNECTION_USAGE);
      settings[field] = value;
      i += 1;
    }
    if (action === "set" && Object.keys(settings).length === 0) throw new Error(CONNECTION_USAGE);
    const connection = action === "show" ? profileConnection(env, target, requester)
      : ownField(setProfileConnection(env, target, action === "clear" ? undefined : settings, requester), "connection");
    const shown: Record<string, string> = Object.create(null);
    if (connection !== undefined) {
      for (const field of CONNECTION_FLAGS.values()) {
        if (!Object.hasOwn(connection, field)) continue;
        const value = ownField(connection, field);
        if (typeof value === "string") shown[field] = cutForDisplay(value, 4096);
      }
    }
    const name = cutForDisplay(target.trim().toLowerCase(), 64);
    if (json) return jsonReceipt({ action: `connection-${action}`, name, connection: connection === undefined ? null : shown, note: CONNECTION_NOTE });
    const status = action === "clear" ? "cleared" : connection === undefined ? "not configured" : action === "set" ? "updated" : "configured";
    const details = Object.entries(shown).map(([key, value]) => `    ${key}: ${value}\n`).join("");
    return `\n  Connection for "${name}": ${status}.\n${details}    ${CONNECTION_NOTE}\n`;
  } catch (error) {
    const message = error instanceof Error ? error.message : "connection operation failed.";
    return renderError(json, cutForDisplay(regExpReplace(message, /[\p{C}\p{Zl}\p{Zp}]/gu, " "), 1000));
  }
}

function budgetFromArgs(args: ParsedArgs): ProfileBudget {
  return {
    ...(args.tokens !== undefined ? { tokenBudget: args.tokens } : {}),
    ...(args.usd !== undefined ? { costBudgetUsd: args.usd } : {}),
  };
}

function renderCreate(input: ProfilesSlashCommandInput, env: NodeJS.ProcessEnv, args: ParsedArgs): string {
  if (args.name === undefined) {
    return renderError(args.json, "usage: /profiles new <name> [--label \"...\"] [--tokens N] [--usd N]");
  }
  const record = createProfile({
    name: args.name,
    ...(args.label !== undefined ? { label: args.label } : {}),
    budget: budgetFromArgs(args),
    env,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  if (args.json) {
    return jsonReceipt({ action: "created", profile: recordView(env, record) });
  }
  return (
    `\n  Created profile "${record.name}" (tenant).\n` +
    `    namespace: ${profileHome(env, record.name)}  — its own credentials, keys, brain/ memory, sessions\n` +
    budgetLine(record.budget) +
    `    /profiles use ${record.name}   set it as the active tenant (run OMEGA_PROFILE=${record.name} omega chat to use it)\n`
  );
}

function renderUse(input: ProfilesSlashCommandInput, env: NodeJS.ProcessEnv, args: ParsedArgs): string {
  if (args.name === undefined) {
    return renderError(args.json, "usage: /profiles use <name>");
  }
  const next = setActiveProfile(env, args.name);
  const envActive = env[OMEGA_PROFILE_ENV]?.trim();
  const overridden = envActive !== undefined && envActive.length > 0 && envActive.toLowerCase() !== next.activeName;
  if (args.json) {
    return jsonReceipt({
      action: "activated",
      activeName: next.activeName,
      effectiveNow: false,
      ...(overridden ? { note: `overridden this session by ${OMEGA_PROFILE_ENV}=${envActive}` } : {}),
    });
  }
  const lines = [
    "",
    `  Active profile set to "${next.activeName}".  (saved as the default tenant)`,
    "    This session keeps the credentials + namespace it already resolved.",
    `    Run under it now or on the NEXT launch with:  OMEGA_PROFILE=${next.activeName} omega chat`,
  ];
  if (overridden) {
    lines.push(`    ⚠ this session is running under ${OMEGA_PROFILE_ENV}=${envActive}, which overrides the saved pointer.`);
  }
  return `${lines.join("\n")}\n`;
}

function renderBudget(input: ProfilesSlashCommandInput, env: NodeJS.ProcessEnv, args: ParsedArgs, requester: ProfileRequester): string {
  if (args.name === undefined) {
    return renderError(args.json, "usage: /profiles budget <name> [--tokens N] [--usd N]  (omit both to clear)");
  }
  const record = setProfileBudget(env, args.name, budgetFromArgs(args), requester);
  if (args.json) {
    return jsonReceipt({ action: "budget", profile: recordView(env, record) });
  }
  return (
    `\n  Budget for "${record.name}" updated.\n` +
    (record.budget !== undefined ? budgetLine(record.budget) : "    no budget — this profile is uncapped.\n")
  );
}

async function renderExport(input: ProfilesSlashCommandInput, env: NodeJS.ProcessEnv, args: ParsedArgs, requester: ProfileRequester): Promise<string> {
  const target = args.name ?? resolveActiveProfileName(env);
  assertProfileAccess({ requester, target });
  const credentials = await readCredentialInventory(env, target);
  const signed = exportProfile({
    env,
    name: target,
    requester,
    credentials,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  if (args.json) {
    return `${JSON.stringify({ profiles: { protocol: PROFILES_PROTOCOL_UI, action: "export", export: signed } })}\n`;
  }
  return renderSignedExport(signed);
}

async function readCredentialInventory(
  env: NodeJS.ProcessEnv,
  name: string
): Promise<readonly { readonly vendor: string; readonly authMode: string }[]> {
  try {
    const config = await profileConnectStore(env, name).load();
    return Object.values(config.credentials)
      .filter((cred): cred is NonNullable<typeof cred> => cred !== undefined)
      .map((cred) => ({ vendor: cred.vendor, authMode: cred.authMode }));
  } catch {
    // A locked-down (group-readable) or unreadable store must not leak; report an empty inventory.
    return [];
  }
}

function renderSignedExport(signed: SignedProfileExport): string {
  const { manifest } = signed;
  const creds =
    manifest.credentials.length > 0
      ? manifest.credentials.map((c) => `${c.vendor} (${c.authMode})`).join(", ")
      : "none";
  return (
    `\n  Signed export — profile "${manifest.name}" (${signed.algorithm})\n` +
    `    role: ${manifest.role}   memory: ${manifest.memoryNamespace}\n` +
    budgetLine(manifest.budget) +
    `    credentials (names only, no secrets): ${creds}\n` +
    `    signature: ${signed.signature}\n` +
    `    Verify on this machine with the profiles.key at your Omega home; a forged copy will not verify.\n` +
    `${JSON.stringify({ profiles: { protocol: PROFILES_PROTOCOL_UI, action: "export", export: signed } })}\n`
  );
}

function renderList(input: ProfilesSlashCommandInput, env: NodeJS.ProcessEnv, args: ParsedArgs): string {
  const registry = loadProfileRegistry(env);
  const active = resolveActiveProfileName(env);
  const rows: ProfileRecord[] = [
    { name: DEFAULT_PROFILE_NAME, role: "operator", createdAt: "" },
    ...registry.profiles,
  ];
  if (args.json) {
    return `${JSON.stringify({
      profiles: {
        protocol: PROFILES_PROTOCOL_UI,
        active,
        envOverride: env[OMEGA_PROFILE_ENV]?.trim() || undefined,
        profiles: rows.map((record) => recordView(env, record)),
      },
    })}\n`;
  }
  const lines = ["", "  Profiles (tenants) — separate credentials, budget and memory per name (one local user; not a security boundary between users).", ""];
  for (const record of rows) {
    const marker = record.name === active ? "●" : "○";
    const budget = record.budget !== undefined ? `  [${budgetSummary(record.budget)}]` : "";
    lines.push(`  ${marker} ${record.name}  (${record.role})${budget}`);
  }
  lines.push(
    "",
    "    /profiles new <name>        create a separate tenant (also: create)",
    "    /profiles use <name>        switch (next launch)",
    "    /profiles budget <name> …   cap tokens/USD",
    `    ${CONNECTION_SET}`,
    `      ${CONNECTION_NOTE} ${CONNECTION_REPLACEMENT}`,
    `      Example: ${CONNECTION_EXAMPLE}`,
    "    /profiles connection show [name] [--json] | connection clear [name]",
    "    /profiles export <name>     signed, structured export"
  );
  return `${lines.join("\n")}\n`;
}

function recordView(env: NodeJS.ProcessEnv, record: ProfileRecord): Record<string, unknown> {
  return {
    name: record.name,
    role: record.role,
    ...(record.label !== undefined ? { label: record.label } : {}),
    createdAt: record.createdAt,
    namespace: profileHome(env, record.name),
    ...(record.budget !== undefined ? { budget: record.budget } : {}),
  };
}

function budgetLine(budget: ProfileBudget | undefined): string {
  if (budget === undefined) {
    return "";
  }
  return `    budget: ${budgetSummary(budget)}\n`;
}

function budgetSummary(budget: ProfileBudget): string {
  const parts: string[] = [];
  if (budget.tokenBudget !== undefined) {
    parts.push(`${budget.tokenBudget.toLocaleString("en-US")} tokens`);
  }
  if (budget.costBudgetUsd !== undefined) {
    parts.push(`$${budget.costBudgetUsd}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "no cap";
}

function jsonReceipt(payload: Record<string, unknown>): string {
  return `${JSON.stringify({ profiles: { protocol: PROFILES_PROTOCOL_UI, ...payload } })}\n`;
}

function renderError(json: boolean, message: string): string {
  if (json) {
    return `${JSON.stringify({ profiles: { protocol: PROFILES_PROTOCOL_UI, error: message } })}\n`;
  }
  return `\n  ✗ ${message}\n`;
}
