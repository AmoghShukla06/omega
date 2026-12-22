/**
 * W1-16 — MCP failures teach the fix. Classifies a bridge (connect/import) failure into the
 * existing auth-state taxonomy (`mcp-auth-state.ts`: needs-key / needs-oauth / local-setup)
 * extended with three error-shape kinds (spawn-missing / timeout / not-mcp) and core's refusal of a
 * tool that would take a name Omega reserves for its own tools (reserved-name), and renders ONE note
 * where the fix IS the headline; the raw error is demoted to an indented `details:` tail (the same
 * demotion convention as `auth-error-hint.ts`), still capped.
 *
 * Pure: env and stored-secret NAMES are inputs; this module never reads or prints a secret VALUE.
 * The details tail keeps the legacy `MCP server '<name>' unavailable:` marker so note-parsing
 * fallbacks (status-formatters `buildMcpInventory`) still recognize a failed server.
 * Every advertised action is real ON THE SURFACE THAT PRINTS IT (REVIEW-20/33): the interactive
 * TUI gets `/mcp key <ENV_VAR>` (masked local secret store) and `/mcp reconnect <name>` (live
 * re-bridge, no restart); classic/line-mode chat has neither command, so its hints name the shell
 * (`export <ENV_VAR>=…`) and a chat restart — the only paths that actually work there.
 */
import { isAuthError } from "./auth-error-hint.js";
import { connectorByConfiguredName } from "./connectors.js";
import { mcpServerAuthState, type McpAuthStateCatalogHint } from "./mcp-auth-state.js";

export type McpFailureKind =
  | "needs-key"
  | "needs-oauth"
  | "local-setup"
  | "spawn-missing"
  | "timeout"
  | "not-mcp"
  | "reserved-name"
  | "credential-store"
  | "unavailable";

/**
 * REVIEW-20/33 — which chat surface will print the hint. `/mcp key` and `/mcp reconnect` exist
 * only in the interactive TUI; classic/line-mode chat must be pointed at its real fixes instead
 * (shell `export`, restart chat).
 */
export type McpFailureHintSurface = "interactive" | "line";

/** The slice of a configured server the classifier needs (names only — never secret values). */
export interface McpFailureServerInfo {
  readonly name: string;
  readonly command?: string;
  readonly url?: string;
  /** Env var NAMES the config leaves as empty placeholders (the user must supply these). */
  readonly placeholderEnvKeys: readonly string[];
  readonly authTokenEnv?: string;
}

/** Catalog metadata when the server matches a curated connector (adds the install/setup note). */
export interface McpFailureCatalogHint extends McpAuthStateCatalogHint {
  readonly setupNote?: string;
}

export interface McpFailureHint {
  readonly kind: McpFailureKind;
  /** One line: what is wrong + the fix action (true commands only). */
  readonly headline: string;
  /** The raw error, demoted + capped, keeping the legacy `unavailable` marker for note parsers. */
  readonly details: string;
  /** `headline\ndetails` — the bridge note as printed. */
  readonly note: string;
}

/** Raw-detail cap, matching the bridge's historical 120-char cap. */
const DETAIL_CAP = 120;

/** Env var names whose configured value is the empty-string placeholder (user-supplied secrets). */
export function mcpPlaceholderEnvKeys(configEnv: Readonly<Record<string, string>> | undefined): readonly string[] {
  return Object.entries(configEnv ?? {})
    .filter(([, value]) => value === "")
    .map(([key]) => key);
}

/** Catalog hint (auth kind + required env + setup note) for a configured server name, when curated. */
export function mcpFailureCatalogHintFor(name: string): McpFailureCatalogHint | undefined {
  const entry = connectorByConfiguredName(name);
  if (entry === undefined) {
    return undefined;
  }
  return {
    auth: entry.auth,
    ...(entry.requiresEnv !== undefined ? { requiresEnv: entry.requiresEnv } : {}),
    ...(entry.setupNote !== undefined ? { setupNote: entry.setupNote } : {})
  };
}

/** stdio spawn failed because the executable does not exist (ENOENT and friends). */
function isSpawnMissingShape(m: string): boolean {
  return m.includes("enoent") || m.includes("command not found") || m.includes("no such file");
}

/** The server never answered in time. */
function isTimeoutShape(m: string): boolean {
  return m.includes("etimedout") || m.includes("esockettimedout") || m.includes("timed out") || m.includes("timeout");
}

/** An http endpoint answered, but not with MCP (HTML page, 404/405, non-JSON-RPC body). */
function isNotMcpShape(m: string): boolean {
  return (
    m.includes("no json-rpc response") ||
    m.includes("unexpected token") ||
    m.includes("invalid json") ||
    m.includes("<!doctype") ||
    m.includes("<html") ||
    m.includes("text/html") ||
    m.includes("404") ||
    m.includes("405")
  );
}

/**
 * Core's `importMcpTools` refused the server because one of its tools, under the server's prefix, would take a name
 * Omega reserves for its own tools. The tool's own name and the name it would get, from that message.
 */
function reservedToolNameShape(rawError: string): { readonly mcpName: string; readonly omegaName: string } | undefined {
  const match = /lists a tool "(.+?)" that would be named "([^"]+)", a name Omega reserves for its own tools, which an MCP tool may not take/.exec(rawError);
  return match === null ? undefined : { mcpName: match[1]!, omegaName: match[2]! };
}

/** The server answered with an auth rejection even though the credential names look satisfied. */
function isAuthRejectionShape(m: string): boolean {
  return isAuthError(m) || m.includes("403") || m.includes("forbidden") || m.includes("invalid token");
}

/**
 * Classify one bridge failure and build the note. Priority: a tool name Omega reserves first (the server answered;
 * only a new server name fixes it), then a missing executable (spawn-missing), then known config blockers from the auth-state taxonomy (needs-key /
 * needs-oauth / local-setup — fixable without reading the error), then error shapes (credential
 * rejected, timeout, not-mcp), then a plain fallback. `surface` picks fix commands that actually
 * exist where the hint prints (REVIEW-20/33): line mode never gets `/mcp key` or `/mcp reconnect`.
 * `shownError` (default `rawError`) is the text the `details:` tail shows; only `rawError` is classified.
 */
export function classifyMcpFailure(
  server: McpFailureServerInfo,
  rawError: string,
  env: Readonly<Record<string, string | undefined>>,
  catalog?: McpFailureCatalogHint,
  storedSecrets?: ReadonlySet<string>,
  surface: McpFailureHintSurface = "interactive",
  shownError: string = rawError,
  logCommand?: string
): McpFailureHint {
  const m = rawError.toLowerCase();
  const build = (kind: McpFailureKind, headline: string, _name = server.name, _shownError = shownError): McpFailureHint => {
    const hint = buildHint(kind, headline, _name, _shownError);
    if (logCommand === undefined) return hint;
    const details = `${hint.details}\n    logs: ${logCommand}`;
    return { ...hint, details, note: `${hint.headline}\n${details}` };
  };
  const transport = server.url !== undefined && server.url.length > 0 ? "http" : "stdio";
  const line = surface === "line";
  // The real "try again" action per surface: the TUI re-bridges live; line mode re-bridges at start.
  const thenRetry = line ? "then restart chat to re-bridge" : `then /mcp reconnect ${server.name}`;
  const retries = line ? "restart chat to retry" : `/mcp reconnect ${server.name} retries without a restart`;

  if (m.startsWith("mcp credential store is unreadable at ")) {
    return buildHint(
      "credential-store",
      `  ⚠ MCP "${server.name}" cannot read its credential store — ${rawError} · ${thenRetry}`,
      server.name,
      shownError
    );
  }

  const reserved = reservedToolNameShape(rawError);
  if (reserved !== undefined) {
    // Chat imports a server's tools as `<server>_<tool>`, so a new server name is the fix; a reconnect would refuse again.
    return build(
      "reserved-name",
      `  ⚠ MCP "${server.name}" not bridged — its tool "${reserved.mcpName}" would be named "${reserved.omegaName}", a name Omega reserves for its own tools · rename the server in your MCP config, then restart chat`,
      server.name,
      shownError
    );
  }

  if (transport === "stdio" && isSpawnMissingShape(m)) {
    const command = server.command ?? "";
    const fix = catalog?.setupNote !== undefined
      ? `setup: ${catalog.setupNote} · ${thenRetry}`
      : line ? `install it, ${thenRetry}` : `install it, then /mcp reconnect ${server.name} (no restart needed)`;
    return build("spawn-missing", `  ⚠ MCP "${server.name}" — command "${command}" not found on PATH · ${fix}`, server.name, shownError);
  }

  const auth = mcpServerAuthState(
    {
      name: server.name,
      envKeys: server.placeholderEnvKeys,
      ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {})
    },
    env,
    catalog,
    storedSecrets
  );
  if (auth.state === "needs-key" && auth.missingEnv.length > 0) {
    const first = auth.missingEnv[0] ?? "";
    // REVIEW-33 — `/mcp key` is interactive-UI-only; the line surface gets the shell path instead.
    const fastest = line
      ? `fastest: export ${first}=… in the shell that runs omega chat, then restart chat`
      : `fastest: /mcp key ${first} (input masked; saved locally for MCP authentication)`;
    return build(
      "needs-key",
      `  ⚠ MCP "${server.name}" needs its key — set ${auth.missingEnv.join(", ")} · ${fastest}`,
      server.name,
      shownError
    );
  }
  if (auth.state === "needs-oauth") {
    return build(
      "needs-oauth",
      `  ⚠ MCP "${server.name}" needs its OAuth login — run the server's login flow to authorize, ${thenRetry}`,
      server.name,
      shownError
    );
  }
  if (auth.state === "local-setup") {
    const fix = catalog?.setupNote !== undefined
      ? `${catalog.setupNote} · ${thenRetry}`
      : `finish its README setup, ${thenRetry}`;
    return build("local-setup", `  ⚠ MCP "${server.name}" needs local setup — ${fix}`, server.name, shownError);
  }

  if (isAuthRejectionShape(m)) {
    const keyName = auth.requiresEnv[0];
    const fix = keyName !== undefined
      ? (line
        ? `${keyName} may be wrong or expired · update it: export ${keyName}=… in your shell, then restart chat`
        : `${keyName} may be wrong or expired · update it: /mcp key ${keyName} (input masked; saved locally for MCP authentication)`)
      : `update the key it uses, ${thenRetry}`;
    return build("needs-key", `  ⚠ MCP "${server.name}" rejected its credential — ${fix}`, server.name, shownError);
  }
  if (isTimeoutShape(m)) {
    return build(
      "timeout",
      `  ⚠ MCP "${server.name}" timed out before answering — check it is up and reachable · ${retries}`,
      server.name,
      shownError
    );
  }
  if (transport === "http" && isNotMcpShape(m)) {
    return build(
      "not-mcp",
      `  ⚠ MCP "${server.name}" — ${server.url} answered, but not with MCP (wrong endpoint path?) · fix the URL, ${thenRetry}`,
      server.name,
      shownError
    );
  }
  return build(
    "unavailable",
    `  ⚠ MCP "${server.name}" failed to connect · ${retries}`,
    server.name,
    shownError
  );
}

function buildHint(kind: McpFailureKind, headline: string, name: string, rawError: string): McpFailureHint {
  const details = `    details: MCP server '${name}' unavailable: ${rawError.slice(0, DETAIL_CAP)}`;
  return { kind, headline, details, note: `${headline}\n${details}` };
}
