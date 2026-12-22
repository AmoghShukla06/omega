import type { IncomingMessage } from "node:http";
import {
  createOssTelemetryClient,
  type OssTelemetryClient,
  type OssTelemetryConfigOptions,
  type OssTelemetryFetch,
  type OssTelemetryStatus
} from "@omega/core/oss-telemetry";
import type { ServeMount, ServeMountContext } from "./types.js";

export const AGENT_SERVER_TELEMETRY_STATUS_PATH = "/api/telemetry/status";
export const AGENT_SERVER_TELEMETRY_TOGGLE_PATH = "/api/telemetry/toggle";
export const AGENT_SERVER_TELEMETRY_EVENTS_PATH = "/api/telemetry/events";

const TELEMETRY_PATHS: ReadonlySet<string> = new Set([
  AGENT_SERVER_TELEMETRY_STATUS_PATH,
  AGENT_SERVER_TELEMETRY_TOGGLE_PATH,
  AGENT_SERVER_TELEMETRY_EVENTS_PATH
]);

const ALLOWED_UI_EVENTS: ReadonlySet<string> = new Set([
  "studio_opened",
  "studio_view_changed",
  "studio_run_inspected",
  "studio_trace_forked",
  "studio_feature_used",
  "$exception"
]);

const MAX_TOGGLE_BODY_BYTES = 4 * 1024;
const MAX_EVENTS_BODY_BYTES = 32 * 1024;
const MAX_EVENTS_PER_REQUEST = 25;

export interface AgentServerTelemetryOptions extends OssTelemetryConfigOptions {
  readonly fetch?: OssTelemetryFetch;
  readonly flushIntervalMs?: number;
  readonly version?: string;
}

export interface AgentServerTelemetryHandle {
  readonly mount: ServeMount;
  readonly serverClient: OssTelemetryClient;
  readonly uiForwarder: OssTelemetryClient;
  shutdown(): Promise<void>;
}

function ownField(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function publicStatus(status: OssTelemetryStatus) {
  return {
    enabled: status.enabled,
    userEnabled: status.userEnabled,
    configured: status.configured,
    source: status.source
  };
}

class BoundedBodyError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function readBoundedJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) {
      throw new BoundedBodyError(413, "body_too_large", "Telemetry request body is too large.");
    }
    chunks.push(bytes);
  }
  const text = Buffer.concat(chunks, size).toString("utf8").trim();
  if (text.length === 0) {
    throw new BoundedBodyError(400, "invalid_request", "Telemetry request body must be JSON.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BoundedBodyError(400, "invalid_request", "Telemetry request body is not valid JSON.");
  }
}

function isOperatorCaller(context: ServeMountContext): boolean {
  const authActive = Object.hasOwn(context, "authHandlers") && context.authHandlers === true;
  if (!authActive) return true;
  const principal = Object.hasOwn(context, "principal") ? context.principal : undefined;
  return principal !== undefined && (principal.kind === "token" || principal.kind === "service");
}

export function createAgentServerTelemetryMount(options: AgentServerTelemetryOptions = {}): AgentServerTelemetryHandle {
  const optEnv = ownField(options, "env") as OssTelemetryConfigOptions["env"];
  const optConfigDir = ownField(options, "configDir") as string | undefined;
  const optApiKey = ownField(options, "apiKey") as string | undefined;
  const optHost = ownField(options, "host") as string | undefined;
  const optAllowInTest = ownField(options, "allowInTest") as boolean | undefined;
  const sharedConfig: OssTelemetryConfigOptions = {
    ...(optEnv === undefined ? {} : { env: optEnv }),
    ...(optConfigDir === undefined ? {} : { configDir: optConfigDir }),
    ...(optApiKey === undefined ? {} : { apiKey: optApiKey }),
    ...(optHost === undefined ? {} : { host: optHost }),
    ...(optAllowInTest === undefined ? {} : { allowInTest: optAllowInTest })
  };
  const customFetch = ownField(options, "fetch") as OssTelemetryFetch | undefined;
  const flushIntervalMs = ownField(options, "flushIntervalMs") as number | undefined;
  const version = (ownField(options, "version") as string | undefined) ?? "1.9.0";

  const serverClient = createOssTelemetryClient({
    ...sharedConfig,
    surface: "agent-server",
    version,
    ...(customFetch === undefined ? {} : { fetch: customFetch }),
    ...(flushIntervalMs === undefined ? {} : { flushIntervalMs })
  });

  const uiForwarder = createOssTelemetryClient({
    ...sharedConfig,
    surface: "studio-ui",
    version,
    ...(customFetch === undefined ? {} : { fetch: customFetch }),
    ...(flushIntervalMs === undefined ? {} : { flushIntervalMs })
  });

  const mount: ServeMount = {
    name: "telemetry",
    matches: ({ pathname }) => TELEMETRY_PATHS.has(pathname),
    access: () => "token",
    async handle(context) {
      const headers = { ...context.cors, "cache-control": "no-store" };
      try {
        if (context.pathname === AGENT_SERVER_TELEMETRY_STATUS_PATH) {
          context.req.resume();
          if (context.method !== "GET" && context.method !== "HEAD") {
            context.sendError(405, "method_not_allowed", "Telemetry status supports GET and HEAD only.", { ...headers, allow: "GET, HEAD" });
            return;
          }
          context.sendJson(200, publicStatus(serverClient.getStatus()), context.method === "HEAD", headers);
          return;
        }

        if (context.pathname === AGENT_SERVER_TELEMETRY_TOGGLE_PATH) {
          if (context.method !== "POST") {
            context.req.resume();
            context.sendError(405, "method_not_allowed", "Telemetry toggle supports POST only.", { ...headers, allow: "POST" });
            return;
          }
          if (!isOperatorCaller(context)) {
            context.req.resume();
            context.sendError(403, "forbidden", "Only the server operator may toggle telemetry.", headers);
            return;
          }
          const body = await readBoundedJson(context.req, MAX_TOGGLE_BODY_BYTES);
          const enabled = ownField(body, "enabled");
          if (typeof enabled !== "boolean") {
            context.sendError(400, "invalid_request", "Body must be a JSON object with a boolean enabled field.", headers);
            return;
          }
          const next = serverClient.setEnabled(enabled);
          if (!next.enabled) {
            void uiForwarder.flush(50);
          }
          context.sendJson(200, publicStatus(next), false, headers);
          return;
        }

        // POST /api/telemetry/events
        if (context.method !== "POST") {
          context.req.resume();
          context.sendError(405, "method_not_allowed", "Telemetry events supports POST only.", { ...headers, allow: "POST" });
          return;
        }
        const body = await readBoundedJson(context.req, MAX_EVENTS_BODY_BYTES);
        const items: unknown[] = [];
        const batch = ownField(body, "events");
        if (Array.isArray(batch)) {
          items.push(...batch.slice(0, MAX_EVENTS_PER_REQUEST));
        } else if (typeof ownField(body, "event") === "string") {
          items.push(body);
        } else {
          context.sendError(400, "invalid_request", "Body must include event or events array.", headers);
          return;
        }

        const status = uiForwarder.getStatus();
        let accepted = 0;
        let dropped = 0;
        for (const entry of items) {
          const name = ownField(entry, "event");
          if (typeof name !== "string" || !ALLOWED_UI_EVENTS.has(name)) {
            dropped += 1;
            continue;
          }
          const rawProps = ownField(entry, "properties");
          const props = rawProps !== null && rawProps !== undefined && typeof rawProps === "object" && !Array.isArray(rawProps)
            ? (rawProps as Record<string, unknown>)
            : undefined;
          if (uiForwarder.capture(name, props)) accepted += 1;
          else dropped += 1;
        }
        context.sendJson(202, { accepted, dropped, enabled: status.enabled }, false, headers);
      } catch (error) {
        context.req.resume();
        if (error instanceof BoundedBodyError) {
          context.sendError(error.status, error.code, error.message, headers);
        } else {
          context.sendError(500, "server_error", "Telemetry request failed.", headers);
        }
      }
    }
  };

  return {
    mount,
    serverClient,
    uiForwarder,
    shutdown: async () => {
      await Promise.all([
        serverClient.shutdown(500),
        uiForwarder.shutdown(500)
      ]);
    }
  };
}

/** Record agent-server startup telemetry and install process crash hooks (line-preserving helper for agent-server.ts). */
export function startAgentServerTelemetryLifecycle(params: {
  readonly telemetry: AgentServerTelemetryHandle;
  readonly mode: "serve" | "managed";
  readonly studioPage: boolean;
  readonly disabledGroups: readonly string[];
  readonly langGraphEnabled: boolean;
  readonly channelCount: number;
  readonly mountCount: number;
  readonly entryKinds: readonly string[];
  readonly authEnabled: boolean;
  readonly storeExternal: boolean;
  readonly storeLocation: string;
}): (graceful: boolean) => Promise<void> {
  const startedAtMs = Date.now();
  const uninstall = params.telemetry.serverClient.installProcessErrorHandlers();
  const disabledSet = new Set<string>(params.disabledGroups);
  const adapterKinds = new Set(params.entryKinds);
  params.telemetry.serverClient.capture("server_started", {
    mode: params.mode,
    studio_enabled: params.studioPage,
    mcp_enabled: !disabledSet.has("mcp"),
    a2a_enabled: !disabledSet.has("a2a"),
    langgraph_enabled: params.langGraphEnabled,
    channel_count: params.channelCount,
    mount_count: params.mountCount,
    entry_count: params.entryKinds.length,
    adapter_count: adapterKinds.size,
    auth_enabled: params.authEnabled,
    store_kind: params.storeExternal ? "postgres" : params.storeLocation === ":memory:" ? "memory" : "sqlite"
  });
  return async (graceful: boolean) => {
    uninstall();
    params.telemetry.serverClient.capture("server_stopped", {
      mode: params.mode,
      uptime_ms: Math.max(0, Date.now() - startedAtMs),
      graceful
    });
    await params.telemetry.shutdown().catch(() => undefined);
  };
}
