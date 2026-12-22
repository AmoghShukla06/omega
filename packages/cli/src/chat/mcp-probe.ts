/**
 * W2-06 — probe-first MCP connect. One concern: connect to ONE configured (or about-to-be-added)
 * MCP server, list its real tools, and measure latency — BEFORE any config write or live bridge —
 * plus the pure copy around that probe (the `/mcp add` "bridge now? [Y/n/select]" offer, the
 * saved-disabled failure receipt, and the `omega mcp test <name>` transport/auth/latency/tool-count
 * report). Reuses the shipped seams end to end: the client comes from the same
 * `mcpClientFactory ?? createChatMcpClient` pair the startup bridge uses, and failures classify
 * through the SAME `classifyMcpFailure` taxonomy (needs-key / needs-oauth / local-setup /
 * spawn-missing / timeout / not-mcp) so the note IS the fix. Pure logic + injectable io (client
 * factory, env, clock, timeout) — no test ever spawns a process or touches the network. Secret
 * VALUES are never read into copy: auth lines carry env-var NAMES + a set/missing verdict only.
 */
import { isMcpCredentialAdmissionError, type McpClient } from "@omega/core";
import { createChatMcpClient, latchMcpCredentialAdmissionRefusal } from "./mcp-bridge.js";
import {
  classifyMcpFailure,
  mcpFailureCatalogHintFor,
  mcpPlaceholderEnvKeys,
  type McpFailureHintSurface,
  type McpFailureKind
} from "./mcp-failure-hints.js";
import { getMcpSecret, mcpSecretNames } from "./mcp-secrets.js";
import { recordMcpServerFailure } from "./mcp-log-store.js";
import { isOmegaOffline } from "./offline-network-tools.js";

/** The slice of a configured server the probe needs — structurally `McpServerEntry`/`ChatMcpServerConfig`. */
export interface McpProbeTarget {
  readonly name: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly url?: string;
  /** How to reach `url`: Streamable HTTP unless `"sse"` or `"auto"`; a command server ignores it (`"stdio"`). */
  readonly transport?: "stdio" | "http" | "sse" | "auto";
  readonly authTokenEnv?: string;
  readonly headers?: Record<string, string>;
  readonly trusted?: boolean;
  readonly enabled?: boolean;
}

/** Injectable io: everything with a side effect or a clock comes in from the caller. */
export interface McpProbeIo {
  readonly env?: NodeJS.ProcessEnv;
  /** Test/session seam — the SAME factory shape `loadChatMcpTools` consumes. */
  readonly mcpClientFactory?: (server: McpProbeTarget) => McpClient;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Which surface will print a failure hint (REVIEW-20/33: line mode never gets `/mcp key`). */
  readonly surface?: McpFailureHintSurface;
}

export type McpProbeResult =
  | {
      readonly connected: true;
      readonly transport: "stdio" | "http";
      readonly latencyMs: number;
      readonly toolCount: number;
      readonly toolNames: readonly string[];
    }
  | {
      readonly connected: false;
      readonly transport: "stdio" | "http";
      readonly latencyMs: number;
      readonly failure: McpFailureKind;
      /** One line: what is wrong + the fix (true commands only, surface-aware). */
      readonly headline: string;
      /** `headline\ndetails` — the classified note as the bridge would print it. */
      readonly note: string;
      /** Raw error, capped (matches the bridge's historical 120-char cap). */
      readonly error: string;
    };

/** What the probe-first `/mcp add` did — the controller's receipt back to the App. */
export interface McpAddProbeOutcome {
  /** Whether a config entry was written (duplicate/invalid names write nothing). */
  readonly ok: boolean;
  /** Whether the pre-write probe connected (`ok && !connected` = saved with `enabled:false`). */
  readonly connected: boolean;
  readonly name?: string;
  readonly toolCount?: number;
  readonly toolNames?: readonly string[];
  readonly latencyMs?: number;
  readonly note: string;
}

/** A hung server must not hang `/mcp add` or `omega mcp test` forever. */
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/** Max tool names spelled out in a list line before collapsing to `+N more`. */
const TOOL_LIST_CAP = 8;

/**
 * Connect to one server and list its tools, timing the round trip. Transport failures
 * (spawn, auth, timeout, not-mcp) are classified; credential-admission refusals throw. The probe client is
 * closed best-effort either way — a probe must never leak a spawned server process.
 */
export async function probeMcpServer(server: McpProbeTarget, io: McpProbeIo = {}): Promise<McpProbeResult> {
  const env = io.env ?? process.env;
  const now = io.now ?? Date.now;
  const timeoutMs = io.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const transport: "stdio" | "http" = server.url !== undefined ? "http" : "stdio";
  if (transport === "http" && isOmegaOffline(env)) {
    const headline = `${server.name}: not contacted, OMEGA_OFFLINE=1 keeps remote MCP servers disconnected`;
    return { connected: false, transport, latencyMs: 0, failure: "unavailable", headline, note: `${headline}\nUnset OMEGA_OFFLINE to connect it.`, error: "OMEGA_OFFLINE=1" };
  }
  const started = now();
  let client: McpClient | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    client = io.mcpClientFactory !== undefined ? io.mcpClientFactory(server) : createChatMcpClient(server, env);
    const tools = await Promise.race([
      client.listTools(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`probe timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      })
    ]);
    return {
      connected: true,
      transport,
      latencyMs: Math.max(0, now() - started),
      toolCount: tools.length,
      toolNames: tools.map((tool) => tool.name).sort()
    };
  } catch (error) {
    if (isMcpCredentialAdmissionError(error)) {
      latchMcpCredentialAdmissionRefusal(error);
      throw error;
    }
    const raw = error instanceof Error ? error.message : String(error);
    const persistDiagnostics = io.mcpClientFactory === undefined;
    if (persistDiagnostics) recordMcpServerFailure(server.name, raw, env, Object.values(server.env ?? {}));
    const hint = classifyMcpFailure(
      {
        name: server.name,
        ...(server.command !== undefined ? { command: server.command } : {}),
        ...(server.url !== undefined ? { url: server.url } : {}),
        placeholderEnvKeys: mcpPlaceholderEnvKeys(server.env),
        ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {})
      },
      raw,
      env,
      mcpFailureCatalogHintFor(server.name),
      new Set(mcpSecretNames(env)),
      io.surface ?? "interactive",
      raw,
      persistDiagnostics ? (io.surface === "line" ? `omega mcp logs ${server.name}` : `/mcp logs ${server.name}`) : undefined
    );
    return {
      connected: false,
      transport,
      latencyMs: Math.max(0, now() - started),
      failure: hint.kind,
      headline: hint.headline,
      note: hint.note,
      error: raw.slice(0, 120)
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (client !== undefined && typeof client.close === "function") {
      void client.close().catch(() => undefined);
    }
  }
}

/**
 * Auth summary for the probe report — env-var NAMES and a set/missing verdict only, never a value.
 * "set in secret store" = the in-chat `/mcp key` store (mcp-secrets.json) satisfies it.
 */
export function describeMcpProbeAuth(server: McpProbeTarget, env: NodeJS.ProcessEnv = process.env): string {
  const state = (key: string): string => {
    const fromEnv = env[key];
    if (fromEnv !== undefined && fromEnv !== "") {
      return "set in env";
    }
    const fromStore = getMcpSecret(key, env);
    return fromStore !== undefined && fromStore !== "" ? "set in secret store" : "missing";
  };
  const parts: string[] = [];
  if (server.url !== undefined) {
    if (server.authTokenEnv !== undefined) {
      parts.push(`bearer ${server.authTokenEnv} (${state(server.authTokenEnv)})`);
    }
    const headerCount = Object.keys(server.headers ?? {}).length;
    if (headerCount > 0) {
      parts.push(`${headerCount} custom header${headerCount === 1 ? "" : "s"}`);
    }
  } else {
    for (const key of mcpPlaceholderEnvKeys(server.env)) {
      parts.push(`env ${key} (${state(key)})`);
    }
    const fixed = Object.values(server.env ?? {}).filter((value) => value !== "").length;
    if (fixed > 0) {
      parts.push(`${fixed} env value${fixed === 1 ? "" : "s"} configured`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : "none required";
}

/** `connected (312ms) · 12 tools` — the shared probe status fragment. */
export function formatMcpProbeStatus(probe: McpProbeResult): string {
  return probe.connected
    ? `connected (${probe.latencyMs}ms) · ${probe.toolCount} tool${probe.toolCount === 1 ? "" : "s"}`
    : `not connected (${probe.latencyMs}ms)`;
}

/**
 * The `/mcp add` receipt AFTER the caller persisted the entry. Success = saved enabled + the
 * bridge-now offer; failure = saved `enabled:false` (so a broken server never half-loads at
 * startup) + the classified fix + the real recovery commands.
 */
export function formatMcpAddProbeNote(name: string, probe: McpProbeResult): string {
  if (probe.connected) {
    return `✓ "${name}" ${formatMcpProbeStatus(probe)} — bridge now? [Y/n/select]`;
  }
  return [
    `✗ "${name}" didn't connect — saved disabled (config kept; startup skips it until it works)`,
    probe.note,
    `  recovery: fix it, then /mcp enable ${name} loads it — no restart · omega mcp test ${name} re-probes`
  ].join("\n");
}

/** How the user answered the `bridge now? [Y/n/select]` offer (Enter on an empty line = the Y default). */
export type McpBridgeOfferAnswer = "bridge" | "skip" | "select" | "dismiss";

export function mcpBridgeOfferAnswer(line: string): McpBridgeOfferAnswer {
  const token = line.trim().toLowerCase();
  if (token === "" || token === "y" || token === "yes") {
    return "bridge";
  }
  if (token === "n" || token === "no") {
    return "skip";
  }
  if (token === "s" || token === "sel" || token === "select") {
    return "select";
  }
  return "dismiss";
}

/**
 * The `select` answer: spell out what the probe actually found, then re-ask. (Per-tool toggles are
 * a separate packet; this list keeps the choice informed without promising UI that isn't there.)
 */
export function formatMcpBridgeOfferToolList(offer: {
  readonly name: string;
  readonly toolNames: readonly string[];
}): string {
  const total = offer.toolNames.length;
  const shown = offer.toolNames.slice(0, TOOL_LIST_CAP).join(", ");
  const more = total - Math.min(total, TOOL_LIST_CAP);
  const list = total === 0 ? "(none reported)" : `${shown}${more > 0 ? `, +${more} more` : ""}`;
  return `"${offer.name}" — ${total} tool${total === 1 ? "" : "s"}: ${list} — bridge all? [Y/n]`;
}

/** Human report for `omega mcp test <name>` — transport / auth / latency / tool count. */
export function formatMcpTestReport(
  server: McpProbeTarget,
  probe: McpProbeResult,
  scope: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const target = server.url !== undefined
    ? server.url
    : `${server.command ?? "?"}${server.args !== undefined && server.args.length > 0 ? " " + server.args.join(" ") : ""}`;
  const enabled = server.enabled !== false;
  const lines = [
    `MCP probe "${server.name}" (${scope} scope)`,
    // An HTTP+SSE or auto server says so; the JSON receipt keeps its "http" value.
    `  transport: ${probe.transport}${Object.hasOwn(server, "url") && server.url !== undefined && (server.transport === "sse" || server.transport === "auto") ? ` (${server.transport})` : ""} · ${target}`,
    `  enabled:   ${enabled ? "yes" : `no (config kept — omega mcp enable ${server.name} re-enables)`}`,
    `  auth:      ${describeMcpProbeAuth(server, env)}`,
    `  status:    ${probe.connected ? "✓" : "✗"} ${formatMcpProbeStatus(probe)}`
  ];
  if (probe.connected) {
    const shown = probe.toolNames.slice(0, TOOL_LIST_CAP).join(", ");
    const more = probe.toolCount - Math.min(probe.toolCount, TOOL_LIST_CAP);
    lines.push(`  tools:     ${probe.toolCount}${probe.toolCount > 0 ? ` — ${shown}${more > 0 ? `, +${more} more` : ""}` : ""}`);
  } else {
    lines.push(probe.note);
    lines.push(`  retry:     omega mcp test ${server.name}`);
  }
  return lines.join("\n") + "\n";
}

/** Machine receipt for `omega mcp test <name> --json` — secret values never printed. */
export function mcpTestJsonReceipt(
  scope: string,
  server: McpProbeTarget,
  probe: McpProbeResult,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  return {
    protocol: "omega-mcp-test/v1",
    scope,
    name: server.name,
    found: true,
    transport: probe.transport,
    enabled: server.enabled !== false,
    auth: describeMcpProbeAuth(server, env),
    connected: probe.connected,
    latencyMs: probe.latencyMs,
    ...(probe.connected
      ? { toolCount: probe.toolCount, toolNames: probe.toolNames }
      : { failure: probe.failure, error: probe.error, note: probe.note }),
    safety: { secretValuesPrinted: false, serverKeptRunning: false }
  };
}
