import {
  assertProfileAccess, captureProfileRequester, createProfile, defaultProfileRecord, getProfile,
  loadProfileRegistry, profileConnection, setActiveProfile, setProfileConnection,
  type ProfileConnection, type ProfileRecord, type ProfileRequester,
} from "./chat/profiles.js";
import { profileSlug } from "./connect/store.js";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace } from "./own-fields.js";

export interface ProfilesCommandIo {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}
export const PROFILES_COMMAND_USAGE = [
  "omega profiles list [--json]",
  "omega profiles show [name] [--json]",
  "omega profiles create <name> [--label <text>] (alias: new)",
  "omega profiles use <name>",
  "omega profiles connection set [name] [--studio-server <url>] [--control-plane <url>] [--token-file <absolute-path>]",
  "omega profiles connection show [name] [--json]",
  "omega profiles connection clear [name]",
];
const LIST_LIMIT = 100;
function requireUsage(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
function printable(text: string, limit = 4096): string {
  return cutForDisplay(regExpReplace(maskForDisplay(text), /[\p{C}\p{Zl}\p{Zp}]/gu, " "), limit);
}
function connectionView(connection: ProfileConnection | undefined): ProfileConnection | null {
  if (connection === undefined) return null;
  const shown: { studioServer?: string; controlPlane?: string; tokenFile?: string } = {};
  for (const field of ["studioServer", "controlPlane", "tokenFile"] as const) {
    const value = Object.hasOwn(connection, field) ? ownField(connection, field) : undefined;
    if (typeof value === "string") shown[field] = printable(value);
  }
  return shown;
}
interface ProfileView {
  readonly name: string;
  readonly role: string;
  readonly active: boolean;
  readonly label?: string;
  readonly connection?: ProfileConnection | null;
  readonly connectionAccess?: "denied";
}
function recordConnection(record: ProfileRecord): ProfileConnection | undefined {
  return Object.hasOwn(record, "connection") ? ownField(record, "connection") : undefined;
}
function profileView(record: ProfileRecord, requester: ProfileRequester): ProfileView {
  const base = { name: printable(record.name, 64), role: record.role, active: record.name === requester.name };
  // The slash list exposes names/roles, not another tenant's namespace. Do not turn
  // the added connection summary into a cross-tenant metadata read.
  if (requester.role !== "operator" && requester.name !== record.name) return { ...base, connectionAccess: "denied" };
  assertProfileAccess({ requester, target: record.name });
  const label = Object.hasOwn(record, "label") ? ownField(record, "label") : undefined;
  return { ...base, ...(typeof label === "string" ? { label: printable(label, 120) } : {}), connection: connectionView(recordConnection(record)) };
}
function connectionText(connection: ProfileConnection | null | undefined): string {
  if (connection === null || connection === undefined) return "  connection: not configured\n";
  return Object.entries(connection).map(([key, value]) => `  ${key}: ${value}\n`).join("");
}
function profileText(view: ProfileView): string {
  const label = Object.hasOwn(view, "label") ? ownField(view, "label") : undefined;
  const denied = Object.hasOwn(view, "connectionAccess") && ownField(view, "connectionAccess") === "denied";
  return `${view.active ? "*" : "-"} ${view.name} (${view.role})${label === undefined ? "" : ` — ${label}`}\n`
    + (denied ? "  connection: access denied\n" : connectionText(Object.hasOwn(view, "connection") ? ownField(view, "connection") : undefined));
}

/** Exact tokens only: an attached option value and everything after `--` are data. */
export function profilesHelpRequested(args: readonly string[]): boolean {
  if (!args.length || args[0] === "help") return true;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-h" || arg === "--help") return true;
  }
  return false;
}

/** Local metadata only: use the slash surface's store and validation; never open tokenFile. */
export async function profilesCommand(args: readonly string[], io: ProfilesCommandIo = {}): Promise<number> {
  const env = (Object.hasOwn(io, "env") ? ownField(io, "env") : undefined) ?? process.env;
  const stdout = (Object.hasOwn(io, "stdout") ? ownField(io, "stdout") : undefined) ?? ((text: string) => void process.stdout.write(text));
  const stderr = (Object.hasOwn(io, "stderr") ? ownField(io, "stderr") : undefined) ?? ((text: string) => void process.stderr.write(text));
  if (profilesHelpRequested(args)) {
    stdout(`${PROFILES_COMMAND_USAGE.join("\n")}\nLocal profile metadata; tokenFile is a path only, never read. Connection set replaces settings. Omit name for the active profile; OMEGA_PROFILE overrides the saved pointer. List shows at most ${LIST_LIMIT} profiles; fields are bounded for display.\n`);
    return 0;
  }
  try {
    const rawAction = args[0]!;
    const action = rawAction === "new" ? "create" : rawAction;
    const connectionAction = action === "connection" ? args[1] : undefined;
    requireUsage(["list", "show", "create", "use", "connection"].includes(action), "Unknown profiles action; use omega profiles --help.");
    requireUsage(action !== "connection" || ["set", "show", "clear"].includes(connectionAction ?? ""), "Expected connection set, show or clear.");
    const allowed = action === "create" ? ["--label"]
      : action === "list" || action === "show" || connectionAction === "show" ? ["--json"]
      : connectionAction === "set" ? ["--studio-server", "--control-plane", "--token-file"] : [];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let index = action === "connection" ? 2 : 1; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--") { positional.push(...args.slice(index + 1)); break; }
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      const equals = arg.indexOf("="), flag = equals < 0 ? arg : arg.slice(0, equals);
      requireUsage(allowed.includes(flag) && !options.has(flag) && !(flag === "--json" && equals >= 0), "Unknown or repeated option.");
      const value = equals >= 0 ? arg.slice(equals + 1) : flag === "--json" ? "true" : args[++index];
      requireUsage(value !== undefined && value.length > 0 && (equals >= 0 || !value.startsWith("--")), "Missing option value.");
      options.set(flag, value);
    }
    requireUsage(action === "list" ? positional.length === 0
      : action === "create" || action === "use" ? positional.length === 1 : positional.length <= 1, "Wrong number of arguments; use omega profiles --help.");
    const requester = captureProfileRequester(env);
    const target = positional[0] ?? requester.name;
    const json = options.has("--json");
    const emit = (value: unknown, text: string) => stdout(json ? `${JSON.stringify(value)}\n` : text);
    if (action === "list") {
      const records = [defaultProfileRecord(), ...loadProfileRegistry(env).profiles];
      const profiles = records.slice(0, LIST_LIMIT).map((record) => profileView(record, requester));
      const truncated = records.length > LIST_LIMIT;
      emit({ active: printable(requester.name, 64), profiles, ...(truncated ? { truncated: true, total: records.length } : {}) },
        profiles.map(profileText).join("") + (truncated ? `Showing ${LIST_LIMIT} of ${records.length} profiles; use show <name> for others.\n` : ""));
    } else if (action === "show") {
      const name = profileSlug(target);
      requireUsage(name !== undefined, "Invalid profile name.");
      assertProfileAccess({ requester, target: name });
      const record = getProfile(env, name);
      requireUsage(record !== undefined, "Profile does not exist.");
      const view = profileView(record, requester);
      emit(view, profileText(view));
    } else if (action === "create") {
      // Like /profiles create/use, local tenant creation and pointer selection do
      // not grant a running session cross-profile namespace access.
      const label = options.get("--label");
      const record = createProfile({ name: target, env, ...(label === undefined ? {} : { label }) });
      stdout(`Created profile "${printable(record.name, 64)}" (tenant).\n`);
    } else if (action === "use") {
      const next = setActiveProfile(env, target);
      const override = Object.hasOwn(env, "OMEGA_PROFILE") ? ownField(env, "OMEGA_PROFILE") : undefined;
      const effective = typeof override === "string" ? profileSlug(override) : undefined;
      stdout(effective !== undefined && effective !== next.activeName
        ? `Saved default profile "${printable(next.activeName, 64)}". OMEGA_PROFILE keeps "${printable(effective, 64)}" effective while it is set.\n`
        : `Active profile set to "${printable(next.activeName, 64)}" for the next launch. Existing sessions keep their namespace.\n`);
    } else {
      const settings: { studioServer?: string; controlPlane?: string; tokenFile?: string } = {};
      for (const [flag, field] of [["--studio-server", "studioServer"], ["--control-plane", "controlPlane"], ["--token-file", "tokenFile"]] as const) {
        const value = options.get(flag);
        if (value !== undefined) settings[field] = value;
      }
      requireUsage(connectionAction !== "set" || Object.keys(settings).length > 0, "Connection set needs at least one setting.");
      const connection = connectionView(connectionAction === "show" ? profileConnection(env, target, requester)
        : recordConnection(setProfileConnection(env, target, connectionAction === "clear" ? undefined : settings, requester)));
      const name = printable(target.trim().toLowerCase(), 64);
      emit({ name, connection }, `Connection for "${name}"${connectionAction === "clear" ? " cleared" : ""}.\n${connectionText(connection)}`);
    }
    return 0;
  } catch (error) {
    stderr(`profiles: ${printable(error instanceof Error ? error.message : "Profile operation failed.", 1000)}\n`);
    return 2;
  }
}
