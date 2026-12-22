import { resolveFutureAgiTracingConfig, type FutureAgiTracingConfig } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { privacyTranscriptStorageLine } from "./transcript-deletion-copy.js";
import {
  LOCAL_DIAGNOSTICS_RELATIVE_PATH,
  loadLocalDiagnostics,
  setLocalDiagnosticsConsent,
  summarizeDiagnostics,
  type LocalDiagnosticsSnapshot
} from "./local-diagnostics.js";
import { APPROVAL_RULES_STORE_RELATIVE_PATH } from "./approval-rules.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { resolveTelemetryConfig } from "../telemetry/index.js";
import { resolveSearchProvider } from "./web-search-providers.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import type { ConnectVendor } from "../connect/store.js";
import { parseWebFetchAllowedDomains } from "./web-fetch-egress-gate.js";
import { isLocalOnlyMode, LOCAL_ONLY_ENV } from "../local-only.js";
import { formatChatProcessingLocation, type ChatProcessingLocation } from "./processing-location.js";
import type { ChatOperatorState } from "./operator-state.js";
import { remoteAgentsBlockedBy } from "./remote-agent-files.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";

/**
 * W3-16 `/privacy` — states the local-first posture plainly and is the switch for the opt-in local
 * diagnostics ledger. One concern: render the truthful posture (what is stored, where, that nothing
 * leaves the machine) and toggle {@link setLocalDiagnosticsConsent}. All logic is pure formatting over
 * a {@link LocalDiagnosticsSnapshot}; the store lives in `local-diagnostics.ts`.
 *
 * The copy speaks mechanisms and only claims what actually executes: local-only mode disables
 * telemetry, analytics, crash upload, background checks, trace export and remote tools; the diagnostics
 * ledger is OFF until the operator opts in, and its entries are redacted + HMAC-chained on the operator's
 * own disk. `/feedback export` (feedback-surface)
 * bundles a redacted, inspectable pack. The automatic network checks that DO run (the launch update check,
 * update/update-command.ts `maybeShowUpdateNotice`; the full-screen chat's model-list refresh,
 * connect/model-list-refresh.ts `refreshModelList`) are listed in {@link AUTOMATIC_NETWORK_CHECKS} with their
 * opt-outs, so the posture never implies "no network at all".
 */

/** Every automatic (not user-invoked) network request the local CLI makes, with its opt-out. */
const AUTOMATIC_NETWORK_CHECKS = [
  {
    what: "updateCheck",
    label: "Update check",
    when: "omega chat launch, at most once per 24h (detached; never blocks startup)",
    contacts: "a source checkout's own git remote (git fetch); for a Homebrew install the tap's formula on raw.githubusercontent.com, for an npm install registry.npmjs.org (a global npm install then updates itself with npm; OMEGA_NO_AUTO_UPDATE=1 stops that); or the release server you set (OMEGA_RELEASE_BASE_URL; none by default)",
    optOut: "OMEGA_NO_UPDATE_CHECK=1 or OMEGA_LOCAL_ONLY=1"
  },
  {
    what: "modelCatalogRefresh",
    label: "Model catalog",
    when: "full-screen chat launch, at most every 6 hours (~/.omega/model-list.json); /model refresh and omega models refresh on demand",
    contacts: "https://models.dev/api.json, and each connected provider's own model list (OpenAI, OpenRouter, Gemini, Anthropic with an API key, a local Ollama); a key goes only to its own provider",
    optOut: "OMEGA_OFFLINE=1, OMEGA_MODELS_DEV_REFRESH=0 or OMEGA_LOCAL_ONLY=1"
  },
  {
    what: "trajectDbAutodetect",
    label: "TrajectDB discovery",
    when: "omega chat launch, when no TrajectDB URL is configured (300 ms loopback health probe)",
    contacts: "http://127.0.0.1:8090/health",
    optOut: "OMEGA_TRAJECTDB_AUTODETECT=0, OMEGA_OFFLINE=1 or OMEGA_LOCAL_ONLY=1"
  }
] as const;

export interface PrivacyMcpServer {
  readonly name: string;
  readonly command?: string;
  readonly url?: string;
  readonly transport?: "stdio" | "http" | "sse" | "auto";
  readonly authTokenEnv?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
  readonly trusted?: boolean;
}

export interface PrivacySlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  /** The live session state; absent only for the standalone posture renderer. */
  readonly state?: ChatOperatorState;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  /** Live session route, so `/privacy` follows a `/model` switch instead of launch-time state. */
  readonly getActiveRoute?: () => { readonly backend: string; readonly provider: string };
  /** Live configured MCP inventory; disabled entries are omitted from the egress inventory. */
  readonly getMcpServers?: () => readonly PrivacyMcpServer[];
  /** The remote agents of the user's own config (workspace-subagents.ts). */
  readonly getRemoteAgents?: () => readonly ChatSubAgentDescriptor[];
  /** Hosts contacted by web_fetch in this session, when the session has recorded any. */
  readonly getEgressHosts?: () => readonly string[];
  /** The configured TrajectDB URL, if present in chat config (env still wins at render time). */
  readonly trajectDbUrl?: string;
  /** Current route location, resolved without a network call or credential read. */
  readonly getProcessingLocation?: () => ChatProcessingLocation | undefined;
}

export function createPrivacySlashCommand<Ctx>(input: PrivacySlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/privacy",
    summary: "privacy posture — local-only mode (OMEGA_LOCAL_ONLY=1), session PII masking (/privacy mask on|off), diagnostics",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      writeOut(input.io, runPrivacyCommand(input, line));
    }
  };
}

/** Route the line to a posture render or a session-local toggle. Pure apart from the explicit toggles. */
export function runPrivacyCommand(input: PrivacySlashCommandInput, line: string): string {
  const env = input.env ?? process.env;
  const args = parseArgs(input, line);
  if (args.sub === "mask" && (args.value === "on" || args.value === "off")) {
    const enabled = args.value === "on";
    if (input.state !== undefined) input.state.piiMasking = enabled;
    const snapshot = loadLocalDiagnostics(input.workspaceRoot, env);
    return args.json
      ? renderJson(input, snapshot, { maskToggled: input.state?.piiMasking === true })
      : renderMaskChange(input.state?.piiMasking === true);
  }
  if (args.sub === "diagnostics" && (args.value === "on" || args.value === "off")) {
    const snapshot = setLocalDiagnosticsConsent({
      workspaceRoot: input.workspaceRoot,
      enabled: args.value === "on",
      ...(input.now !== undefined ? { now: input.now } : {}),
      env
    });
    return args.json ? renderJson(input, snapshot, { toggled: args.value }) : renderConsentChange(snapshot, args.value);
  }
  const snapshot = loadLocalDiagnostics(input.workspaceRoot, env);
  return args.json ? renderJson(input, snapshot) : renderPosture(input, snapshot);
}

/**
 * TRACE-FI: with `FI_API_KEY` and `FI_SECRET_KEY` set, every run's trace goes to Future AGI
 * (`@omega/core` `futureagi-tracing.ts`). That is network egress the operator configured, and the
 * posture says so rather than claiming everything stays local.
 */
function futureAgiTracing(input: PrivacySlashCommandInput): FutureAgiTracingConfig | undefined {
  return resolveFutureAgiTracingConfig(input.env ?? process.env);
}

interface ParsedPrivacyArgs {
  readonly sub?: string;
  readonly value?: string;
  readonly json: boolean;
}

function parseArgs(input: PrivacySlashCommandInput, line: string): ParsedPrivacyArgs {
  const token = slashToken(line);
  const rest = token.length > 0 ? line.trim().slice(token.length).trim() : "";
  const parts = rest.length > 0 ? rest.split(/\s+/) : [];
  const json = input.json || parts.includes("--json");
  const positional = parts.filter((part) => part !== "--json").map((part) => part.toLowerCase());
  return { json, ...(positional[0] !== undefined ? { sub: positional[0] } : {}), ...(positional[1] !== undefined ? { value: positional[1] } : {}) };
}

function renderMaskChange(enabled: boolean): string {
  return enabled
    ? "\n  PII prompt masking: ON — email, phone and card matches are masked before model/tool processing.\n    Session-local only; turn it off with /privacy mask off.\n"
    : "\n  PII prompt masking: OFF — prompts and tool I/O are sent unchanged.\n    Turn it on for this session with /privacy mask on.\n";
}

function renderConsentChange(snapshot: LocalDiagnosticsSnapshot, value: "on" | "off"): string {
  if (value === "on") {
    return (
      `\n  Local diagnostics: ON — crash + slow-turn samples will be recorded to your own machine only.\n` +
      `    ledger: ${LOCAL_DIAGNOSTICS_RELATIVE_PATH}  (redacted at the source, HMAC-chained, never uploaded)\n` +
      `    ${snapshot.entries.length} entr${snapshot.entries.length === 1 ? "y" : "ies"} so far · /feedback export to bundle a redacted pack · /privacy diagnostics off to stop.\n`
    );
  }
  return (
    `\n  Local diagnostics: OFF — no new samples will be recorded.\n` +
    `    ${snapshot.entries.length} existing entr${snapshot.entries.length === 1 ? "y is" : "ies are"} kept on disk (${LOCAL_DIAGNOSTICS_RELATIVE_PATH}); nothing was uploaded.\n`
  );
}

interface PrivacyDestination {
  readonly kind: "model" | "mcp" | "web_search" | "web_fetch" | "trajectdb" | "remote_agent";
  readonly name: string;
  readonly contacts: string;
  readonly sends: string;
  readonly credentials?: readonly string[];
  readonly off: string;
  readonly approval?: string;
  /** The switch that stops this destination in this session; set for a remote agent only. */
  readonly blockedBy?: string;
}

const SEARCH_ENDPOINT_HOSTS: Readonly<Record<string, string>> = {
  parallel: "api.parallel.ai",
  brave: "api.search.brave.com",
  firecrawl: "api.firecrawl.dev",
  exa: "api.exa.ai",
  you: "api.you.com",
  google: "www.googleapis.com",
  tavily: "api.tavily.com",
  perplexity: "api.perplexity.ai",
  serper: "google.serper.dev",
  serpapi: "serpapi.com",
  duckduckgo: "api.duckduckgo.com"
};

function hostFromUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  try {
    return new URL(raw.trim()).host;
  } catch {
    return undefined;
  }
}

function modelDestination(input: PrivacySlashCommandInput): PrivacyDestination {
  const env = input.env ?? process.env;
  const route = input.getActiveRoute?.();
  const backend = (route?.provider ?? route?.backend ?? "configured provider").trim().toLowerCase();
  const explicitBaseUrl = backend === "anthropic"
    ? env.ANTHROPIC_BASE_URL
    : backend === "openai" || backend === "openai-chatgpt"
      ? env.OPENAI_BASE_URL ?? env.OMEGA_MODEL_BASE_URL
      : env.OMEGA_MODEL_BASE_URL;
  const profile = Object.hasOwn(VENDOR_PROFILES, backend) ? VENDOR_PROFILES[backend as ConnectVendor] : undefined;
  const configuredHost = hostFromUrl(explicitBaseUrl)
    ?? hostFromUrl(backend === "gateway" ? env.OMEGA_GATEWAY_URL : undefined)
    ?? hostFromUrl(profile?.baseUrl)
    ?? (backend === "anthropic" ? "api.anthropic.com"
      : backend === "openai-chatgpt" ? "api.openai.com"
        : backend === "openai" ? (env.OPENAI_API_KEY?.trim() ? "api.openai.com" : "chatgpt.com")
          : backend === "vertex" ? "aiplatform.googleapis.com"
            : backend === "gateway" ? "configured gateway endpoint" : "configured provider endpoint");
  return {
    kind: "model",
    name: backend,
    contacts: configuredHost,
    sends: "prompt text, conversation history, tool definitions, tool results, and the configured provider credential",
    credentials: [profile?.apiKeyEnv ?? "configured provider credential"],
    off: "switch to the local echo route with `/model echo` (or configure a different provider)"
  };
}

function searchDestination(input: PrivacySlashCommandInput): PrivacyDestination {
  const env = input.env ?? process.env;
  const resolved = resolveSearchProvider({ env });
  const host = resolved.providerId === "searxng"
    ? hostFromUrl(env.SEARXNG_URL) ?? "configured SearXNG endpoint"
    : SEARCH_ENDPOINT_HOSTS[resolved.providerId] ?? "configured web search endpoint";
  return {
    kind: "web_search",
    name: resolved.providerId,
    contacts: host,
    sends: "the search query and requested result count",
    off: "deny `web_search` in tool permissions; choose a provider with `OMEGA_SEARCH_PROVIDER`"
  };
}

function mcpDestinations(input: PrivacySlashCommandInput): readonly PrivacyDestination[] {
  const servers = input.getMcpServers?.() ?? [];
  return servers
    .filter((server) => server.enabled !== false && typeof server.url === "string" && server.url.trim().length > 0)
    .map((server) => ({
      kind: "mcp" as const,
      name: server.name,
      contacts: hostFromUrl(server.url) ?? "unparseable configured MCP endpoint",
      sends: "tool arguments and returned tool data; configured authentication is sent to this server",
      ...(server.authTokenEnv !== undefined || Object.keys(server.headers ?? {}).length > 0
        ? { credentials: [
            ...(server.authTokenEnv !== undefined ? [server.authTokenEnv] : []),
            ...Object.keys(server.headers ?? {}).map((name) => `header:${name}`)
          ] }
        : {}),
      off: `run \`omega mcp disable ${server.name}\` (or remove this server)`,
      approval: server.trusted === true ? "trusted MCP tools may run without an approval prompt" : "MCP tools remain gated by the active approval rules"
    }));
}

function remoteAgentDestinations(input: PrivacySlashCommandInput): readonly PrivacyDestination[] {
  const blockedBy = remoteAgentsBlockedBy(input.env ?? process.env);
  return (input.getRemoteAgents?.() ?? []).flatMap((agent) => agent.remoteA2a === undefined ? [] : [{
    kind: "remote_agent" as const,
    name: agent.name,
    contacts: hostFromUrl(agent.remoteA2a.endpointUrl ?? agent.remoteA2a.agentCardUrl) ?? "unparseable remote agent URL",
    sends: "the task you give this agent; not the conversation or your files",
    ...(agent.remoteA2a.auth !== undefined ? { credentials: [agent.remoteA2a.auth.bearerTokenEnv] } : {}),
    off: `remove ${agent.path ?? "its file"}, or set ${LOCAL_ONLY_ENV}=1 or OMEGA_OFFLINE=1`,
    approval: "a task you send with /delegate or /background goes without a prompt; a lane the model starts follows the active approval rules",
    ...(blockedBy !== undefined ? { blockedBy } : {})
  }]);
}

function webFetchDestination(input: PrivacySlashCommandInput): PrivacyDestination {
  const env = input.env ?? process.env;
  const hosts = [...new Set((input.getEgressHosts?.() ?? []).map((host) => host.trim()).filter((host) => host.length > 0))];
  const allowlist = parseWebFetchAllowedDomains(env);
  return {
    kind: "web_fetch",
    name: "web_fetch",
    contacts: hosts.length > 0 ? hosts.join(", ") : "any HTTPS host supplied to web_fetch (no host contacted yet)",
    sends: "the requested URL, query parameters, and the fetched page returned to the model",
    off: "deny `web_fetch` in tool permissions; allowlisted domains: " + (allowlist.length > 0 ? allowlist.join(", ") : "none"),
    approval: "unallowlisted hosts and sensitive/high-entropy URL payloads require operator approval"
  };
}

function trajectDbDestination(input: PrivacySlashCommandInput): PrivacyDestination {
  const env = input.env ?? process.env;
  const configuredUrl = env.OMEGA_TRAJECTDB_URL ?? env.TRAJECTDB_URL ?? input.trajectDbUrl;
  const contacts = hostFromUrl(configuredUrl) ?? "127.0.0.1:8090 (auto-detect; local JSONL fallback otherwise)";
  return {
    kind: "trajectdb",
    name: "TrajectDB",
    contacts,
    sends: "redacted trajectory records and bounded recall queries when TrajectDB is configured or detected",
    ...(configuredUrl !== undefined ? { credentials: ["OMEGA_TRAJECTDB_API_KEY or TRAJECTDB_API_KEY (when configured)"] } : {}),
    off: "set `OMEGA_TRAJECTDB_AUTODETECT=0` and omit `OMEGA_TRAJECTDB_URL` / `TRAJECTDB_URL`; local JSONL remains on disk"
  };
}

function privacyDestinations(input: PrivacySlashCommandInput): readonly PrivacyDestination[] {
  return [modelDestination(input), ...mcpDestinations(input), ...remoteAgentDestinations(input), searchDestination(input), webFetchDestination(input), trajectDbDestination(input)];
}

function renderDestinationLines(destinations: readonly PrivacyDestination[]): readonly string[] {
  return destinations.flatMap((destination) => [
    `    · ${destination.name} [${destination.kind}]  contacts: ${destination.contacts}`,
    ...(destination.blockedBy !== undefined ? [`      blocked: ${destination.blockedBy} is set, so nothing is sent`] : []),
    `      sends: ${destination.sends}`,
    ...(destination.credentials !== undefined ? [`      credential names: ${destination.credentials.join(", ")} (values are never shown)`] : []),
    ...(destination.approval !== undefined ? [`      approval: ${destination.approval}`] : []),
    `      off: ${destination.off}`
  ]);
}

function renderPosture(input: PrivacySlashCommandInput, snapshot: LocalDiagnosticsSnapshot): string {
  const env = input.env ?? process.env;
  const localOnly = isLocalOnlyMode(env);
  const tracing = futureAgiTracing(input);
  const telemetry = resolveTelemetryConfig(env, { workspaceRoot: input.workspaceRoot });
  const destinations = privacyDestinations(input);
  const processingLocation = input.getProcessingLocation?.();
  const lines: string[] = [
    "",
    localOnly
      ? `  Privacy posture — local-only: ON (set ${LOCAL_ONLY_ENV}=0 to turn it off).`
      : tracing === undefined
        ? "  Privacy posture — local data stays on this machine; session egress is listed below; anonymous analytics may be on."
        : "  Privacy posture — run traces go to Future AGI (FI_API_KEY and FI_SECRET_KEY are set); local data stays on this machine unless listed below.",
    ...(processingLocation === undefined
      ? [""]
      : [`  Current model processing location: ${formatChatProcessingLocation(processingLocation)}`, ""]),
    ...(localOnly
      ? [
          "  Local-only mode disables anonymous analytics, scrubbed crash reporting, update checks,",
          "  model catalog refresh, Future AGI trace export and remote tools in this process.",
          "  Local model calls and machine-local files remain available."
        ]
      : telemetry.enabled
        ? [
            "  Anonymous CLI/TUI product analytics and scrubbed crash reporting are ON by default (never",
            "  prompts, paths, arguments, or keys). Turn off any time: `omega telemetry off`, `OMEGA_TELEMETRY=0`, or `DO_NOT_TRACK=1`.",
            "  Model calls go to the configured provider listed below; tools may contact their own destinations."
          ]
        : [
            "  Product telemetry is OFF. Model calls go to the configured provider listed below; tools may contact their own destinations.",
            "  Check with `omega telemetry status`; `omega telemetry on` turns it back on unless another off control applies."
          ]),
    "",
    ...(tracing === undefined
      ? []
      : [
          "  Trace export you configured:",
          `    · Future AGI tracing every run's trace${tracing.captureContent ? ", with prompts, answers and tool input/output (redacted)" : " (no prompt or tool content)"}`,
          `                       contacts: ${tracing.url}`,
          tracing.captureContent
            ? "                       off: OMEGA_FI_TRACING=off · content off: OMEGA_FI_CAPTURE_CONTENT=false"
            : "                       off: OMEGA_FI_TRACING=off · content opt-in: OMEGA_FI_CAPTURE_CONTENT=true",
          ""
        ]),
    "  Session egress destinations (what can receive this session's data):",
    ...renderDestinationLines(destinations),
    "",
    `  Automatic network checks${localOnly ? " (disabled by local-only mode)" : " (they send none of your sessions, files or prompts)"}:`,
    ...AUTOMATIC_NETWORK_CHECKS.flatMap((check) => [
      `    · ${check.label.padEnd(15)} ${check.when}`,
      `      ${"".padEnd(15)} contacts: ${check.contacts}`,
      `      ${"".padEnd(15)} off: ${check.optOut}`
    ]),
    `  Remote tools: ${localOnly ? "OFF (disabled by local-only mode)" : "available when configured"}`,
    "",
    `  PII prompt masking: ${input.state?.piiMasking === true ? "ON" : "OFF"} (session-local; /privacy mask on|off)`,
    "    Masks email, phone and card matches in prompts, tool arguments, tool results and replies.",
    "",
    "  Stored on your disk only (never uploaded):",
    `    · ${privacyTranscriptStorageLine()}`,
    `    · Approval rules           ${APPROVAL_RULES_STORE_RELATIVE_PATH}  — HMAC-chained, machine-local key`,
    `    · Diagnostics ledger       ${LOCAL_DIAGNOSTICS_RELATIVE_PATH}  — ${diagnosticsStateLabel(snapshot)}`,
    "",
    `  Local diagnostics: ${snapshot.enabled ? "ON" : "OFF"}${diagnosticsDetail(snapshot)}`,
    "    Opt-in ledger for crash + slow-turn samples, redacted at the source and HMAC-chained on your disk.",
    "    /privacy diagnostics on     start recording locally",
    "    /privacy diagnostics off    stop",
    `    ${LOCAL_ONLY_ENV}=1             disable telemetry, background network checks, trace export and remote tools`,
    "    /feedback export            bundle a redacted, inspectable pack you choose to share by hand"
  ];
  const quarantineLine = quarantineWarning(snapshot);
  if (quarantineLine !== undefined) {
    lines.push("", quarantineLine);
  }
  return `${lines.join("\n")}\n`;
}

function diagnosticsStateLabel(snapshot: LocalDiagnosticsSnapshot): string {
  if (!snapshot.enabled) {
    return "OFF (opt in with /privacy diagnostics on)";
  }
  return `ON · ${snapshot.entries.length} entr${snapshot.entries.length === 1 ? "y" : "ies"}`;
}

function diagnosticsDetail(snapshot: LocalDiagnosticsSnapshot): string {
  if (!snapshot.enabled && snapshot.entries.length === 0) {
    return "";
  }
  const counts = summarizeDiagnostics(snapshot.entries);
  const parts = [`${snapshot.entries.length} entr${snapshot.entries.length === 1 ? "y" : "ies"}`];
  if (counts.crash > 0) parts.push(`${counts.crash} crash`);
  if (counts.error > 0) parts.push(`${counts.error} error`);
  if (counts.latency > 0) parts.push(`${counts.latency} latency`);
  if (!snapshot.chainOk) parts.push("chain UNVERIFIED");
  return ` — ${parts.join(", ")}`;
}

function quarantineWarning(snapshot: LocalDiagnosticsSnapshot): string | undefined {
  if (snapshot.chainOk && (snapshot.quarantined === undefined || snapshot.quarantined.length === 0)) {
    return undefined;
  }
  if (!snapshot.chainOk) {
    return "  ⚠ diagnostics ledger failed integrity check — its history is untrusted (next record starts a clean chain).";
  }
  return `  ⚠ a prior diagnostics ledger was quarantined: ${(snapshot.quarantined ?? []).map((q) => q.file).join(", ")}`;
}

function renderJson(
  input: PrivacySlashCommandInput,
  snapshot: LocalDiagnosticsSnapshot,
  extra?: { readonly toggled?: "on" | "off"; readonly maskToggled?: boolean }
): string {
  const destinations = privacyDestinations(input);
  const env = input.env ?? process.env;
  const localOnly = isLocalOnlyMode(env);
  const telemetry = resolveTelemetryConfig(env, { workspaceRoot: input.workspaceRoot });
  const processingLocation = input.getProcessingLocation?.();
  return `${JSON.stringify({
    privacy: {
      protocol: "omega-chat-privacy/v0",
      phoneHome: (telemetry.enabled && telemetry.apiKey.length > 0) || futureAgiTracing(input) !== undefined,
      telemetry: telemetry.enabled,
      localOnly,
      remoteTools: !localOnly,
      uploaded: false,
      destinations: destinations.map((destination) => ({
        kind: destination.kind,
        name: destination.name,
        contacts: destination.contacts,
        sends: destination.sends,
        ...(destination.credentials !== undefined ? { credentials: destination.credentials } : {}),
        ...(destination.approval !== undefined ? { approval: destination.approval } : {}),
        off: destination.off,
        ...(destination.kind === "remote_agent" ? { blocked: destination.blockedBy !== undefined } : {})
      })),
      networkChecks: AUTOMATIC_NETWORK_CHECKS.map((check) => ({
        what: check.what,
        when: check.when,
        contacts: check.contacts,
        sendsUserData: false,
        disabled: localOnly,
        optOut: check.optOut
      })),
      ...(extra?.toggled !== undefined ? { toggled: extra.toggled } : {}),
      ...(extra?.maskToggled !== undefined ? { maskToggled: extra.maskToggled } : {}),
      ...(processingLocation !== undefined ? { processingLocation } : {}),
      piiMasking: {
        enabled: input.state?.piiMasking === true,
        strategy: "mask",
        boundaries: ["input", "toolArguments", "toolResult", "output"]
      },
      ...traceExportJson(futureAgiTracing(input)),
      stored: [
        { what: "sessions", path: ".omega/", uploaded: false },
        { what: "approvalRules", path: APPROVAL_RULES_STORE_RELATIVE_PATH, uploaded: false, hmacChained: true },
        { what: "diagnosticsLedger", path: LOCAL_DIAGNOSTICS_RELATIVE_PATH, uploaded: false, hmacChained: true }
      ],
      diagnostics: {
        enabled: snapshot.enabled,
        chainOk: snapshot.chainOk,
        count: snapshot.entries.length,
        byKind: summarizeDiagnostics(snapshot.entries),
        ...(snapshot.quarantined !== undefined && snapshot.quarantined.length > 0 ? { quarantined: snapshot.quarantined } : {})
      },
      controls: {
        toggleOn: "/privacy diagnostics on",
        toggleOff: "/privacy diagnostics off",
        localOnly: `${LOCAL_ONLY_ENV}=1`,
        maskOn: "/privacy mask on",
        maskOff: "/privacy mask off",
        export: "/feedback export"
      }
    }
  })}\n`;
}

function traceExportJson(tracing: FutureAgiTracingConfig | undefined): { readonly traceExport?: readonly object[] } {
  if (tracing === undefined) return {};
  return {
    traceExport: [
      {
        what: "futureAgiTracing",
        when: "every run, while FI_API_KEY and FI_SECRET_KEY are set",
        contacts: tracing.url,
        sendsUserData: tracing.captureContent,
        optOut: tracing.captureContent
          ? `OMEGA_FI_TRACING=off (content only: OMEGA_FI_CAPTURE_CONTENT=false); ${LOCAL_ONLY_ENV}=1`
          : `OMEGA_FI_TRACING=off (content opt-in: OMEGA_FI_CAPTURE_CONTENT=true); ${LOCAL_ONLY_ENV}=1`
      }
    ]
  };
}
