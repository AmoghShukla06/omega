/**
 * Doctor v2 check registry — pure, typed checks over an injected context, grouped
 * core / model / mcp / project. ONE registry serves both `omega doctor` (doctor-command.ts) and the
 * chat `/doctor` (health-surface.ts), so the two surfaces agree by construction.
 *
 * Model knowledge is DERIVED from `src/connect/backend.ts` `VENDOR_PROFILES` at call time — no
 * hand-copied model table lives here, so the doctor can never advertise (or a `--fix` plant) a model
 * id that drifted from what Connect actually resolves. Each check emits a measured/expected pair and,
 * where a single real command repairs it, a `fixCommand`; auto-repairs are DATA-only descriptors —
 * the side effect lives in fixes.ts so the checks stay unit-testable with no I/O.
 */
import { CONNECT_VENDORS, VENDOR_PROFILES, vendorForBackend } from "../connect/backend.js";
import { LIFECYCLE_HOOK_EVENTS, lifecycleHookErrorSummary, parseLifecycleHooksConfig } from "../chat/lifecycle-hooks.js";

export type DoctorStatus = "ok" | "warn" | "fail";
export type DoctorGroup = "core" | "model" | "mcp" | "project";

/** Section order for every doctor rendering (CLI and chat). */
export const DOCTOR_GROUPS: readonly DoctorGroup[] = ["core", "model", "mcp", "project"];

/** Node floor — matches the installer (bin/check-node.mjs) and release/support-matrix.json. */
export const NODE_FLOOR = "22.18.0";

/**
 * A repair `--fix` can apply. Data-only, and deliberately WITHOUT a model id: the fix resolves the
 * vendor's CURRENT default from `VENDOR_PROFILES` at write time (fixes.ts), so a stale id can never
 * be planted by a descriptor computed earlier.
 */
export type DoctorFix = { readonly description: string; readonly kind: "set-chat-backend"; readonly vendor: string };

/** File that supplied each effective backend/model setting (project overrides user per key). */
export interface DoctorChatConfigSources {
  readonly backend?: string;
  readonly model?: string;
}

export interface DoctorCheckResult {
  readonly id: string;
  readonly group: DoctorGroup;
  readonly label: string;
  readonly status: DoctorStatus;
  /** What the doctor observed on this machine. */
  readonly measured: string;
  /** Source paths for the config settings measured by this row, also rendered in `measured`. */
  readonly configSources?: DoctorChatConfigSources;
  /** What a healthy setup looks like (includes the manual remedy when no single command exists). */
  readonly expected: string;
  /** A real, existing command that repairs this — only set when the command truly does. */
  readonly fixCommand?: string;
  readonly fix?: DoctorFix;
}

/** The full registry contract: every run emits exactly these ids, in this order. */
export const DOCTOR_CHECK_IDS = [
  "node",
  "windows-prerequisites",
  "update-cache",
  "credentials",
  "chat-backend",
  "backend-vendor",
  "mcp-config",
  "mcp-command",
  "mcp-placeholder",
  "chat-config",
  "user-config", "browser"
] as const;

/** The CURRENT default model for a vendor, derived from `VENDOR_PROFILES` at call time. */
export function vendorDefaultModel(vendor: string): string | undefined {
  return (VENDOR_PROFILES as Record<string, { readonly defaultModel: string } | undefined>)[vendor]?.defaultModel;
}

// ── core ────────────────────────────────────────────────────────────────────────────────────────

/** Node must be ≥ NODE_FLOOR (major, minor and patch) — the same floor the installer enforces (node:sqlite etc. break below it). */
export function checkNodeVersion(version: string, min = NODE_FLOOR): DoctorCheckResult {
  const base = { id: "node", group: "core" as const, label: "Node.js", expected: `≥ v${min}, the installer's floor` };
  const parts = version.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(parts[0]) || (parts[0] ?? 0) <= 0) {
    return { ...base, status: "warn", measured: `couldn't parse Node version "${version}"` };
  }
  const floor = min.split(".").map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < floor.length; i++) {
    const have = Number.isFinite(parts[i]) ? (parts[i] as number) : 0;
    const need = floor[i] as number;
    if (have > need) break;
    if (have < need) {
      return { ...base, status: "fail", measured: `Node ${version}`, fixCommand: `nvm install ${floor[0]}` };
    }
  }
  return { ...base, status: "ok", measured: `Node ${version}` };
}

/** Windows needs Git and a Bash-capable environment until the chat shell can honor the user's shell. */
export function checkWindowsPrerequisites(
  platform: NodeJS.Platform | undefined,
  commandOnPath: (command: string) => boolean
): DoctorCheckResult {
  const base = {
    id: "windows-prerequisites",
    group: "core" as const,
    label: "Windows shell prerequisites",
    expected: "Windows: Git plus Git Bash or WSL; other platforms: no Windows prerequisites"
  };
  if (platform !== "win32") return { ...base, status: "ok", measured: "not applicable" };
  const git = commandOnPath("git");
  const bash = commandOnPath("bash");
  const wsl = commandOnPath("wsl");
  const shell = bash ? "Git Bash" : wsl ? "WSL" : undefined;
  if (git && shell !== undefined) return { ...base, status: "ok", measured: `Git and ${shell} found on PATH` };
  const missing = [!git ? "Git" : undefined, shell === undefined ? "Git Bash or WSL" : undefined]
    .filter((item): item is string => item !== undefined);
  return {
    ...base,
    status: "fail",
    measured: `missing ${missing.join(" and ")}; install Git for Windows and use Git Bash, or install WSL`,
    fixHint: "see the Windows prerequisites in the installation guide"
  };
}

/** A JSON file read result, injected by the command so the check stays pure. */
export interface DoctorJsonFile {
  readonly exists: boolean;
  readonly parsed?: Record<string, unknown>;
  readonly parseError?: string;
}

/** Per-user `~/.omega/update-check.json` sanity: readable JSON, lastCheck in the past, behind ≥ 0. */
export function checkUpdateCache(file: DoctorJsonFile, now: number): DoctorCheckResult {
  const base = { id: "update-cache", group: "core" as const, label: "update cache", expected: "readable JSON · lastCheck in the past · behind ≥ 0" };
  if (!file.exists) {
    return { ...base, status: "ok", measured: "none yet — written on the first update check" };
  }
  if (file.parseError !== undefined || file.parsed === undefined) {
    return { ...base, status: "warn", measured: `unreadable: ${(file.parseError ?? "not a JSON object").slice(0, 80)}`, fixCommand: "omega update --check" };
  }
  const lastCheck = file.parsed["lastCheck"];
  const behind = file.parsed["behind"];
  if (typeof lastCheck === "number" && lastCheck > now + 5 * 60_000) {
    return { ...base, status: "warn", measured: "lastCheck is in the future (clock skew?)", fixCommand: "omega update --check" };
  }
  if (behind !== undefined && (typeof behind !== "number" || behind < 0)) {
    return { ...base, status: "warn", measured: `behind=${String(behind)} isn't a count`, fixCommand: "omega update --check" };
  }
  const when = typeof lastCheck === "number" ? `checked ${describeAgo(now - lastCheck)}` : "never checked";
  return { ...base, status: "ok", measured: `${when}${typeof behind === "number" && behind > 0 ? ` · ${behind} update(s) behind` : ""}` };
}

function describeAgo(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) { return "just now"; }
  if (minutes < 60) { return `${minutes}m ago`; }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

// ── model (derived from VENDOR_PROFILES, never restated) ───────────────────────────────────────

/** The vendors whose keys `omega provider check --live` checks with the vendor. */
const LIVE_CHECK_VENDORS: readonly string[] = ["anthropic", "openai", "openrouter"];

/** A credential file read by the doctor, with a stable user-facing path label. */
export interface DoctorCredentialStoreFile {
  readonly path: string;
  readonly file: DoctorJsonFile;
}

/**
 * Is at least one AI provider's key found? The doctor reads the saved keys and the API-key variables and sends nothing,
 * so a found key is not checked with its vendor: the row says so, and names the `omega provider check --live` command
 * that checks one (for the first vendor it can check). Every credential store is checked here so parse/read failures
 * cannot silently turn into an apparent "no credentials" result.
 */
export function checkCredentials(
  configuredVendors: readonly string[],
  envFallbackVendors: readonly string[] = [],
  connectStoreFile?: DoctorJsonFile,
  additionalCredentialStores: readonly DoctorCredentialStoreFile[] = []
): DoctorCheckResult {
  const base = { id: "credentials", group: "model" as const, label: "AI connection", expected: "at least one vendor connected" };
  const brokenStores: DoctorCredentialStoreFile[] = [
    ...(connectStoreFile !== undefined ? [{ path: "~/.omega/connect.json", file: connectStoreFile }] : []),
    ...additionalCredentialStores
  ].filter(({ file }) => file.exists && (file.parseError !== undefined || file.parsed === undefined));
  if (brokenStores.length > 0) {
    const first = brokenStores[0]!;
    const detail = first.path === "~/.omega/connect.json"
      ? "unreadable ~/.omega/connect.json (invalid JSON)"
      : `unreadable ${first.path} (${(first.file.parseError ?? "invalid JSON").slice(0, 80)})`;
    const more = brokenStores.length > 1 ? ` · +${brokenStores.length - 1} more credential store error(s)` : "";
    return {
      ...base,
      status: "fail",
      measured: `${detail}${more} — saved credentials could not be loaded`,
      fixCommand: "omega login"
    };
  }
  if (configuredVendors.length === 0 && envFallbackVendors.length === 0) {
    return { ...base, status: "warn", measured: "none connected", fixCommand: "omega login" };
  }
  const envOnly = envFallbackVendors.filter((v) => !configuredVendors.includes(v));
  const vendors = [...configuredVendors, ...envOnly];
  const parts = [...configuredVendors, ...envOnly.map((v) => `${v} (API-key env var, not stored)`)];
  const notChecked = `not checked with ${vendors.length === 1 ? vendors[0] : "the vendors"}`;
  const live = vendors.find((v) => LIVE_CHECK_VENDORS.includes(v));
  const model = live === undefined ? undefined : vendorDefaultModel(live);
  const check = live === undefined || model === undefined
    ? ""
    : `. Check ${vendors.length === 1 ? "it" : "one"}: omega provider check ${live}/${model} --live`;
  return { ...base, status: "ok", measured: `key found: ${parts.join(", ")}, ${notChecked}${check}` };
}

export interface DoctorChatConfig {
  readonly backend?: string;
  readonly model?: string;
}

/**
 * The echo-trap check: chat pinned to the offline "echo" model. When an AI is connected that's the
 * bug that makes Omega look broken (fake replies) → offer the data fix; the fix descriptor carries
 * only the vendor — fixes.ts resolves the CURRENT default model at write time.
 */
export function checkChatBackend(config: DoctorChatConfig | undefined, connectedVendor: string | undefined): DoctorCheckResult {
  const base = { id: "chat-backend", group: "model" as const, label: "chat default model", expected: "a real vendor backend (echo is the offline stub)" };
  if (config === undefined) {
    return { ...base, status: "ok", measured: "no user or project chat config — connect defaults apply" };
  }
  const isEcho = config.backend === "echo" || config.model === "echo";
  if (!isEcho) {
    return { ...base, status: "ok", measured: `backend=${config.backend ?? "(default)"} · model=${config.model ?? "(default)"}` };
  }
  if (connectedVendor === undefined) {
    return { ...base, status: "warn", measured: "chat pinned to the offline 'echo' model and no AI is connected", fixCommand: "omega login" };
  }
  const current = vendorDefaultModel(connectedVendor);
  if (current === undefined) {
    // A credential for a vendor VENDOR_PROFILES doesn't know — nothing safe to write automatically.
    return { ...base, status: "warn", measured: `chat pinned to the offline 'echo' model; connected vendor "${connectedVendor}" has no known default model`, fixCommand: "omega login" };
  }
  return {
    ...base,
    status: "warn",
    measured: `chat pinned to the offline 'echo' model while ${connectedVendor} is connected — replies are fake`,
    fixCommand: "omega doctor --fix",
    fix: { description: `point the chat default at ${connectedVendor} (currently ${current})`, kind: "set-chat-backend", vendor: connectedVendor }
  };
}

/** A configured backend must be a vendor (or alias) `VENDOR_PROFILES` knows, or a built-in. */
export function checkBackendVendor(config: DoctorChatConfig | undefined): DoctorCheckResult {
  const base = { id: "backend-vendor", group: "model" as const, label: "backend vendor", expected: `one of: ${CONNECT_VENDORS.join(", ")} (or an alias) · echo/gateway/vertex are built-ins` };
  const backend = config?.backend;
  if (backend === undefined || backend.length === 0) {
    return { ...base, status: "ok", measured: "default backend selection" };
  }
  if (backend === "echo" || backend === "gateway" || backend === "vertex") {
    return { ...base, status: "ok", measured: `${backend} (built-in)` };
  }
  const vendor = vendorForBackend(backend);
  if (vendor === undefined) {
    return { ...base, status: "warn", measured: `backend "${backend}" isn't a vendor Connect knows`, fixCommand: "omega login" };
  }
  return { ...base, status: "ok", measured: `${backend} → ${vendor}` };
}

// ── mcp ─────────────────────────────────────────────────────────────────────────────────────────

/** One raw (unvalidated) MCP server entry, as read from `~/.omega/config.json`. */
export interface DoctorMcpEntry {
  readonly name?: unknown;
  readonly command?: unknown;
  readonly args?: unknown;
  readonly env?: unknown;
  readonly url?: unknown;
}

export interface DoctorMcpInput {
  /** Raw `mcpServers` entries from the USER config, undefined when none are declared. */
  readonly entries?: readonly DoctorMcpEntry[];
  /** MCP servers declared in the PROJECT chat config (ignored for safety — worth surfacing). */
  readonly projectDeclared: number;
}

/** MCP config shape: each entry needs a name plus a command or a url; project-scope entries never load. */
export function checkMcpConfig(input: DoctorMcpInput): DoctorCheckResult {
  const base = { id: "mcp-config", group: "mcp" as const, label: "MCP config", expected: "each entry in ~/.omega/config.json named, with a command or url" };
  const entries = input.entries ?? [];
  const malformed = entries.filter((e) => typeof e.name !== "string" || (typeof e.command !== "string" && typeof e.url !== "string"));
  if (malformed.length > 0) {
    return { ...base, status: "fail", measured: `${malformed.length} of ${entries.length} entries malformed (need name + command or url) — they are silently skipped at load` };
  }
  if (input.projectDeclared > 0) {
    return { ...base, status: "warn", measured: `${input.projectDeclared} server(s) declared in the project chat.config.json are ignored for safety — MCP servers load only from ~/.omega/config.json` };
  }
  if (entries.length === 0) {
    return { ...base, status: "ok", measured: "no MCP servers configured" };
  }
  return { ...base, status: "ok", measured: `${entries.length} server(s) configured` };
}

/** Every stdio server's command must resolve on PATH (url servers don't spawn anything). */
export function checkMcpCommands(entries: readonly DoctorMcpEntry[] | undefined, commandOnPath: (command: string) => boolean): DoctorCheckResult {
  const base = { id: "mcp-command", group: "mcp" as const, label: "MCP commands", expected: "every stdio server's command on PATH — install it or correct the entry (omega mcp get <name>)" };
  const stdio = (entries ?? []).filter((e): e is DoctorMcpEntry & { name: string; command: string } => typeof e.name === "string" && typeof e.command === "string");
  if (stdio.length === 0) {
    return { ...base, status: "ok", measured: "no stdio servers" };
  }
  const missing = stdio.filter((e) => !commandOnPath(e.command));
  if (missing.length > 0) {
    const detail = missing.slice(0, 3).map((e) => `"${e.name}": command "${e.command}" not found on PATH`).join(" · ");
    return { ...base, status: "fail", measured: detail + (missing.length > 3 ? ` · +${missing.length - 3} more` : "") };
  }
  return { ...base, status: "ok", measured: `${stdio.length} stdio command(s) on PATH` };
}

const PLACEHOLDER_PATTERN = /<[A-Za-z][A-Za-z0-9_ .-]*>/;

/** Literal `<path>`-style template placeholders mean a copied config was never filled in. */
export function checkMcpPlaceholders(entries: readonly DoctorMcpEntry[] | undefined): DoctorCheckResult {
  const base = { id: "mcp-placeholder", group: "mcp" as const, label: "MCP placeholders", expected: "real values in place of <placeholders> — edit ~/.omega/config.json" };
  const all = entries ?? [];
  if (all.length === 0) {
    return { ...base, status: "ok", measured: "no MCP servers configured" };
  }
  for (const entry of all) {
    const name = typeof entry.name === "string" ? entry.name : "(unnamed)";
    const strings: string[] = [
      ...(typeof entry.command === "string" ? [entry.command] : []),
      ...(Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : []),
      ...(typeof entry.url === "string" ? [entry.url] : []),
      ...(entry.env !== null && typeof entry.env === "object" ? Object.values(entry.env as Record<string, unknown>).filter((v): v is string => typeof v === "string") : [])
    ];
    const hit = strings.map((s) => PLACEHOLDER_PATTERN.exec(s)?.[0]).find((m) => m !== undefined);
    if (hit !== undefined) {
      return { ...base, status: "fail", measured: `"${name}" still contains literal "${hit}" — a template value was never filled in` };
    }
  }
  return { ...base, status: "ok", measured: "no template placeholders" };
}

// ── project ─────────────────────────────────────────────────────────────────────────────────────

/** `.omega/chat.config.json` must parse when present (a corrupt file silently loses every setting in it). */
export function checkChatConfigFile(file: DoctorJsonFile, warnings: readonly string[] = []): DoctorCheckResult {
  const base = { id: "chat-config", group: "project" as const, label: "project chat config", expected: "valid JSON object at .omega/chat.config.json — fix or delete the file" };
  if (!file.exists && warnings.length === 0) {
    return { ...base, status: "ok", measured: "none — defaults apply" };
  }
  if (file.exists && (file.parseError !== undefined || file.parsed === undefined)) {
    return { ...base, status: "fail", measured: `unreadable: ${(file.parseError ?? "not a JSON object").slice(0, 80)} — every setting in it is being ignored` };
  }
  const issues = findChatConfigSchemaIssues(file.parsed ?? {});
  if (issues.length > 0) {
    return { ...base, status: "fail", measured: `invalid field types: ${issues.slice(0, 4).join(", ")}${issues.length > 4 ? ` (+${issues.length - 4} more)` : ""}${warnings.map((warning) => ` · ${warning}`).join("")}` };
  }
  if (warnings.length > 0) return { ...base, status: "warn", measured: warnings.join(" · "), expected: "every setting in the file is used" };
  return { ...base, status: "ok", measured: "parses" };
}

/** `~/.omega/config.json` must parse when present (a corrupt file silently drops all MCP servers). */
export function checkUserConfigFile(file: DoctorJsonFile, warnings: readonly string[] = []): DoctorCheckResult {
  const base = { id: "user-config", group: "project" as const, label: "user config", expected: "valid JSON object at ~/.omega/config.json — fix or delete the file" };
  if (!file.exists) {
    return { ...base, status: "ok", measured: "none — defaults apply" };
  }
  if (file.parseError !== undefined || file.parsed === undefined) {
    return { ...base, status: "fail", measured: `unreadable: ${(file.parseError ?? "not a JSON object").slice(0, 80)} — MCP servers and settings in it are being ignored` };
  }
  const issues = findChatConfigSchemaIssues(file.parsed);
  if (issues.length > 0) {
    return { ...base, status: "fail", measured: `invalid field types: ${issues.slice(0, 4).join(", ")}${issues.length > 4 ? ` (+${issues.length - 4} more)` : ""}${warnings.map((warning) => ` · ${warning}`).join("")}` };
  }
  if (warnings.length > 0) return { ...base, status: "warn", measured: warnings.join(" · "), expected: "every setting in the file is used" };
  return { ...base, status: "ok", measured: "parses" };
}

// ── the registry runner ─────────────────────────────────────────────────────────────────────────

/** Everything the checks need, injected — the command builds this from the filesystem, tests build it inline. */
export interface DoctorContext {
  readonly nodeVersion: string;
  /** Runtime platform; omitted by older callers/tests, which means non-Windows. */
  readonly platform?: NodeJS.Platform;
  readonly configuredVendors: readonly string[];
  /** Vendors whose API-key env var is set (the fallback `omega auth status` reports). */
  readonly envFallbackVendors?: readonly string[];
  /**
   * Effective backend/model, resolved by the chat's own reader, readChatConfigScopes:
   * nested `chat` wins within each file, then project settings override user settings per key.
   * Undefined when neither scope contains a readable config object.
   */
  readonly chatConfig?: DoctorChatConfig;
  readonly chatConfigFile: DoctorJsonFile;
  readonly userConfigFile: DoctorJsonFile;
  /** What the chat warns about in the two files at startup. */
  readonly configWarnings?: readonly { readonly source: "user" | "project"; readonly message: string }[];
  readonly updateCacheFile: DoctorJsonFile;
  /** Optional parsed status of `~/.omega/connect.json` so corrupt credential stores fail closed. */
  readonly connectStoreFile?: DoctorJsonFile;
  /** Additional credential stores (`providers.json`, `auth.json`) checked for read/parse errors. */
  readonly additionalCredentialStores?: readonly DoctorCredentialStoreFile[];
  readonly mcp: DoctorMcpInput;
  readonly commandOnPath: (command: string) => boolean;
  readonly now: number;
  /** Browser-tools readiness; undefined reports the row as not checked. */
  readonly browser?: DoctorBrowserProbe;
}

/** Run every registered check, in `DOCTOR_CHECK_IDS` order. Pure. */
export function runDoctorChecks(ctx: DoctorContext): readonly DoctorCheckResult[] {
  const warningsOf = (source: "user" | "project"): string[] =>
    (ctx.configWarnings ?? []).filter((warning) => warning.source === source).map((warning) => warning.message);
  return [
    checkNodeVersion(ctx.nodeVersion),
    checkWindowsPrerequisites(ctx.platform, ctx.commandOnPath),
    checkUpdateCache(ctx.updateCacheFile, ctx.now),
    checkCredentials(
      ctx.configuredVendors,
      ctx.envFallbackVendors ?? [],
      ctx.connectStoreFile,
      ctx.additionalCredentialStores ?? []
    ),
    checkChatBackend(ctx.chatConfig, ctx.configuredVendors[0] ?? ctx.envFallbackVendors?.[0]),
    checkBackendVendor(ctx.chatConfig),
    checkMcpConfig(ctx.mcp),
    checkMcpCommands(ctx.mcp.entries, ctx.commandOnPath),
    checkMcpPlaceholders(ctx.mcp.entries),
    checkChatConfigFile(ctx.chatConfigFile, warningsOf("project")),
    checkUserConfigFile(ctx.userConfigFile, warningsOf("user")),
    checkBrowser(ctx.browser)
  ];
}

// ── what `omega init` recorded for the project in the current directory (RC walk R8) ───────────
// These come after the registry so the lines the docs cite above stay where they are. They are pure; the command
// (doctor-command.ts) reads the files. The sandbox row is not in DOCTOR_CHECK_IDS: it is added only where init's
// record says the sandbox is not ready.

/** The id of the row naming a sandbox `omega init` recorded as not ready. */
export const DOCTOR_INIT_SANDBOX_ID = "init-sandbox";

/** Where a new user finds what init found and the fixes: the generated README's Sandbox section. Not a command. */
export const DOCTOR_INIT_SANDBOX_HINT = "see README.md, Sandbox section";

/**
 * The project row for the sandbox, from the posture items `.omega/first-run.json` holds (as first-run-command.ts's
 * reader returns them): a warning only when init recorded a HOST refusal, i.e. a `sandbox` item `blocked` with a host
 * fix (`next` starting `Fix:`, the signal firstRunNextLine reads). A sandbox the user left out or set to `none` is
 * also `blocked`, but the host did not refuse it and init wrote no README Sandbox section: no row (lens P2). The row
 * says what init found, since doctor does not re-measure the host. The remedy is a README section, so it is a
 * `fixHint`, never a `fixCommand`.
 */
export function checkInitSandbox(
  items: readonly { readonly kind: string; readonly status: string; readonly next: string }[] | undefined
): DoctorCheckResult | undefined {
  if (items === undefined || !items.some((item) => item.kind === "sandbox" && item.status === "blocked" && item.next.startsWith("Fix:"))) {
    return undefined;
  }
  return {
    id: DOCTOR_INIT_SANDBOX_ID,
    group: "project",
    label: "sandbox",
    status: "warn",
    measured: "omega init found the agent's shell commands refused on this host",
    expected: `omega init's sandbox can run the agent's shell commands on this host — ${DOCTOR_INIT_SANDBOX_HINT}`,
    fixHint: DOCTOR_INIT_SANDBOX_HINT
  };
}

/** The credentials row's measurement when nothing is connected (checkCredentials). */
const NONE_CONNECTED = "none connected";

/**
 * The AI connection row for a project whose spec names the `echo` model, which needs no connection: with nothing
 * connected it says so, and keeps its status and `omega login` fix so the footer is unchanged. Any other row, model or
 * measurement is returned as it is.
 */
export function withEchoProjectConnection(result: DoctorCheckResult, specModel: unknown): DoctorCheckResult {
  if (result.id !== "credentials" || result.measured !== NONE_CONNECTED || specModel !== "echo") {
    return result;
  }
  return { ...result, measured: `${NONE_CONNECTED} (this project's echo model needs none)` };
}

// Declared here (interface merging), after the appended code, so the lines the docs cite above keep their place.
export interface DoctorCheckResult {
  /** Where the remedy is when no command repairs it (a README section): shown as `fix: <hint>`, never as a command or `Next:`. */
  readonly fixHint?: string;
}

// ── workspace feature health checks (memory store, lifecycle hooks, installed skill packs) ───────

export const DOCTOR_MEMORY_STORE_ID = "memory-store";
export const DOCTOR_HOOKS_CONFIG_ID = "hooks-config";
export const DOCTOR_SKILL_PACKS_ID = "skill-packs";

/**
 * Inspect `.omega/memory.json` when present in a project: surface corrupt JSON (fail) or quarantined
 * records awaiting human review (warn, pointing to `omega memory list --quarantined`). Absent file
 * yields `undefined` so projects without a local memory store keep the core check list unchanged.
 */
export function checkProjectMemoryStore(file: DoctorJsonFile): DoctorCheckResult | undefined {
  if (!file.exists) {
    return undefined;
  }
  const base = {
    id: DOCTOR_MEMORY_STORE_ID,
    group: "project" as const,
    label: "memory store",
    expected: "valid .omega/memory.json with no unreviewed quarantined records"
  };
  if (file.parseError !== undefined || file.parsed === undefined) {
    return {
      ...base,
      status: "fail",
      measured: `unreadable: ${(file.parseError ?? "not a JSON object").slice(0, 80)} — memory recall and writes are blocked`
    };
  }
  const records = Array.isArray(file.parsed["records"]) ? (file.parsed["records"] as unknown[]) : [];
  let quarantined = 0;
  for (const record of records) {
    if (record !== null && typeof record === "object") {
      const metadata = (record as Record<string, unknown>)["metadata"];
      if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
        const verdict = (metadata as Record<string, unknown>)["omegaQuarantine"];
        if (verdict !== null && typeof verdict === "object" && (verdict as Record<string, unknown>)["quarantined"] === true) {
          quarantined += 1;
        }
      }
    }
  }
  if (quarantined > 0) {
    return {
      ...base,
      status: "warn",
      measured: `${records.length} record${records.length === 1 ? "" : "s"} · ${quarantined} quarantined awaiting review`,
      fixCommand: 'omega memory search --query "*" --include-quarantined'
    };
  }
  return {
    ...base,
    status: "ok",
    measured: `${records.length} record${records.length === 1 ? "" : "s"} · 0 quarantined`
  };
}

/**
 * Inspect `.omega/hooks.json` when present in a project: confirm the lifecycle hooks config parses cleanly.
 */
export function checkProjectHooksConfig(file: DoctorJsonFile): DoctorCheckResult | undefined {
  if (!file.exists) {
    return undefined;
  }
  const base = {
    id: DOCTOR_HOOKS_CONFIG_ID,
    group: "project" as const,
    label: "lifecycle hooks",
    expected: `valid JSON object at .omega/hooks.json · events: ${LIFECYCLE_HOOK_EVENTS.join(", ")}`
  };
  if (file.parseError !== undefined || file.parsed === undefined) {
    return {
      ...base,
      status: "fail",
      measured: `unreadable: ${(file.parseError ?? "not a JSON object").slice(0, 80)} — lifecycle hooks are being ignored · supported events: ${LIFECYCLE_HOOK_EVENTS.join(", ")}`
    };
  }
  const validated = parseLifecycleHooksConfig(file.parsed);
  if (!validated.ok) {
    const shown = lifecycleHookErrorSummary(validated.errors) || "invalid lifecycle hooks schema";
    const loaded = validated.totalHooks ?? 0;
    // Same rule as the runtime loader: entry-scoped errors skip only those entries.
    const effect = validated.hooksByEvent !== undefined && loaded > 0
      ? `those entries are skipped; ${loaded} valid hook ${loaded === 1 ? "entry still loads" : "entries still load"}`
      : "ALL workspace hooks in .omega/hooks.json are ignored until fixed";
    return {
      ...base,
      status: "fail",
      measured: `invalid (${validated.errors.length} error${validated.errors.length === 1 ? "" : "s"}): ${shown} — ${effect} · supported events: ${LIFECYCLE_HOOK_EVENTS.join(", ")}`
    };
  }
  const count = validated.totalHooks;
  return {
    ...base,
    status: "ok",
    measured: `${count} hook ${count === 1 ? "entry" : "entries"} configured and valid · supported events: ${LIFECYCLE_HOOK_EVENTS.join(", ")}`
  };
}

/**
 * Inspect `.omega/skillpacks/installations.json` when present in a project: verify installed skill packs manifest.
 */
export function checkProjectSkillPacks(file: DoctorJsonFile): DoctorCheckResult | undefined {
  if (!file.exists) {
    return undefined;
  }
  const base = {
    id: DOCTOR_SKILL_PACKS_ID,
    group: "project" as const,
    label: "installed skills",
    expected: "valid JSON manifest at .omega/skillpacks/installations.json"
  };
  if (file.parseError !== undefined || file.parsed === undefined) {
    return {
      ...base,
      status: "fail",
      measured: `unreadable: ${(file.parseError ?? "not a JSON object").slice(0, 80)} — installed skill packs cannot load`
    };
  }
  const installations = Array.isArray(file.parsed["installations"])
    ? (file.parsed["installations"] as unknown[]).length
    : Array.isArray(file.parsed["packs"])
      ? (file.parsed["packs"] as unknown[]).length
      : Object.keys(file.parsed).length;
  return {
    ...base,
    status: "ok",
    measured: `${installations} skill ${installations === 1 ? "pack" : "packs"} registered`
  };
}

const CONFIG_STRING_KEYS = new Set([
  "backend", "model", "defaultModel", "theme", "skin", "spinner", "effort", "mode",
  "permissionMode", "permissionProfile", "approvalMode", "agentId", "projectId"
]);
const CONFIG_BOOLEAN_KEYS = new Set([
  "plain", "learning", "preactionDeny", "statusline", "verbose", "vim", "autoCompact", "fullscreen"
]);
const CONFIG_NUMBER_KEYS = new Set([
  "maxRetries", "tokenBudget", "costBudgetUsd", "maxTurns", "contextWindow"
]);
const CONFIG_OBJECT_KEYS = new Set([
  "chat", "setup", "terminalPreferences", "browser", "gateway", "trajectdb", "verify", "livingMemory", "memory"
]);

/** Validate known user/project config keys for wrong JSON value types (e.g. number for string, string for array). */
export function findChatConfigSchemaIssues(parsed: Record<string, unknown>, prefix = ""): readonly string[] {
  const issues: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (value === undefined) continue;
    const field = prefix ? `${prefix}.${key}` : key;
    if (key === "mcpServers") {
      if (!Array.isArray(value)) {
        issues.push(`${field} (expected array)`);
      }
      continue;
    }
    if (CONFIG_STRING_KEYS.has(key)) {
      if (typeof value !== "string") {
        issues.push(`${field} (expected string)`);
      }
      continue;
    }
    if (CONFIG_BOOLEAN_KEYS.has(key)) {
      if (typeof value !== "boolean") {
        issues.push(`${field} (expected boolean)`);
      }
      continue;
    }
    if (CONFIG_NUMBER_KEYS.has(key)) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push(`${field} (expected number)`);
      }
      continue;
    }
    if (CONFIG_OBJECT_KEYS.has(key)) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        issues.push(`${field} (expected object)`);
      } else if ((key === "chat" && prefix === "") || key === "gateway") {
        issues.push(...findChatConfigSchemaIssues(value as Record<string, unknown>, field));
      }
    }
  }
  return issues;
}

// ── browser tools readiness; last in the file so the line numbers the docs cite above stay put ─────

/** The Playwright version the browser tools are built against (packages/browser-tools-provider). */
export const BROWSER_PLAYWRIGHT_VERSION = "1.65.1";

/** The command that installs the Chromium build the bundled Playwright launches, for any install channel. */
export const BROWSER_INSTALL_COMMAND = `npx -y playwright@${BROWSER_PLAYWRIGHT_VERSION} install chromium`;

/** What the browser tools found (browserToolsReadiness in packages/browser-tools-provider), injected so the check stays pure. */
export interface DoctorBrowserProbe {
  /** The version of the `playwright` package the browser tools load, or undefined when they cannot load it. */
  readonly playwrightVersion?: string;
  /** The Chromium executable that Playwright launches, when one exists on disk. */
  readonly chromiumExecutable?: string;
  /** A supported system Chrome/Chromium/Edge, when one exists. */
  readonly systemBrowser?: string;
}

// Browser tools are optional, so a machine without them is not a warning (the doctor's footer and exit stay as
// they were); the row states readiness and, when not ready, the step that makes it ready.
export function checkBrowser(probe: DoctorBrowserProbe | undefined): DoctorCheckResult {
  const base = {
    id: "browser",
    group: "core" as const,
    label: "browser tools",
    expected: `optional: the playwright package and its Chromium (${BROWSER_INSTALL_COMMAND}), or a system Chrome/Chromium/Edge`
  };
  if (probe === undefined) return { ...base, status: "ok", measured: "not checked" };
  const executable = probe.chromiumExecutable ?? probe.systemBrowser;
  if (probe.playwrightVersion === undefined) {
    return {
      ...base,
      status: "ok",
      measured: `not ready: the browser tools cannot load the playwright package. Reinstall the CLI with its optional dependencies (npm i -g @future-agi/omega) or run npm i -g playwright@${BROWSER_PLAYWRIGHT_VERSION}, then ${BROWSER_INSTALL_COMMAND}`
    };
  }
  if (executable === undefined) {
    return {
      ...base,
      status: "ok",
      measured: `not ready: playwright ${probe.playwrightVersion} has no Chromium and there is no system Chrome/Chromium/Edge. Run ${BROWSER_INSTALL_COMMAND}`
    };
  }
  return { ...base, status: "ok", measured: `ready: playwright ${probe.playwrightVersion} · ${executable}` };
}
