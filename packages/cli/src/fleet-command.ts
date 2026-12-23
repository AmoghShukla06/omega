// Omega Fleet CLI (`omega fleet <subcommand>`).
//
// Ubiquitous terminal interface over Omega Console (/os/*), Workspace (/workspace/*),
// and Core Agent Server (/studio/v1/*) using standard fetch + node:crypto with zero heavy
// subgraphs. Every `--help` path is side-effect-free and never touches network or disk.

import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "./chat/terminal-text-sanitizer.js";
import { pathSegment } from "./path-segment.js";

type JsonRecord = Record<string, unknown>;
type FleetCliMode = "auto" | "console" | "workspace" | "studio";
type FleetSurface = "os" | "workspace" | "studio";

/** Injection seam for terminal I/O, environment variables, file reads, and fetch. */
export interface FleetCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  readonly fetch?: typeof fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readFile?: (filePath: string) => string;
}

interface FleetContext {
  readonly url: string;
  readonly token?: string;
  readonly mode: FleetCliMode;
  readonly json: boolean;
  readonly fetchImpl: typeof fetch;
  readonly io: FleetCommandIo;
}

interface HttpResult {
  readonly ok: boolean;
  readonly status: number;
  readonly value: unknown;
  readonly rawText: string;
}

const DEFAULT_FLEET_URL = "http://127.0.0.1:8787";
const FALLBACK_STATUSES = new Set([404, 405, 501]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const SETTLED_STATUSES = new Set([
  "succeeded",
  "completed",
  "done",
  "failed",
  "error",
  "canceled",
  "cancelled",
  "stopped",
  "waiting_approval",
  "awaiting_approval",
  "waiting",
  "interrupted",
  "paused"
]);
const TERMINAL_STREAM_EVENTS = new Set([
  "done",
  "completed",
  "succeeded",
  "failed",
  "error",
  "canceled",
  "cancelled",
  "stopped",
  "end",
  "run.completed",
  "run.succeeded",
  "run.failed",
  "run.canceled",
  "run.cancelled",
  "conversation.done",
  "conversation.error",
  "studio.end",
  "studio.error"
]);

/** Canonical reference lines shared between `omega fleet --help` and `omega help --all`. */
export const FLEET_COMMAND_LINES: readonly string[] = [
  "omega fleet list [--status <status>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
  "omega fleet get <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
  "omega fleet inspect <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
  "omega fleet create (--markdown <file> | --name <name> --role <role> --purpose <text> [--responsibility <text>...] [--work-mode <mode>] [--connector-binding <id>...] [--model <id>]) [--url <url>] [--api-key <key>] [--json]",
  "omega fleet deploy <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
  "omega fleet invoke <agent> [--input <text> | <prompt>] [--stream | --async] [--title <text>] [--idempotency-key <key>] [--workspace] [--url <url>] [--api-key <key>] [--json]",
  "omega fleet runs [agent] [--status <status>] [--limit <n>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet logs <runId> [--since <iso>] [--limit <n>] [--os] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet rewind <runId> --step <n|msgId> [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
  "omega fleet fork <runId> [--step <n|msgId>] [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
  "omega fleet approvals list [--conversation <id>] [--status <status>] [--state <state>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet approve <approvalId> [--reason <text>] [--edit <json>] [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet reject <approvalId> --reason <text> [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet pause <agentOrRun> [--run | --process] [--reason <text>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet resume <agentOrRun> [--run | --process] [--reason <text>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet trigger list [--agent <id>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet trigger create <agentId> [--name <text>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet trigger fire <triggerId> --secret <secret> [--payload <json> | --payload-file <path>] [--event-id <id>] [--timestamp <sec>] [--url <url>] [--json]",
  "omega fleet trigger receipts <triggerId> [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet trigger rotate <triggerId> [--grace-seconds <n>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet trigger delete <triggerId> [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet schedule list [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
  "omega fleet schedule create --prompt <text> --cadence <cron|interval> [--title <text>] [--agent <id>] [--disabled] [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--json]",
  "omega fleet schedule run <scheduleId> [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet schedule delete <scheduleId> [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet budget get [--agent <id>] [--run <id>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
  "omega fleet budget set [--agent <id>] [--run <id>] [--daily-usd <n>] [--monthly-usd <n>] [--per-run-usd <n>] [--cap-id <id> --limit-micros <n|null>] [--expected-revision <rev>] [--url <url>] [--api-key <key>] [--json]",
  "omega fleet delete <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]"
];

export async function fleetCommand(args: readonly string[], io: FleetCommandIo = {}): Promise<number> {
  const sub = args[0];
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    printFleetHelp(io);
    return 0;
  }
  const rest = args.slice(1);
  try {
    if (sub === "list") return await runList(rest, io);
    if (sub === "get" || sub === "inspect") return await runGet(rest, io);
    if (sub === "create") return await runCreate(rest, io);
    if (sub === "deploy") return await runDeploy(rest, io);
    if (sub === "invoke") return await runInvoke(rest, io);
    if (sub === "runs") return await runRuns(rest, io);
    if (sub === "logs") return await runLogs(rest, io);
    if (sub === "rewind") return await runRewindOrFork("rewind", rest, io);
    if (sub === "fork") return await runRewindOrFork("fork", rest, io);
    if (sub === "approvals") return await runApprovals(rest, io);
    if (sub === "approve") return await runApprove(rest, io);
    if (sub === "reject") return await runReject(rest, io);
    if (sub === "pause") return await runControl("pause", rest, io);
    if (sub === "resume") return await runControl("resume", rest, io);
    if (sub === "trigger") return await runTrigger(rest, io);
    if (sub === "schedule") return await runSchedule(rest, io);
    if (sub === "budget") return await runBudget(rest, io);
    if (sub === "delete") return await runDelete(rest, io);

    writeErr(io, `Unknown fleet subcommand: ${sanitizeLine(sub)}\n`);
    printFleetHelp(io);
    return 1;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    writeErr(io, `${sanitizeLine(raw)}\n`);
    return 1;
  }
}

// ── Subcommand handlers ─────────────────────────────────────────────────────────

async function runList(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "list");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--status"]);
  const extraPos = firstPositional(args, valueFlags);
  if (extraPos !== undefined) {
    writeErr(io, `Unexpected argument "${extraPos}" for \`omega fleet list\`.\n`);
    return 2;
  }
  const ctx = resolveContext(args, io);
  const status = flagValue(args, "--status");
  const query = compactQuery({ status });
  const order = surfaceOrder(ctx, hasFlag(args, "--workspace") ? "workspace" : undefined, "os");
  const result = await trySurfaces(order, async (surface) => {
    if (surface === "os") return httpRequest(ctx, "GET", "/os/agents", { query });
    if (surface === "workspace") {
      const r = await httpRequest(ctx, "GET", "/workspace/workforce", { query });
      if (!r.ok && isFallbackResponse(r)) {
        return httpRequest(ctx, "GET", "/workspace/workforce/agents", { query });
      }
      return r;
    }
    const r = await httpRequest(ctx, "GET", "/studio/v1/assistants", { query });
    if (!r.ok && isFallbackResponse(r)) {
      return httpRequest(ctx, "GET", "/studio/v1/entries");
    }
    return r;
  });
  if (!result.ok) return renderHttpError(ctx, result, "list fleet agents");
  const agents = extractArray(result.value, ["agents", "workforce", "items", "presets", "assistants", "entries"]);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(agents, 2)}\n`);
    return 0;
  }
  if (agents.length === 0) {
    writeOut(io, "No fleet agents found.\n");
    return 0;
  }
  const lines = [
    "ID  NAME  STATUS  ROLE",
    ...agents.map((a) =>
      [
        firstString(a, ["id", "agentId", "name"]) ?? "-",
        firstString(a, ["name", "slug", "id"]) ?? "-",
        firstString(a, ["status", "state"]) ?? "ready",
        firstString(a, ["role", "entryId"]) ?? "-"
      ].join("  ")
    )
  ];
  writeOut(io, `${sanitizeBlock(lines.join("\n"))}\n`);
  return 0;
}

async function runGet(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "get");
    return 0;
  }
  const agent = firstPositional(args, COMMON_VALUE_FLAGS);
  if (agent === undefined) {
    writeErr(io, "Usage: omega fleet get <agent> [options]\n");
    return 2;
  }
  const ctx = resolveContext(args, io);
  const order = surfaceOrder(ctx, hasFlag(args, "--workspace") ? "workspace" : undefined, "os");
  const result = await trySurfaces(order, async (surface) => {
    const p =
      surface === "os"
        ? `/os/agents/${seg(agent)}`
        : surface === "workspace"
          ? `/workspace/workforce/agents/${seg(agent)}`
          : `/studio/v1/assistants/${seg(agent)}`;
    return httpRequest(ctx, "GET", p);
  });
  if (!result.ok) return renderHttpError(ctx, result, `get agent ${agent}`);
  const obj = unwrapObject(result.value, ["agent", "assistant", "preset", "data"]);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(obj, 2)}\n`);
    return 0;
  }
  const lines = [
    `Agent: ${firstString(obj, ["name", "id"]) ?? agent}`,
    `ID: ${firstString(obj, ["id", "name"]) ?? agent}`,
    `Status: ${firstString(obj, ["status", "state"]) ?? "ready"}`,
    ...(firstString(obj, ["role"]) ? [`Role: ${firstString(obj, ["role"])}`] : []),
    ...(firstString(obj, ["purpose", "description"]) ? [`Purpose: ${firstString(obj, ["purpose", "description"])}`] : []),
    ...(firstString(obj, ["modelId", "model"]) ? [`Model: ${firstString(obj, ["modelId", "model"])}`] : [])
  ];
  writeOut(io, `${sanitizeBlock(lines.join("\n"))}\n`);
  return 0;
}

async function runCreate(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "create");
    return 0;
  }
  const ctx = resolveContext(args, io);
  const markdownPath = flagValue(args, "--markdown");
  const name = flagValue(args, "--name");
  const role = flagValue(args, "--role");
  const purpose = flagValue(args, "--purpose");
  const modelId = flagValue(args, "--model");
  const workMode = flagValue(args, "--work-mode") ?? "on_demand";
  const connectorBindingIds = allFlagValues(args, "--connector-binding");
  const responsibilities = allFlagValues(args, "--responsibility");
  const idempotencyKey = flagValue(args, "--idempotency-key");

  let result: HttpResult;
  if (markdownPath !== undefined) {
    const readFileFn = io.readFile ?? ((p: string) => readFileSync(p, "utf8"));
    const markdown = readFileFn(markdownPath);
    result = await httpRequest(ctx, "POST", "/os/agents", {
      body: { markdown, ...(name !== undefined ? { name } : {}) },
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  } else {
    if (name === undefined || role === undefined || purpose === undefined) {
      writeErr(io, "Usage: omega fleet create (--markdown <file> | --name <name> --role <role> --purpose <text> [--responsibility <text>...] [--work-mode <mode>] [--connector-binding <id>...] [--model <id>])\n");
      return 2;
    }
    const body: JsonRecord = {
      name,
      role,
      purpose,
      responsibilities,
      workMode,
      connectorBindingIds,
      ...(modelId !== undefined ? { modelId } : {})
    };
    result = await httpRequest(ctx, "POST", "/workspace/workforce/agents", {
      body,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  }

  if (!result.ok) return renderHttpError(ctx, result, "create fleet agent");
  const obj = unwrapObject(result.value, ["agent", "data"]);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(obj, 2)}\n`);
    return 0;
  }
  writeOut(io, `${sanitizeBlock(`Created fleet agent ${firstString(obj, ["name", "id"]) ?? name ?? "agent"} (${firstString(obj, ["id", "name"]) ?? "-"})`)}\n`);
  return 0;
}

async function runDeploy(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "deploy");
    return 0;
  }
  const agent = firstPositional(args, COMMON_VALUE_FLAGS);
  if (agent === undefined) {
    writeErr(io, "Usage: omega fleet deploy <agent> [options]\n");
    return 2;
  }
  const ctx = resolveContext(args, io);
  const idempotencyKey = flagValue(args, "--idempotency-key");
  const order = surfaceOrder(ctx, hasFlag(args, "--workspace") ? "workspace" : undefined, "os");
  const result = await trySurfaces(order, async (surface) => {
    if (surface === "os") {
      return httpRequest(ctx, "POST", `/os/agents/${seg(agent)}/deploy`, {
        body: {},
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      });
    }
    return httpRequest(ctx, "POST", `/workspace/workforce/agents/${seg(agent)}/control`, {
      body: { action: "start" },
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  });
  if (!result.ok) return renderHttpError(ctx, result, `deploy agent ${agent}`);
  const obj = unwrapObject(result.value, ["agent", "deployment", "data"]);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(obj, 2)}\n`);
    return 0;
  }
  writeOut(io, `${sanitizeBlock(`Deployed ${agent}: status=${firstString(obj, ["status", "state"]) ?? "running"}`)}\n`);
  return 0;
}

async function runInvoke(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "invoke");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--input", "--title", "--idempotency-key", "--model"]);
  const positionals = allPositionals(args, valueFlags);
  const agent = positionals[0];
  const promptInput = flagValue(args, "--input") ?? (positionals.length > 1 ? positionals.slice(1).join(" ") : undefined);
  if (agent === undefined || promptInput === undefined) {
    writeErr(io, "Usage: omega fleet invoke <agent> (--input <text> | <prompt>) [--stream | --async] [options]\n");
    return 2;
  }
  const ctx = resolveContext(args, io);
  const streamMode = hasFlag(args, "--stream");
  const asyncMode = hasFlag(args, "--async");
  const useWorkspace = hasFlag(args, "--workspace");
  const title = flagValue(args, "--title");
  const idempotencyKey = flagValue(args, "--idempotency-key");
  const order = surfaceOrder(ctx, useWorkspace ? "workspace" : undefined, "os");

  let usedSurface: FleetSurface = order[0] ?? "os";
  const dispatch = await trySurfaces(order, async (surface) => {
    usedSurface = surface;
    if (surface === "os") {
      return httpRequest(ctx, "POST", `/os/agents/${seg(agent)}/runs`, {
        body: { input: promptInput, ...(title !== undefined ? { title } : {}) },
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      });
    }
    if (surface === "workspace") {
      return httpRequest(ctx, "POST", "/workspace/conversations", {
        body: { agentId: agent, input: promptInput, mode: "agent", ...(title !== undefined ? { title } : {}) },
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      });
    }
    return httpRequest(ctx, "POST", "/studio/v1/runs", {
      body: { entry: agent, input: promptInput },
      headers: asyncMode || streamMode ? { prefer: "respond-async" } : {},
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  });

  if (!dispatch.ok) return renderHttpError(ctx, dispatch, `invoke agent ${agent}`);
  let runObj = unwrapObject(dispatch.value, ["run", "conversation", "data"]);
  const runId = firstString(runObj, ["id", "runId", "conversationId"]) ?? "";

  if (streamMode) {
    return streamRunEvents(ctx, usedSurface, agent, runId);
  }

  if (asyncMode || isSettledStatus(firstString(runObj, ["status", "state"]) ?? "running")) {
    return outputRun(ctx, runObj);
  }

  // Sync wait: poll until settled
  const deadline = Date.now() + 60_000;
  while (!isSettledStatus(firstString(runObj, ["status", "state"]) ?? "running") && Date.now() < deadline) {
    await sleepMs(100);
    const pollPath =
      usedSurface === "os"
        ? `/os/agents/${seg(agent)}/runs/${seg(runId)}`
        : usedSurface === "workspace"
          ? `/workspace/conversations/${seg(runId)}`
          : `/studio/v1/runs/${seg(runId)}`;
    const poll = await httpRequest(ctx, "GET", pollPath);
    if (!poll.ok) return renderHttpError(ctx, poll, `poll run ${runId}`);
    runObj = unwrapObject(poll.value, ["run", "conversation", "data"]);
  }
  return outputRun(ctx, runObj);
}

async function streamRunEvents(ctx: FleetContext, surface: FleetSurface, agent: string, runId: string): Promise<number> {
  const path =
    surface === "os"
      ? `/os/agents/${seg(agent)}/runs/${seg(runId)}/events`
      : surface === "workspace"
        ? `/workspace/conversations/${seg(runId)}/events`
        : `/studio/v1/runs/${seg(runId)}/stream`;
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (ctx.token !== undefined) headers.authorization = `Bearer ${ctx.token}`;

  let response: Response;
  try {
    response = await ctx.fetchImpl(buildUrl(ctx.url, path), { method: "GET", headers, redirect: "manual" });
  } catch (err) {
    writeErr(ioOf(ctx), `${sanitizeLine(maskSecrets(err instanceof Error ? err.message : String(err), ctx.token))}\n`);
    return 1;
  }
  if (!response.ok || response.body === null) {
    const text = await safeReadText(response);
    return renderHttpError(ctx, { ok: false, status: response.status, value: parseJsonSafe(text), rawText: text }, `stream run ${runId}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let eventName = "";
  let eventId: string | undefined;
  let dataLines: string[] = [];
  let hasData = false;
  let wrotePlainText = false;

  const emitFrame = (): boolean => {
    if (!hasData) {
      eventName = "";
      eventId = undefined;
      return false;
    }
    const ev = eventName || "message";
    const rawData = dataLines.join("\n");
    const parsed = parseJsonSafe(rawData);
    const obj = isRecord(parsed) ? parsed : undefined;
    const type = firstString(obj ?? {}, ["type", "event"]) ?? ev;
    const text = firstString(obj ?? {}, ["delta", "text", "content", "token", "message"]);
    const status = firstString(obj ?? {}, ["status"]);
    const terminal =
      TERMINAL_STREAM_EVENTS.has(ev.toLowerCase()) ||
      TERMINAL_STREAM_EVENTS.has(type.toLowerCase());

    if (ctx.json) {
      const record = { ...(eventId !== undefined ? { id: eventId } : {}), event: ev, type, runId, data: parsed ?? rawData };
      writeOut(ioOf(ctx), `${stringifyTerminalSafeJson(record)}\n`);
    } else if (text !== undefined) {
      writeOut(ioOf(ctx), sanitizeExternalTerminalText(text));
      wrotePlainText = true;
    } else if (terminal) {
      if (wrotePlainText) writeOut(ioOf(ctx), "\n");
      writeOut(ioOf(ctx), `${sanitizeLine(`[${type}] run=${runId} status=${status ?? "done"}`)}\n`);
      wrotePlainText = false;
    }

    eventName = "";
    eventId = undefined;
    dataLines = [];
    hasData = false;
    return terminal;
  };

  let ended = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (;;) {
        const nl = /\r\n|\r|\n/.exec(buf);
        if (nl === null) break;
        if (nl[0] === "\r" && nl.index === buf.length - 1) break;
        const line = buf.slice(0, nl.index);
        buf = buf.slice(nl.index + nl[0].length);
        if (line === "") {
          if (emitFrame()) {
            ended = true;
            break;
          }
        } else if (!line.startsWith(":")) {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          let val = colon < 0 ? "" : line.slice(colon + 1);
          if (val.startsWith(" ")) val = val.slice(1);
          if (field === "data") {
            dataLines.push(val);
            hasData = true;
          } else if (field === "event") {
            eventName = val;
          } else if (field === "id") {
            eventId = val;
          }
        }
      }
      if (ended) break;
    }
    if (!ended) emitFrame();
    if (!ctx.json && wrotePlainText) writeOut(ioOf(ctx), "\n");
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
  return 0;
}

async function runRuns(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "runs");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--status", "--limit"]);
  const agent = firstPositional(args, valueFlags);
  const ctx = resolveContext(args, io);
  const query = compactQuery({ status: flagValue(args, "--status"), limit: flagValue(args, "--limit") });
  const order = surfaceOrder(ctx, hasFlag(args, "--workspace") ? "workspace" : undefined, agent !== undefined ? "os" : "workspace");

  const result = await trySurfaces(order, async (surface) => {
    if (surface === "os" && agent !== undefined) {
      return httpRequest(ctx, "GET", `/os/agents/${seg(agent)}/runs`, { query });
    }
    if (surface === "workspace" || (surface === "os" && agent === undefined)) {
      if (agent !== undefined) {
        const wf = await httpRequest(ctx, "GET", `/workspace/workforce/agents/${seg(agent)}/runs`, { query });
        if (wf.ok || !isFallbackResponse(wf)) return wf;
      }
      return httpRequest(ctx, "GET", "/workspace/conversations", { query: agent !== undefined ? { ...query, agentId: agent } : query });
    }
    return httpRequest(ctx, "GET", "/studio/v1/runs", { query: agent !== undefined ? { ...query, entry: agent } : query });
  });

  if (!result.ok) return renderHttpError(ctx, result, "list runs");
  const runs = extractArray(result.value, ["runs", "conversations", "items"]);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(runs, 2)}\n`);
    return 0;
  }
  if (runs.length === 0) {
    writeOut(io, "No runs found.\n");
    return 0;
  }
  const lines = [
    "RUN_ID  AGENT  STATUS  TITLE",
    ...runs.map((r) =>
      [
        firstString(r, ["id", "runId", "conversationId"]) ?? "-",
        firstString(r, ["agent", "agentName", "agentId", "entryId"]) ?? agent ?? "-",
        firstString(r, ["status", "state"]) ?? "-",
        firstString(r, ["title"]) ?? "-"
      ].join("  ")
    )
  ];
  writeOut(io, `${sanitizeBlock(lines.join("\n"))}\n`);
  return 0;
}

async function runLogs(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "logs");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--since", "--limit"]);
  const runId = firstPositional(args, valueFlags);
  if (runId === undefined) {
    writeErr(io, "Usage: omega fleet logs <runId> [--since <iso>] [--limit <n>] [--os] [options]\n");
    return 2;
  }
  const ctx = resolveContext(args, io);
  const query = compactQuery({ since: flagValue(args, "--since"), limit: flagValue(args, "--limit") });
  const order = surfaceOrder(ctx, hasFlag(args, "--os") ? "os" : undefined, "workspace");
  const result = await trySurfaces(order, async (surface) => {
    if (surface === "workspace") return httpRequest(ctx, "GET", `/workspace/conversations/${seg(runId)}/observations`, { query });
    if (surface === "os") return httpRequest(ctx, "GET", `/os/processes/${seg(runId)}/events`, { query });
    return httpRequest(ctx, "GET", `/studio/v1/runs/${seg(runId)}`);
  });
  if (!result.ok) return renderHttpError(ctx, result, `read logs for ${runId}`);
  const entries = extractArray(result.value, ["observations", "events", "logs", "steps", "items"]);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(entries, 2)}\n`);
    return 0;
  }
  if (entries.length === 0) {
    writeOut(io, "No logs found.\n");
    return 0;
  }
  const lines = entries.map((e) => {
    const ts = firstString(e, ["timestamp", "at", "createdAt"]) ?? "";
    const kind = firstString(e, ["type", "kind", "event"]) ?? "log";
    const msg = firstString(e, ["message", "summary", "text", "content"]) ?? JSON.stringify(e.data ?? e);
    return `${ts ? `${ts} ` : ""}[${kind}] ${msg}`;
  });
  writeOut(io, `${sanitizeBlock(lines.join("\n"))}\n`);
  return 0;
}

async function runRewindOrFork(verb: "rewind" | "fork", args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, verb);
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--step", "--idempotency-key"]);
  const runId = firstPositional(args, valueFlags);
  const stepArg = flagValue(args, "--step");
  if (runId === undefined || (verb === "rewind" && stepArg === undefined)) {
    writeErr(io, `Usage: omega fleet ${verb} <runId> ${verb === "rewind" ? "--step <n|msgId>" : "[--step <n|msgId>]"} [options]\n`);
    return 2;
  }
  const ctx = resolveContext(args, io);
  const idempotencyKey = flagValue(args, "--idempotency-key");
  const order = surfaceOrder(ctx, undefined, "workspace");

  const result = await trySurfaces(order, async (surface) => {
    if (surface === "studio") {
      let checkpointId: string | undefined;
      if (stepArg !== undefined) {
        if (/^\d+$/.test(stepArg.trim())) {
          const stepNum = Number.parseInt(stepArg.trim(), 10);
          const cpRes = await httpRequest(ctx, "GET", `/studio/v1/runs/${seg(runId)}/checkpoints`);
          if (!cpRes.ok) return cpRes;
          const cps = extractArray(cpRes.value, ["checkpoints", "items"]);
          const exact = cps.find((c) => c.superstep === stepNum || c.step === stepNum);
          const chosen = exact ?? (stepNum === 0 ? cps[0] : cps[stepNum - 1]);
          checkpointId = chosen !== undefined ? firstString(chosen, ["checkpointId", "checkpoint_id", "id"]) : undefined;
          if (checkpointId === undefined) {
            return { ok: false, status: 400, value: { error: { message: `Step ${stepNum} out of range.` } }, rawText: "" };
          }
        } else {
          checkpointId = stepArg.trim();
        }
      }
      return httpRequest(ctx, "POST", `/studio/v1/runs/${seg(runId)}/fork`, {
        body: checkpointId !== undefined ? { checkpointId } : {},
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      });
    }

    let upToMessageId: string | undefined;
    if (stepArg !== undefined) {
      if (/^\d+$/.test(stepArg.trim())) {
        const stepNum = Number.parseInt(stepArg.trim(), 10);
        const convRes = await httpRequest(ctx, "GET", `/workspace/conversations/${seg(runId)}`);
        if (!convRes.ok) return convRes;
        const conv = unwrapObject(convRes.value, ["conversation", "run", "data"]);
        const msgs = extractArray(conv, ["messages", "steps"]);
        const exact = msgs.find((m) => m.step === stepNum || m.index === stepNum || m.seq === stepNum);
        const chosen = exact ?? (stepNum === 0 ? msgs[0] : msgs[stepNum - 1]);
        upToMessageId = chosen !== undefined ? firstString(chosen, ["id", "messageId", "stepId"]) : undefined;
        if (upToMessageId === undefined) {
          return { ok: false, status: 400, value: { error: { message: `Step ${stepNum} out of range.` } }, rawText: "" };
        }
      } else {
        upToMessageId = stepArg.trim();
      }
    }

    return httpRequest(ctx, "POST", `/workspace/conversations/${seg(runId)}/fork`, {
      body: upToMessageId !== undefined ? { upToMessageId } : {},
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  });

  if (!result.ok) return renderHttpError(ctx, result, `${verb} run ${runId}`);
  const inner = unwrapObject(result.value, ["conversation", "run", "data"]);
  const forkedId = firstString(inner, ["id", "runId", "conversationId"]) ?? "";
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(result.value, 2)}\n`);
    return 0;
  }
  writeOut(io, `${sanitizeBlock(`${verb === "rewind" ? "Rewound" : "Forked"} ${runId} -> ${forkedId}`)}\n`);
  return 0;
}

const APPROVALS_TYPO_REDIRECTS: Readonly<Record<string, string>> = {
  approve: "Usage error: `omega fleet approvals approve <id>` is not a subcommand. Use `omega fleet approve <approvalId>` instead.\n",
  reject: "Usage error: `omega fleet approvals reject <id>` is not a subcommand. Use `omega fleet reject <approvalId> --reason <text>` instead.\n",
  deny: "Usage error: `omega fleet approvals deny <id>` is not a subcommand. Use `omega fleet reject <approvalId> --reason <text>` instead.\n"
};

function approvalsTypoRedirect(token: string | undefined): string | undefined {
  return token !== undefined && Object.hasOwn(APPROVALS_TYPO_REDIRECTS, token) ? APPROVALS_TYPO_REDIRECTS[token] : undefined;
}

async function runApprovals(args: readonly string[], io: FleetCommandIo): Promise<number> {
  const [action, ...tail] = args;
  if (action === "list") return runApprovalsList(tail, io);
  const actionRedirect = approvalsTypoRedirect(action);
  if (actionRedirect !== undefined) {
    writeErr(io, actionRedirect);
    return 2;
  }
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "approvals");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--conversation", "--run", "--status", "--state", "--reason", "--edit", "--idempotency-key"]);
  const pos = firstPositional(args, valueFlags);
  if (pos === "list") {
    const idx = args.indexOf(pos);
    const rest = args.filter((_, i) => i !== idx);
    return runApprovalsList(rest, io);
  }
  const posRedirect = approvalsTypoRedirect(pos);
  if (posRedirect !== undefined) {
    writeErr(io, posRedirect);
    return 2;
  }
  if (pos !== undefined) {
    writeErr(
      io,
      `Unknown approvals action "${pos}". Usage: omega fleet approvals [list] [options] — to decide an approval use \`omega fleet approve <approvalId>\` or \`omega fleet reject <approvalId> --reason <text>\`.\n`
    );
    return 2;
  }
  return runApprovalsList(args, io);
}

async function runApprovalsList(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "approvals");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--conversation", "--run", "--status", "--state"]);
  const extraPos = firstPositional(args, valueFlags);
  if (extraPos !== undefined) {
    writeErr(io, `Unexpected argument "${extraPos}" for \`omega fleet approvals list\`.\n`);
    return 2;
  }
  const ctx = resolveContext(args, io);
  const conversationId = flagValue(args, "--conversation") ?? flagValue(args, "--run");
  const status = flagValue(args, "--status");
  const state = flagValue(args, "--state") ?? (status === "decided" || status === "resolved" ? "decided" : undefined);
  const order = surfaceOrder(ctx, undefined, "workspace");
  const result = await trySurfaces(order, async (surface) => {
    if (surface === "studio") {
      return httpRequest(ctx, "GET", "/studio/v1/approvals", { query: compactQuery({ runId: conversationId, status }) });
    }
    return httpRequest(ctx, "GET", "/workspace/approvals", {
      query: compactQuery({ conversationId, ...(state !== undefined ? { state } : { status }) })
    });
  });
  if (!result.ok) return renderHttpError(ctx, result, "list approvals");
  const approvals = extractArray(result.value, ["approvals", "items"]);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(approvals, 2)}\n`);
    return 0;
  }
  if (approvals.length === 0) {
    writeOut(io, "No approvals found.\n");
    return 0;
  }
  const lines = [
    "APPROVAL_ID  RUN  STATUS  TOOL",
    ...approvals.map((a) =>
      [
        firstString(a, ["id", "approvalId"]) ?? "-",
        firstString(a, ["conversationId", "runId"]) ?? "-",
        firstString(a, ["status", "state"]) ?? "pending",
        firstString(a, ["tool", "toolName", "title"]) ?? "-"
      ].join("  ")
    )
  ];
  writeOut(io, `${sanitizeBlock(lines.join("\n"))}\n`);
  return 0;
}

async function runApprove(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "approve");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--reason", "--edit", "--idempotency-key"]);
  const approvalId = firstPositional(args, valueFlags);
  if (approvalId === undefined) {
    writeErr(io, "Usage: omega fleet approve <approvalId> [--reason <text>] [--edit <json>] [options]\n");
    return 2;
  }
  const ctx = resolveContext(args, io);
  const reason = flagValue(args, "--reason");
  const editRaw = flagValue(args, "--edit");
  const idempotencyKey = flagValue(args, "--idempotency-key");
  let editedArgs: JsonRecord | undefined;
  if (editRaw !== undefined) {
    const parsed = parseJsonSafe(editRaw);
    if (!isRecord(parsed)) {
      writeErr(io, "--edit must be a JSON object.\n");
      return 2;
    }
    editedArgs = parsed;
  }
  const order = surfaceOrder(ctx, undefined, "workspace");
  const result = await trySurfaces(order, async (surface) => {
    if (surface === "studio") {
      return httpRequest(ctx, "POST", `/studio/v1/approvals/${seg(approvalId)}/decide`, {
        body: {
          decision: editedArgs !== undefined ? "edit" : "approve",
          ...(reason !== undefined ? { reason } : {}),
          ...(editedArgs !== undefined ? { edits: editedArgs } : {})
        },
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      });
    }
    return httpRequest(ctx, "POST", `/workspace/approvals/${seg(approvalId)}`, {
      body: {
        decision: "approve",
        ...(reason !== undefined ? { reason } : {}),
        ...(editedArgs !== undefined ? { arguments: editedArgs } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      },
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  });
  if (!result.ok) return renderHttpError(ctx, result, `approve ${approvalId}`);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(result.value, 2)}\n`);
    return 0;
  }
  writeOut(io, `${sanitizeBlock(`Approved ${approvalId}`)}\n`);
  return 0;
}

async function runReject(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "reject");
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--reason", "--idempotency-key"]);
  const approvalId = firstPositional(args, valueFlags);
  const reason = flagValue(args, "--reason");
  if (approvalId === undefined || reason === undefined) {
    writeErr(io, "Usage: omega fleet reject <approvalId> --reason <text> [options]\n");
    return 2;
  }
  const ctx = resolveContext(args, io);
  const idempotencyKey = flagValue(args, "--idempotency-key");
  const order = surfaceOrder(ctx, undefined, "workspace");
  const result = await trySurfaces(order, async (surface) => {
    if (surface === "studio") {
      return httpRequest(ctx, "POST", `/studio/v1/approvals/${seg(approvalId)}/decide`, {
        body: { decision: "deny", reason },
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      });
    }
    return httpRequest(ctx, "POST", `/workspace/approvals/${seg(approvalId)}`, {
      body: { decision: "deny", reason, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) },
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  });
  if (!result.ok) return renderHttpError(ctx, result, `reject ${approvalId}`);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(result.value, 2)}\n`);
    return 0;
  }
  writeOut(io, `${sanitizeBlock(`Rejected ${approvalId}: ${reason}`)}\n`);
  return 0;
}

async function runControl(action: "pause" | "resume", args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, action);
    return 0;
  }
  const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--reason", "--idempotency-key"]);
  const target = firstPositional(args, valueFlags);
  if (target === undefined) {
    writeErr(io, `Usage: omega fleet ${action} <agentOrRun> [--run | --process] [--reason <text>] [options]\n`);
    return 2;
  }
  const ctx = resolveContext(args, io);
  const reason = flagValue(args, "--reason");
  const idempotencyKey = flagValue(args, "--idempotency-key");
  const body: JsonRecord = reason !== undefined ? { reason } : {};
  const isRun = hasFlag(args, "--run");
  const isProcess = hasFlag(args, "--process");

  let result: HttpResult;
  if (isProcess) {
    result = await httpRequest(ctx, "POST", `/os/processes/${seg(target)}/${action}`, {
      body,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  } else if (isRun) {
    const order = surfaceOrder(ctx, undefined, "workspace");
    result = await trySurfaces(order, async (surface) => {
      const p = surface === "studio" ? `/studio/v1/runs/${seg(target)}/${action}` : `/workspace/conversations/${seg(target)}/${action}`;
      return httpRequest(ctx, "POST", p, { body, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) });
    });
  } else {
    const order = surfaceOrder(ctx, hasFlag(args, "--workspace") ? "workspace" : undefined, "os");
    result = await trySurfaces(order, async (surface) => {
      if (surface === "os") {
        return httpRequest(ctx, "POST", `/os/agents/${seg(target)}/${action}`, { body, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) });
      }
      if (surface === "workspace") {
        return httpRequest(ctx, "POST", `/workspace/workforce/agents/${seg(target)}/control`, {
          body: { action: action === "resume" ? "start" : "pause", ...body },
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
        });
      }
      return httpRequest(ctx, "POST", `/studio/v1/runs/${seg(target)}/${action}`, { body, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) });
    });
  }

  if (!result.ok) return renderHttpError(ctx, result, `${action} ${target}`);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(result.value, 2)}\n`);
    return 0;
  }
  writeOut(io, `${sanitizeBlock(`${action === "pause" ? "Paused" : "Resumed"} ${target}`)}\n`);
  return 0;
}

async function runTrigger(args: readonly string[], io: FleetCommandIo): Promise<number> {
  const action = args[0];
  if (action === undefined || action === "help" || action === "--help" || action === "-h") {
    printGroupHelp(io, "trigger");
    return action === undefined ? 1 : 0;
  }
  const rest = args.slice(1);
  if (wantsHelp(rest)) {
    printGroupHelp(io, "trigger");
    return 0;
  }
  const ctx = resolveContext(rest, io);

  if (action === "list") {
    const agentId = flagValue(rest, "--agent");
    const res = await httpRequest(ctx, "GET", "/workspace/triggers", { query: compactQuery({ agentId }) });
    if (!res.ok) return renderHttpError(ctx, res, "list triggers");
    const list = extractArray(res.value, ["triggers", "items"]);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(list, 2)}\n`);
      return 0;
    }
    if (list.length === 0) {
      writeOut(io, "No triggers found.\n");
      return 0;
    }
    writeOut(io, `${sanitizeBlock(list.map((t) => `${firstString(t, ["id"]) ?? "-"}  agent=${firstString(t, ["agentId"]) ?? "-"}`).join("\n"))}\n`);
    return 0;
  }

  if (action === "create") {
    const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--name"]);
    const agentId = firstPositional(rest, valueFlags);
    if (agentId === undefined) {
      writeErr(io, "Usage: omega fleet trigger create <agentId> [--name <text>] [options]\n");
      return 2;
    }
    const name = flagValue(rest, "--name");
    const res = await httpRequest(ctx, "POST", "/workspace/triggers", { body: { agentId, ...(name !== undefined ? { name } : {}) } });
    if (!res.ok) return renderHttpError(ctx, res, "create trigger");
    const obj = unwrapObject(res.value, ["trigger", "data"]);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(obj, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Created trigger ${firstString(obj, ["id"]) ?? "-"} for agent ${agentId}`)}\n`);
    return 0;
  }

  if (action === "fire") {
    const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--secret", "--payload", "--payload-file", "--event-id", "--timestamp"]);
    const triggerId = firstPositional(rest, valueFlags);
    const secret = flagValue(rest, "--secret");
    if (triggerId === undefined || secret === undefined) {
      writeErr(io, "Usage: omega fleet trigger fire <triggerId> --secret <secret> [--payload <json> | --payload-file <path>] [options]\n");
      return 2;
    }
    const payloadFile = flagValue(rest, "--payload-file");
    const payloadInline = flagValue(rest, "--payload");
    const readFileFn = io.readFile ?? ((p: string) => readFileSync(p, "utf8"));
    const rawBody = payloadFile !== undefined ? readFileFn(payloadFile) : payloadInline ?? "{}";
    const eventId = flagValue(rest, "--event-id") ?? randomUUID();
    const timestamp = flagValue(rest, "--timestamp") ?? String(Math.floor(Date.now() / 1_000));
    const signature = signWebhookV1Node(secret, timestamp, triggerId, eventId, rawBody);

    const res = await httpRequest(ctx, "POST", `/workspace/triggers/${seg(triggerId)}/events`, {
      rawBody,
      omitAuth: true,
      extraSecrets: [secret],
      headers: {
        "content-type": "application/json",
        "x-omega-event-id": eventId,
        "x-omega-timestamp": timestamp,
        "x-omega-trigger-signature": signature
      }
    });
    if (!res.ok) return renderHttpError(ctx, res, `fire trigger ${triggerId}`, [secret]);
    const obj = unwrapObject(res.value, ["receipt", "data"]);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(obj, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Fired trigger ${triggerId}: receipt=${firstString(obj, ["id", "receiptId"]) ?? "-"} status=${firstString(obj, ["status"]) ?? "accepted"}`)}\n`);
    return 0;
  }

  if (action === "receipts") {
    const triggerId = firstPositional(rest, COMMON_VALUE_FLAGS);
    if (triggerId === undefined) {
      writeErr(io, "Usage: omega fleet trigger receipts <triggerId> [options]\n");
      return 2;
    }
    const res = await httpRequest(ctx, "GET", `/workspace/triggers/${seg(triggerId)}/receipts`);
    if (!res.ok) return renderHttpError(ctx, res, `list receipts for ${triggerId}`);
    const list = extractArray(res.value, ["receipts", "deliveries", "items"]);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(list, 2)}\n`);
      return 0;
    }
    if (list.length === 0) {
      writeOut(io, "No receipts found.\n");
      return 0;
    }
    writeOut(io, `${sanitizeBlock(list.map((r) => `${firstString(r, ["id", "receiptId"]) ?? "-"}  event=${firstString(r, ["eventId"]) ?? "-"}  status=${firstString(r, ["status"]) ?? "-"}`).join("\n"))}\n`);
    return 0;
  }

  if (action === "rotate") {
    const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--grace-seconds"]);
    const triggerId = firstPositional(rest, valueFlags);
    if (triggerId === undefined) {
      writeErr(io, "Usage: omega fleet trigger rotate <triggerId> [--grace-seconds <n>] [options]\n");
      return 2;
    }
    const graceRaw = flagValue(rest, "--grace-seconds");
    const body: JsonRecord = graceRaw !== undefined ? { previousSecretGraceSeconds: Number(graceRaw) } : {};
    const res = await httpRequest(ctx, "POST", `/workspace/triggers/${seg(triggerId)}/rotate`, { body });
    if (!res.ok) return renderHttpError(ctx, res, `rotate trigger ${triggerId}`);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(res.value, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Rotated secret for trigger ${triggerId}`)}\n`);
    return 0;
  }

  if (action === "delete") {
    const triggerId = firstPositional(rest, COMMON_VALUE_FLAGS);
    if (triggerId === undefined) {
      writeErr(io, "Usage: omega fleet trigger delete <triggerId> [options]\n");
      return 2;
    }
    const res = await httpRequest(ctx, "DELETE", `/workspace/triggers/${seg(triggerId)}`);
    if (!res.ok) return renderHttpError(ctx, res, `delete trigger ${triggerId}`);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(res.value, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Deleted trigger ${triggerId}`)}\n`);
    return 0;
  }

  writeErr(io, `Unknown fleet trigger action: ${sanitizeLine(action)}\n`);
  printGroupHelp(io, "trigger");
  return 1;
}

async function runSchedule(args: readonly string[], io: FleetCommandIo): Promise<number> {
  const action = args[0];
  if (action === undefined || action === "help" || action === "--help" || action === "-h") {
    printGroupHelp(io, "schedule");
    return action === undefined ? 1 : 0;
  }
  const rest = args.slice(1);
  if (wantsHelp(rest)) {
    printGroupHelp(io, "schedule");
    return 0;
  }
  const ctx = resolveContext(rest, io);
  const order = surfaceOrder(ctx, undefined, "workspace");

  if (action === "list") {
    const res = await trySurfaces(order, async (surface) =>
      httpRequest(ctx, "GET", surface === "studio" ? "/studio/v1/crons" : "/workspace/schedules")
    );
    if (!res.ok) return renderHttpError(ctx, res, "list schedules");
    const list = extractArray(res.value, ["schedules", "crons", "items"]);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(list, 2)}\n`);
      return 0;
    }
    if (list.length === 0) {
      writeOut(io, "No schedules found.\n");
      return 0;
    }
    writeOut(io, `${sanitizeBlock(list.map((s) => `${firstString(s, ["id"]) ?? "-"}  ${firstString(s, ["title", "prompt"]) ?? "-"}  enabled=${String(s.enabled ?? true)}`).join("\n"))}\n`);
    return 0;
  }

  if (action === "create") {
    const prompt = flagValue(rest, "--prompt");
    const cadence = flagValue(rest, "--cadence");
    if (prompt === undefined || cadence === undefined) {
      writeErr(io, "Usage: omega fleet schedule create --prompt <text> --cadence <cron|interval> [--title <text>] [--agent <id>] [options]\n");
      return 2;
    }
    const title = flagValue(rest, "--title");
    const agentId = flagValue(rest, "--agent");
    const enabled = !hasFlag(rest, "--disabled");
    const idempotencyKey = flagValue(rest, "--idempotency-key") ?? randomUUID();
    const res = await trySurfaces(order, async (surface) => {
      if (surface === "studio") {
        return httpRequest(ctx, "POST", "/studio/v1/crons", {
          body: { schedule: cadence, input: prompt, ...(agentId !== undefined ? { entry: agentId } : {}) },
          idempotencyKey
        });
      }
      return httpRequest(ctx, "POST", "/workspace/schedules", {
        body: { prompt, cadence, enabled, ...(title !== undefined ? { title } : {}), ...(agentId !== undefined ? { agentId } : {}) },
        idempotencyKey
      });
    });
    if (!res.ok) return renderHttpError(ctx, res, "create schedule");
    const obj = unwrapObject(res.value, ["schedule", "cron", "data"]);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(obj, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Created schedule ${firstString(obj, ["id"]) ?? "-"}`)}\n`);
    return 0;
  }

  if (action === "run") {
    const valueFlags = new Set([...COMMON_VALUE_FLAGS, "--idempotency-key"]);
    const scheduleId = firstPositional(rest, valueFlags);
    if (scheduleId === undefined) {
      writeErr(io, "Usage: omega fleet schedule run <scheduleId> [--idempotency-key <key>] [options]\n");
      return 2;
    }
    const idempotencyKey = flagValue(rest, "--idempotency-key") ?? randomUUID();
    const res = await trySurfaces(order, async (surface) =>
      httpRequest(ctx, "POST", surface === "studio" ? `/studio/v1/crons/${seg(scheduleId)}/run` : `/workspace/schedules/${seg(scheduleId)}/run`, {
        body: { idempotencyKey },
        idempotencyKey
      })
    );
    if (!res.ok) return renderHttpError(ctx, res, `run schedule ${scheduleId}`);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(res.value, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Triggered schedule ${scheduleId}`)}\n`);
    return 0;
  }

  if (action === "delete") {
    const scheduleId = firstPositional(rest, COMMON_VALUE_FLAGS);
    if (scheduleId === undefined) {
      writeErr(io, "Usage: omega fleet schedule delete <scheduleId> [options]\n");
      return 2;
    }
    const res = await trySurfaces(order, async (surface) =>
      httpRequest(ctx, "DELETE", surface === "studio" ? `/studio/v1/crons/${seg(scheduleId)}` : `/workspace/schedules/${seg(scheduleId)}`)
    );
    if (!res.ok) return renderHttpError(ctx, res, `delete schedule ${scheduleId}`);
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(res.value, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Deleted schedule ${scheduleId}`)}\n`);
    return 0;
  }

  writeErr(io, `Unknown fleet schedule action: ${sanitizeLine(action)}\n`);
  printGroupHelp(io, "schedule");
  return 1;
}

async function runBudget(args: readonly string[], io: FleetCommandIo): Promise<number> {
  const action = args[0];
  if (action === undefined || action === "help" || action === "--help" || action === "-h") {
    printGroupHelp(io, "budget");
    return action === undefined ? 1 : 0;
  }
  const rest = args.slice(1);
  if (wantsHelp(rest)) {
    printGroupHelp(io, "budget");
    return 0;
  }
  const ctx = resolveContext(rest, io);
  const agentId = flagValue(rest, "--agent");
  const runId = flagValue(rest, "--run");

  if (action === "get") {
    const res = await httpRequest(ctx, "GET", "/workspace/cost-caps", { query: compactQuery({ agentId, runId }) });
    if (!res.ok) return renderHttpError(ctx, res, "get budget");
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(res.value, 2)}\n`);
      return 0;
    }
    const obj = unwrapObject(res.value, ["budget", "costCaps", "data"]);
    const caps = extractArray(obj, ["caps"]);
    const lines = [
      ...(firstString(obj, ["revision"]) ? [`Revision: ${firstString(obj, ["revision"])}`] : []),
      ...caps.map((c) => {
        const capId = firstString(c, ["capId", "id"]) ?? "-";
        const limit = typeof c.limit === "number" ? `$${(c.limit / 1_000_000).toFixed(2)}` : "unset";
        return `  ${capId}: limit=${limit}`;
      })
    ];
    writeOut(io, `${sanitizeBlock(lines.length > 0 ? lines.join("\n") : stringifyTerminalSafeJson(obj, 2))}\n`);
    return 0;
  }

  if (action === "set") {
    const capId = flagValue(rest, "--cap-id");
    const limitMicrosRaw = flagValue(rest, "--limit-micros");
    const dailyUsd = flagValue(rest, "--daily-usd");
    const monthlyUsd = flagValue(rest, "--monthly-usd");
    const perRunUsd = flagValue(rest, "--per-run-usd");
    let expectedRevision = flagValue(rest, "--expected-revision");

    const changes: Array<{ readonly capId: string; readonly limit: number | null }> = [];
    if (capId !== undefined && limitMicrosRaw !== undefined) {
      changes.push({ capId, limit: limitMicrosRaw === "null" ? null : Math.round(Number(limitMicrosRaw)) });
    }
    if (dailyUsd !== undefined || monthlyUsd !== undefined || perRunUsd !== undefined || expectedRevision === undefined) {
      const current = await httpRequest(ctx, "GET", "/workspace/cost-caps", { query: compactQuery({ agentId, runId }) });
      if (current.ok) {
        const curObj = unwrapObject(current.value, ["budget", "costCaps", "data"]);
        if (expectedRevision === undefined) expectedRevision = firstString(curObj, ["revision"]) ?? "";
        const caps = extractArray(curObj, ["caps"]);
        const findCap = (needles: readonly string[], fallback: string): string => {
          for (const c of caps) {
            const hay = `${firstString(c, ["capId", "id"]) ?? ""} ${firstString(c, ["label", "scope"]) ?? ""}`.toLowerCase();
            if (needles.some((n) => hay.includes(n))) return firstString(c, ["capId", "id"]) ?? fallback;
          }
          return fallback;
        };
        if (dailyUsd !== undefined) changes.push({ capId: findCap(["daily", "day"], "daily"), limit: dailyUsd === "null" ? null : Math.round(Number(dailyUsd) * 1_000_000) });
        if (monthlyUsd !== undefined) changes.push({ capId: findCap(["monthly", "month"], "monthly"), limit: monthlyUsd === "null" ? null : Math.round(Number(monthlyUsd) * 1_000_000) });
        if (perRunUsd !== undefined) changes.push({ capId: findCap(["run", "per_run", "per-run"], "per_run"), limit: perRunUsd === "null" ? null : Math.round(Number(perRunUsd) * 1_000_000) });
      }
    }

    if (changes.length === 0) {
      writeErr(io, "Usage: omega fleet budget set (--daily-usd <n> | --monthly-usd <n> | --per-run-usd <n> | --cap-id <id> --limit-micros <n|null>) [options]\n");
      return 2;
    }

    const res = await httpRequest(ctx, "PATCH", "/workspace/cost-caps", {
      body: {
        schema: "omega-ee/cost-caps-patch/v1",
        selection: { agentId: agentId ?? null, runId: runId ?? null },
        expectedRevision: expectedRevision ?? "",
        changes
      }
    });
    if (!res.ok) return renderHttpError(ctx, res, "update budget");
    if (ctx.json) {
      writeOut(io, `${stringifyTerminalSafeJson(res.value, 2)}\n`);
      return 0;
    }
    writeOut(io, `${sanitizeBlock(`Updated ${changes.length} cost cap(s).`)}\n`);
    return 0;
  }

  writeErr(io, `Unknown fleet budget action: ${sanitizeLine(action)}\n`);
  printGroupHelp(io, "budget");
  return 1;
}

async function runDelete(args: readonly string[], io: FleetCommandIo): Promise<number> {
  if (wantsHelp(args)) {
    printSubcommandHelp(io, "delete");
    return 0;
  }
  const agent = firstPositional(args, COMMON_VALUE_FLAGS);
  if (agent === undefined) {
    writeErr(io, "Usage: omega fleet delete <agent> [options]\n");
    return 2;
  }
  const ctx = resolveContext(args, io);
  const order = surfaceOrder(ctx, hasFlag(args, "--workspace") ? "workspace" : undefined, "os");
  const result = await trySurfaces(order, async (surface) => {
    const p =
      surface === "os"
        ? `/os/agents/${seg(agent)}`
        : surface === "workspace"
          ? `/workspace/workforce/agents/${seg(agent)}`
          : `/studio/v1/assistants/${seg(agent)}`;
    return httpRequest(ctx, "DELETE", p);
  });
  if (!result.ok) return renderHttpError(ctx, result, `delete agent ${agent}`);
  if (ctx.json) {
    writeOut(io, `${stringifyTerminalSafeJson(result.value, 2)}\n`);
    return 0;
  }
  writeOut(io, `${sanitizeBlock(`Deleted fleet agent ${agent}`)}\n`);
  return 0;
}

// ── Help printers ───────────────────────────────────────────────────────────────

function printFleetHelp(io: FleetCommandIo): void {
  const lines = [
    "omega fleet — manage and invoke Omega Fleet agents across Console, Workspace, and Studio",
    "",
    "Commands:",
    ...FLEET_COMMAND_LINES.map((line) => `  ${line}`),
    "",
    "Connection options:",
    "  --url <url>        Base URL (env: OMEGA_CONSOLE_URL or OMEGA_SERVER_URL; default: http://127.0.0.1:8787)",
    "  --api-key <key>    Bearer API key (env: OMEGA_API_KEY or OMEGA_TOKEN)",
    "  --token <key>      Alias for --api-key",
    "  --token-file <p>   Read bearer token from a file",
    "  --mode <mode>      Target mode: auto, console, workspace, or studio (default: auto)",
    "  --json             Print machine-readable JSON output"
  ];
  writeOut(io, `${lines.join("\n")}\n`);
}

function printSubcommandHelp(io: FleetCommandIo, sub: string): void {
  const matching = FLEET_COMMAND_LINES.filter((line) => line.startsWith(`omega fleet ${sub} `) || line === `omega fleet ${sub}`);
  const lines = [
    `omega fleet ${sub}`,
    "",
    ...(matching.length > 0 ? matching.map((l) => `  ${l}`) : [`  omega fleet ${sub} [options]`]),
    "",
    "Every public command: omega help --all"
  ];
  writeOut(io, `${lines.join("\n")}\n`);
}

function printGroupHelp(io: FleetCommandIo, group: string): void {
  const matching = FLEET_COMMAND_LINES.filter((line) => line.startsWith(`omega fleet ${group} `));
  const lines = [
    `omega fleet ${group}`,
    "",
    "Commands:",
    ...matching.map((l) => `  ${l}`),
    "",
    "Every public command: omega help --all"
  ];
  writeOut(io, `${lines.join("\n")}\n`);
}

// ── HTTP, Signing & Arg Helpers ─────────────────────────────────────────────────

const COMMON_VALUE_FLAGS = new Set(["--url", "--api-key", "--token", "--token-file", "--mode"]);

function resolveContext(args: readonly string[], io: FleetCommandIo): FleetContext {
  const env = io.env ?? process.env;
  const rawUrl = flagValue(args, "--url") ?? env.OMEGA_CONSOLE_URL ?? env.OMEGA_SERVER_URL ?? DEFAULT_FLEET_URL;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("invalid protocol");
  } catch {
    throw new Error("Invalid --url: expected an http:// or https:// URL.");
  }
  const url = parsed.toString().replace(/\/+$/, "");

  const tokenFile = flagValue(args, "--token-file");
  let token = flagValue(args, "--api-key") ?? flagValue(args, "--token");
  if (token === undefined && tokenFile !== undefined) {
    const readFileFn = io.readFile ?? ((p: string) => readFileSync(p, "utf8"));
    token = readFileFn(tokenFile).trim();
  }
  if (token === undefined) {
    const envTok = env.OMEGA_API_KEY ?? env.OMEGA_TOKEN;
    if (envTok !== undefined && envTok.trim().length > 0) token = envTok.trim();
  }

  const rawMode = (flagValue(args, "--mode") ?? "auto").trim();
  if (rawMode !== "auto" && rawMode !== "console" && rawMode !== "workspace" && rawMode !== "studio") {
    throw new Error(`Invalid --mode ${rawMode}: expected auto, console, workspace, or studio.`);
  }

  return {
    url,
    ...(token !== undefined && token.length > 0 ? { token } : {}),
    mode: rawMode,
    json: hasFlag(args, "--json"),
    fetchImpl: io.fetch ?? globalThis.fetch,
    io
  };
}

function surfaceOrder(ctx: FleetContext, explicit: FleetSurface | undefined, autoPrimary: "os" | "workspace"): readonly FleetSurface[] {
  if (explicit !== undefined) return [explicit];
  if (ctx.mode === "console") return ["os", "workspace"];
  if (ctx.mode === "workspace") return ["workspace"];
  if (ctx.mode === "studio") return ["studio"];
  return autoPrimary === "os" ? ["os", "workspace", "studio"] : ["workspace", "os", "studio"];
}

async function trySurfaces(
  order: readonly FleetSurface[],
  fn: (surface: FleetSurface) => Promise<HttpResult>
): Promise<HttpResult> {
  let last: HttpResult = { ok: false, status: 404, value: {}, rawText: "" };
  for (let i = 0; i < order.length; i += 1) {
    const res = await fn(order[i]!);
    if (res.ok) return res;
    last = res;
    if (i < order.length - 1 && isFallbackResponse(res)) continue;
    return res;
  }
  return last;
}

async function httpRequest(
  ctx: FleetContext,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  options: {
    readonly query?: Record<string, string>;
    readonly body?: unknown;
    readonly rawBody?: string;
    readonly headers?: Record<string, string>;
    readonly idempotencyKey?: string;
    readonly omitAuth?: boolean;
    readonly extraSecrets?: readonly string[];
  } = {}
): Promise<HttpResult> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(options.headers ?? {})
  };
  if (!options.omitAuth && ctx.token !== undefined && headers.authorization === undefined) {
    headers.authorization = `Bearer ${ctx.token}`;
  }
  if (options.idempotencyKey !== undefined) {
    headers["idempotency-key"] = options.idempotencyKey;
  }
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    if (headers["content-type"] === undefined) headers["content-type"] = "application/json";
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    if (headers["content-type"] === undefined) headers["content-type"] = "application/json";
  }

  const canRetry = method === "GET" || options.idempotencyKey !== undefined;
  const maxRetries = canRetry ? 2 : 0;
  const target = buildUrl(ctx.url, path, options.query);

  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await ctx.fetchImpl(target, {
        method,
        headers,
        redirect: "manual",
        ...(body !== undefined ? { body } : {})
      });
    } catch (err) {
      if (attempt < maxRetries) {
        await sleepMs(50 * Math.pow(2, attempt));
        continue;
      }
      const msg = maskSecrets(err instanceof Error ? err.message : String(err), ctx.token, options.extraSecrets);
      return { ok: false, status: 0, value: { error: { message: msg } }, rawText: msg };
    }

    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return {
        ok: false,
        status: response.status,
        value: { error: { code: "redirect_refused", message: "The server redirected the request; redirects are not followed." } },
        rawText: ""
      };
    }

    const rawText = await safeReadText(response);
    if (response.ok) {
      return { ok: true, status: response.status, value: parseJsonSafe(rawText) ?? {}, rawText };
    }
    if (attempt < maxRetries && RETRYABLE_STATUSES.has(response.status)) {
      await sleepMs(50 * Math.pow(2, attempt));
      continue;
    }
    return { ok: false, status: response.status, value: parseJsonSafe(rawText) ?? {}, rawText };
  }
}

function signWebhookV1Node(
  secret: string,
  timestamp: string,
  triggerId: string,
  eventId: string,
  rawBody: string
): string {
  const keyBuf =
    secret.length > 0 && secret.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(secret)
      ? Buffer.from(secret, "hex")
      : Buffer.from(secret, "utf8");
  const bodyHash = createHash("sha256").update(Buffer.from(rawBody, "utf8")).digest("hex");
  const hmac = createHmac("sha256", keyBuf);
  for (const field of ["signed-webhook-v1", timestamp, triggerId, eventId, bodyHash]) {
    const bytes = Buffer.from(field, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.byteLength, 0);
    hmac.update(len);
    hmac.update(bytes);
  }
  return hmac.digest("hex");
}

function outputRun(ctx: FleetContext, runObj: JsonRecord): number {
  if (ctx.json) {
    writeOut(ioOf(ctx), `${stringifyTerminalSafeJson(runObj, 2)}\n`);
    return 0;
  }
  const id = firstString(runObj, ["id", "runId", "conversationId"]) ?? "-";
  const status = firstString(runObj, ["status", "state"]) ?? "running";
  const output = runObj.output ?? runObj.result;
  const lines = [
    `Run: ${id} (${status})`,
    ...(output !== undefined ? [typeof output === "string" ? output : stringifyTerminalSafeJson(output, 2)] : [])
  ];
  writeOut(ioOf(ctx), `${sanitizeBlock(lines.join("\n"))}\n`);
  return 0;
}

function renderHttpError(ctx: FleetContext, res: HttpResult, action: string, extraSecrets?: readonly string[]): number {
  const obj = isRecord(res.value) ? res.value : {};
  const nested = isRecord(obj.error) ? obj.error : undefined;
  const msg =
    firstString(nested ?? {}, ["message", "detail"]) ??
    firstString(obj, ["message", "detail"]) ??
    (typeof obj.error === "string" ? obj.error : undefined) ??
    (res.rawText.trim().length > 0 ? res.rawText.trim().slice(0, 300) : `HTTP ${res.status}`);
  const masked = maskSecrets(msg, ctx.token, extraSecrets);
  if (ctx.json) {
    writeOut(ioOf(ctx), `${stringifyTerminalSafeJson({ ok: false, status: res.status, action, error: masked }, 2)}\n`);
  } else {
    writeErr(ioOf(ctx), `fleet ${action} failed (HTTP ${res.status}): ${sanitizeLine(masked)}\n`);
  }
  return 1;
}

function maskSecrets(text: string, token?: string, extra?: readonly string[]): string {
  const secrets = [token, ...(extra ?? [])].filter((s): s is string => typeof s === "string" && s.length > 0);
  const variants = new Set<string>();
  for (const s of secrets) {
    variants.add(s);
    try {
      variants.add(encodeURIComponent(s));
    } catch {
      // ignore
    }
    try {
      variants.add(JSON.stringify(s).slice(1, -1));
    } catch {
      // ignore
    }
  }
  let out = text;
  for (const v of [...variants].sort((a, b) => b.length - a.length)) {
    if (v.length > 0 && out.includes(v)) out = out.split(v).join("[redacted]");
  }
  return out;
}

function ioOf(ctx: FleetContext): FleetCommandIo {
  return ctx.io;
}

function writeOut(io: FleetCommandIo, text: string): void {
  (io.stdout ?? process.stdout).write(text);
}

function writeErr(io: FleetCommandIo, text: string): void {
  (io.stderr ?? process.stderr).write(text);
}

function wantsHelp(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function flagValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === name && i + 1 < args.length) return args[i + 1];
    if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
  }
  return undefined;
}

function allFlagValues(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === name && i + 1 < args.length) {
      values.push(args[i + 1]!);
      i += 1;
    } else if (token.startsWith(`${name}=`)) {
      values.push(token.slice(name.length + 1));
    }
  }
  return values;
}

function allPositionals(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      if (eq < 0 && valueFlags.has(token)) i += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

function firstPositional(args: readonly string[], valueFlags: ReadonlySet<string>): string | undefined {
  return allPositionals(args, valueFlags)[0];
}

function buildUrl(base: string, path: string, query?: Record<string, string>): string {
  const full = new URL(base + (path.startsWith("/") ? path : `/${path}`));
  if (query !== undefined) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) full.searchParams.set(k, v);
    }
  }
  return full.toString();
}

function compactQuery(record: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function seg(value: string): string {
  return pathSegment(value);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonSafe(raw: string): unknown {
  if (raw.trim().length === 0) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function unwrapObject(value: unknown, keys: readonly string[]): JsonRecord {
  if (!isRecord(value)) return {};
  for (const k of keys) {
    if (isRecord(value[k])) return value[k] as JsonRecord;
  }
  return value;
}

function extractArray(value: unknown, keys: readonly string[]): JsonRecord[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value)) {
    for (const k of keys) {
      if (Array.isArray(value[k])) return (value[k] as unknown[]).filter(isRecord);
    }
  }
  return [];
}

function firstString(obj: JsonRecord, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function isSettledStatus(status: string): boolean {
  return SETTLED_STATUSES.has(status.toLowerCase());
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeLine(text: string): string {
  return sanitizeExternalTerminalText(text).replace(/[\r\n]+/g, " ");
}

function sanitizeBlock(text: string): string {
  return sanitizeExternalTerminalText(text);
}

const ROUTE_NOT_IN_MANIFEST_CODE = "route_not_in_manifest";

function extractResponseErrorCode(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const nested = isRecord(value.error) ? value.error : undefined;
  return (
    firstString(nested ?? {}, ["code", "reason"]) ??
    firstString(value, ["code", "reason"]) ??
    (typeof value.error === "string" ? value.error : undefined)
  );
}

function isFallbackResponse(res: HttpResult): boolean {
  if (FALLBACK_STATUSES.has(res.status)) return true;
  return res.status === 403 && extractResponseErrorCode(res.value) === ROUTE_NOT_IN_MANIFEST_CODE;
}
