// Omega Agent Harness OS - Phase 8F `omega os ...` operator surface.
//
// One CLI group over the harness-OS daemon control plane from a terminal (`status`, `processes`,
// `promotions`, `connectors`, `channels`). The client verbs are thin,
// honest wrappers over the existing HTTP routes — they never re-implement kernel logic; they resolve
// a target daemon (`--url` / `OMEGA_OS_URL`) + optional Bearer key (`--api-key` / `OMEGA_OS_API_KEY`),
// issue ONE request, and render the response or a typed error (401/403/404/409/422/503 -> a clear
// message + non-zero exit). Every `--help` path is fast and side-effect-free: no daemon connection.

import { sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "./chat/terminal-text-sanitizer.js";

/** A JSON object (loose — the client renders whatever the daemon returns without re-validating it). */
type JsonRecord = Record<string, unknown>;

/** Injection seam for terminal output, environment values, and HTTP requests. */
export interface OsCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  readonly fetch?: typeof fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const DEFAULT_OS_URL = "http://127.0.0.1:8787";
const PROCESS_CONTROL_VERBS = new Set(["pause", "resume", "stop", "kill", "retry"]);
const DEFAULT_MANAGED_OUTPUT_LIMIT = 50;
const MAX_MANAGED_OUTPUT_LIMIT = 200;
const MAX_MANAGED_INLINE_ITEMS = 20;
const MAX_OS_RESPONSE_BYTES = 1024 * 1024;
const MAX_CREDENTIAL_BYTES = 16 * 1024;
const MAX_ERROR_TEXT_LENGTH = 1_000;

/** Resolved request context for a client verb: target daemon + auth. */
interface OsRequestContext {
  readonly url: string;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly io: OsCommandIo;
}

export async function osCommand(args: readonly string[], io: OsCommandIo = {}): Promise<number> {
  const sub = args[0];
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    printOsHelp(io);
    return 0;
  }
  const rest = args.slice(1);
  try {
    if (sub === "serve") {
      return localOsServerCommandUnavailable(io);
    }
    if (sub === "status") {
      if (wantsHelp(rest)) {
        printStatusHelp(io);
        return 0;
      }
      return await osStatus(rest, io);
    }
    if (sub === "processes" || sub === "process" || sub === "ps") {
      return await osProcesses(rest, io);
    }
    if (sub === "promotions" || sub === "promotion") {
      return await osPromotions(rest, io);
    }
    if (sub === "connectors" || sub === "connector") {
      return await osConnectors(rest, io);
    }
    if (sub === "channels" || sub === "channel") {
      return await osChannels(rest, io);
    }
    writeErr(io, `Unknown os subcommand: ${maskEchoedValue(sub)}\n`);
    printOsHelp(io);
    return 1;
  } catch (error) {
    // Unexpected (config/lock/parse) failures render their message honestly with a non-zero exit.
    writeErr(io, `${maskCaughtErrorText(error, terminalSafeSingleLine(error instanceof Error ? error.message : String(error)))}\n`);
    return 1;
  }
}

function localOsServerCommandUnavailable(io: OsCommandIo): number {
  writeErr(io, "omega os serve is not included in the public CLI. It needs a hosted daemon (--url or OMEGA_OS_URL), which is part of the hosted Future AGI product, not included in the open-source packages.\n");
  return 1;
}

// ---------------------------------------------------------------------------------------------------
// status — the plane registration table.
// ---------------------------------------------------------------------------------------------------

async function osStatus(rest: readonly string[], io: OsCommandIo): Promise<number> {
  const ctx = requestContext(rest, io);
  const result = await osGet(ctx, "/os/status");
  if (!result.ok) {
    return renderHttpError(ctx, result, "GET /os/status");
  }
  if (hasFlag(rest, "--json")) {
    writeOut(io, `${stringifyTerminalSafeJson(result.value, 2)}\n`);
    return 0;
  }
  const planes = Array.isArray(result.value.planes) ? (result.value.planes as JsonRecord[]) : [];
  const lines = [
    `Omega OS @ ${displayDaemonUrl(ctx.url)} — ${inlineText(result.value.registeredCount ?? 0)}/${inlineText(result.value.totalPlanes ?? planes.length)} planes wired`,
    ...planes.map((entry) => `  ${entry.registered ? "[wired] " : "[  -  ] "}${inlineText(entry.plane)}`),
    "(\"wired\" = a snapshot supplier is registered for the plane; it does not assert live data.)"
  ];
  writeOut(io, `${sanitizeDaemonTerminalText(lines.join("\n"))}\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------------
// processes — list / inspect / events / lifecycle verbs.
// ---------------------------------------------------------------------------------------------------

async function osProcesses(rest: readonly string[], io: OsCommandIo): Promise<number> {
  const verb = rest[0];
  if (verb === undefined || wantsHelp(rest)) {
    printProcessesHelp(io);
    return verb === undefined && !wantsHelp(rest) ? 1 : 0;
  }
  const ctx = requestContext(rest.slice(1), io);
  if (verb === "list" || verb === "ls") {
    const query = new URLSearchParams();
    for (const [flag, param] of [["--status", "status"], ["--kind", "kind"], ["--parent", "parentId"], ["--limit", "limit"], ["--offset", "offset"]] as const) {
      const value = valueAfter(rest, flag);
      if (value !== undefined) query.set(param, value);
    }
    if (hasFlag(rest, "--stale")) query.set("stale", "true");
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const result = await osGet(ctx, `/os/processes${suffix}`);
    if (!result.ok) return renderHttpError(ctx, result, "GET /os/processes");
    return emit(io, rest, result.value, renderProcessList(result.value));
  }

  const id = positionalId(rest, 1);
  if (verb === "inspect" || verb === "get" || verb === "show") {
    if (!id) return usageError(io, "omega os processes inspect <id>");
    const result = await osGet(requestContext(rest.slice(2), io), `/os/processes/${encodeURIComponent(id)}`);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/processes/${id}`);
    return emit(io, rest, result.value, renderProcessInspect(result.value));
  }
  if (verb === "events") {
    if (!id) return usageError(io, "omega os processes events <id> [--since <seq>] [--limit <n>]");
    const evCtx = requestContext(rest.slice(2), io);
    const query = new URLSearchParams();
    const since = valueAfter(rest, "--since");
    const limit = valueAfter(rest, "--limit");
    if (since !== undefined) query.set("since", since);
    if (limit !== undefined) query.set("limit", limit);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const result = await osGet(evCtx, `/os/processes/${encodeURIComponent(id)}/events${suffix}`);
    if (!result.ok) return renderHttpError(evCtx, result, `GET /os/processes/${id}/events`);
    return emit(io, rest, result.value, renderProcessEvents(result.value));
  }
  if (PROCESS_CONTROL_VERBS.has(verb)) {
    if (!id) return usageError(io, `omega os processes ${verb} <id> [--reason <text>]${verb === "kill" ? " [--category <cat>]" : ""}`);
    const verbCtx = requestContext(rest.slice(2), io);
    const body = cleanRecord({
      reason: valueAfter(rest, "--reason"),
      category: valueAfter(rest, "--category"),
      actor: valueAfter(rest, "--actor")
    });
    const result = await osPost(verbCtx, `/os/processes/${encodeURIComponent(id)}/${verb}`, body);
    if (!result.ok) return renderHttpError(verbCtx, result, `POST /os/processes/${id}/${verb}`);
    return emit(io, rest, result.value, renderProcessControl(verb, result.value));
  }
  writeErr(io, `Unknown os processes verb: ${maskEchoedSpan(verb)}\n`);
  printProcessesHelp(io);
  return 1;
}

// ---------------------------------------------------------------------------------------------------
// promotions — list / verify / inspect / rollback.
// ---------------------------------------------------------------------------------------------------

async function osPromotions(rest: readonly string[], io: OsCommandIo): Promise<number> {
  const verb = rest[0];
  if (verb === undefined || wantsHelp(rest)) {
    printPromotionsHelp(io);
    return verb === undefined && !wantsHelp(rest) ? 1 : 0;
  }
  if (verb === "list" || verb === "ls") {
    const ctx = requestContext(rest.slice(1), io);
    const limit = valueAfter(rest, "--limit");
    const suffix = limit !== undefined ? `?limit=${encodeURIComponent(limit)}` : "";
    const result = await osGet(ctx, `/os/promotions${suffix}`);
    if (!result.ok) return renderHttpError(ctx, result, "GET /os/promotions");
    return emit(io, rest, result.value, renderPromotionList(result.value));
  }
  if (verb === "verify") {
    const ctx = requestContext(rest.slice(1), io);
    const result = await osGet(ctx, "/os/promotions/verify");
    if (!result.ok) return renderHttpError(ctx, result, "GET /os/promotions/verify");
    return emit(io, rest, result.value, renderPromotionVerify(result.value));
  }
  const id = positionalId(rest, 1);
  if (verb === "inspect" || verb === "get" || verb === "show") {
    if (!id) return usageError(io, "omega os promotions inspect <id>");
    const ctx = requestContext(rest.slice(2), io);
    const result = await osGet(ctx, `/os/promotions/${encodeURIComponent(id)}`);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/promotions/${id}`);
    return emit(io, rest, result.value, renderPromotionInspect(result.value));
  }
  if (verb === "rollback") {
    if (!id) return usageError(io, "omega os promotions rollback <id> --reason <text> [--actor <who>]");
    const reason = valueAfter(rest, "--reason");
    if (reason === undefined) return usageError(io, "omega os promotions rollback <id> --reason <text> [--actor <who>]");
    const ctx = requestContext(rest.slice(2), io);
    const body = cleanRecord({ reason, actor: valueAfter(rest, "--actor") });
    const result = await osPost(ctx, `/os/promotions/${encodeURIComponent(id)}/rollback`, body);
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/promotions/${id}/rollback`);
    return emit(io, rest, result.value, [`Rolled back promotion ${inlineText(id)}${reason ? ` (${inlineText(reason)})` : ""}.`]);
  }
  writeErr(io, `Unknown os promotions verb: ${maskEchoedSpan(verb)}\n`);
  printPromotionsHelp(io);
  return 1;
}

// ---------------------------------------------------------------------------------------------------
// managed connectors — inventory plus generic, OAuth, and API-key administration.
// ---------------------------------------------------------------------------------------------------

async function osConnectors(rest: readonly string[], io: OsCommandIo): Promise<number> {
  const verb = rest[0];
  if (verb === undefined || wantsHelp(rest)) {
    printConnectorsHelp(io);
    return verb === undefined && !wantsHelp(rest) ? 1 : 0;
  }
  rejectAuthorityFlags(rest);
  if (verb === "list" || verb === "ls") {
    const limit = managedOutputLimit(rest);
    const ctx = requestContext(rest.slice(1), io);
    const result = await osGet(ctx, "/os/connectors");
    if (!result.ok) return renderHttpError(ctx, result, "GET /os/connectors");
    return emit(io, rest, result.value, renderConnectorList(result.value, ctx.url, limit));
  }

  const id = positionalId(rest, 1);
  if (verb === "show" || verb === "get" || verb === "inspect") {
    if (id === undefined) return usageError(io, "omega os connectors show <id> [--limit <n>]");
    const limit = managedOutputLimit(rest);
    const ctx = requestContext(rest.slice(2), io);
    const route = `/os/connectors/${encodeURIComponent(id)}`;
    const result = await osGet(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/connectors/${id}`);
    return emit(io, rest, result.value, renderConnectorDetail(result.value, ctx.url, id, limit));
  }
  if (verb === "tools") {
    if (id === undefined) return usageError(io, "omega os connectors tools <id> [--limit <n>]");
    const limit = managedOutputLimit(rest);
    const ctx = requestContext(rest.slice(2), io);
    const route = `/os/connectors/${encodeURIComponent(id)}/tools`;
    const result = await osGet(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/connectors/${id}/tools`);
    return emit(io, rest, result.value, renderConnectorTools(result.value, ctx.url, id, limit));
  }
  if (verb === "connect") {
    if (id === undefined) return usageError(io, "omega os connectors connect <id> --agent <agent> [--tool <name> ...]");
    const agent = nonEmptyValueAfter(rest, "--agent");
    if (agent === undefined) return usageError(io, "omega os connectors connect <id> --agent <agent> [--tool <name> ...]");
    const tools = repeatedNonEmptyValuesAfter(rest, "--tool");
    const ctx = requestContext(rest.slice(2), io);
    const route = `/os/connectors/${encodeURIComponent(id)}/connect`;
    const result = await osPost(ctx, route, { agent, ...(tools.length > 0 ? { tools } : {}) });
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/connectors/${id}/connect`);
    return emit(io, rest, result.value, renderConnectorAction("Connected", id, agent, result.value));
  }
  if (verb === "test") {
    if (id === undefined) return usageError(io, "omega os connectors test <id>");
    const ctx = requestContext(rest.slice(2), io);
    const route = `/os/connectors/${encodeURIComponent(id)}/test`;
    const result = await osPost(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/connectors/${id}/test`);
    return emit(io, rest, result.value, renderConnectorTest(id, result.value));
  }
  if (verb === "disconnect") {
    if (id === undefined || nonEmptyValueAfter(rest, "--agent") === undefined || !hasFlag(rest, "--confirm")) {
      return usageError(io, "omega os connectors disconnect <id> --agent <agent> --confirm");
    }
    const agent = nonEmptyValueAfter(rest, "--agent")!;
    const ctx = requestContext(rest.slice(2), io);
    const query = new URLSearchParams({ agent });
    const route = `/os/connectors/${encodeURIComponent(id)}?${query.toString()}`;
    const result = await osDelete(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `DELETE /os/connectors/${id}`);
    return emit(io, rest, result.value, renderConnectorAction("Disconnected", id, agent, result.value));
  }
  if (verb === "oauth") return await osConnectorOAuth(rest.slice(1), io);
  if (verb === "api-key") return await osConnectorApiKey(rest.slice(1), io);
  writeErr(io, `Unknown os connectors verb: ${maskEchoedSpan(verb)}\n`);
  printConnectorsHelp(io);
  return 1;
}

async function osConnectorOAuth(rest: readonly string[], io: OsCommandIo): Promise<number> {
  const verb = rest[0];
  if (verb === undefined || wantsHelp(rest)) {
    printConnectorOAuthHelp(io);
    return verb === undefined && !wantsHelp(rest) ? 1 : 0;
  }
  rejectAuthorityFlags(rest);
  const id = positionalId(rest, 1);
  if (id === undefined) return usageError(io, `omega os connectors oauth ${verb} <id>${verb === "status" ? "" : " --agent <agent>"}`);
  const ctx = requestContext(rest.slice(2), io);
  const base = `/os/connectors/${encodeURIComponent(id)}/oauth`;
  if (verb === "status") {
    const limit = managedOutputLimit(rest);
    const result = await osGet(ctx, base);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/connectors/${id}/oauth`);
    return emit(io, rest, result.value, renderOAuthStatus(id, result.value, limit));
  }
  const agent = nonEmptyValueAfter(rest, "--agent");
  if (verb === "start") {
    if (agent === undefined) return usageError(io, "omega os connectors oauth start <id> --agent <agent>");
    const result = await osPost(ctx, `${base}/start`, { agentId: agent });
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/connectors/${id}/oauth/start`);
    return emit(io, rest, result.value, renderOAuthStart(id, agent, result.value));
  }
  if (verb === "remount") {
    if (agent === undefined) return usageError(io, "omega os connectors oauth remount <id> --agent <agent>");
    const result = await osPost(ctx, `${base}/remount`, { agentId: agent });
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/connectors/${id}/oauth/remount`);
    return emit(io, rest, result.value, [`Remounted OAuth connector ${inlineText(id)} for agent ${inlineText(agent)}.`]);
  }
  if (verb === "disconnect") {
    if (agent === undefined || !hasFlag(rest, "--confirm")) {
      return usageError(io, "omega os connectors oauth disconnect <id> --agent <agent> --confirm");
    }
    const result = await osDelete(ctx, base, { agentId: agent });
    if (!result.ok) return renderHttpError(ctx, result, `DELETE /os/connectors/${id}/oauth`);
    return emit(io, rest, result.value, [`Disconnected OAuth connector ${inlineText(id)} from agent ${inlineText(agent)}.`]);
  }
  writeErr(io, `Unknown os connectors oauth verb: ${maskEchoedSpan(verb)}\n`);
  printConnectorOAuthHelp(io);
  return 1;
}

async function osConnectorApiKey(rest: readonly string[], io: OsCommandIo): Promise<number> {
  const verb = rest[0];
  if (verb === undefined || wantsHelp(rest)) {
    printConnectorApiKeyHelp(io);
    return verb === undefined && !wantsHelp(rest) ? 1 : 0;
  }
  rejectAuthorityFlags(rest);
  const id = positionalId(rest, 1);
  if (id === undefined) return usageError(io, `omega os connectors api-key ${verb} <id>`);
  const ctx = requestContext(rest.slice(2), io);
  const base = `/os/connectors/${encodeURIComponent(id)}/api-key`;
  const agent = nonEmptyValueAfter(rest, "--agent");
  if (verb === "status") {
    const limit = managedOutputLimit(rest);
    const query = agent !== undefined ? `?${new URLSearchParams({ agentId: agent }).toString()}` : "";
    const result = await osGet(ctx, `${base}${query}`);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/connectors/${id}/api-key`);
    return emit(io, rest, result.value, renderApiKeyStatus(id, result.value, limit));
  }
  if (verb === "connect" || verb === "rotate") {
    if (agent === undefined || nonEmptyValueAfter(rest, "--credential-env") === undefined) {
      return usageError(io, `omega os connectors api-key ${verb} <id> --agent <agent> --credential-env <ENV>`);
    }
    rejectCredentialArgvFlags(rest);
    const credential = secretFromEnv(rest, "--credential-env", io, MAX_CREDENTIAL_BYTES);
    const route = `${base}/${verb}`;
    const result = await osPost(ctx, route, { agentId: agent, apiKey: credential }, { redact: [credential] });
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/connectors/${id}/api-key/${verb}`);
    const action = verb === "connect" ? "Connected" : "Rotated";
    return emit(io, rest, result.value, [`${action} API-key connector ${inlineText(id)} for agent ${inlineText(agent)}.`]);
  }
  if (verb === "remount") {
    if (agent === undefined) return usageError(io, "omega os connectors api-key remount <id> --agent <agent>");
    const result = await osPost(ctx, `${base}/remount`, { agentId: agent });
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/connectors/${id}/api-key/remount`);
    return emit(io, rest, result.value, [`Remounted API-key connector ${inlineText(id)} for agent ${inlineText(agent)}.`]);
  }
  if (verb === "disconnect") {
    if (agent === undefined || !hasFlag(rest, "--confirm")) {
      return usageError(io, "omega os connectors api-key disconnect <id> --agent <agent> --confirm");
    }
    const query = new URLSearchParams({ agentId: agent });
    const result = await osDelete(ctx, `${base}?${query.toString()}`);
    if (!result.ok) return renderHttpError(ctx, result, `DELETE /os/connectors/${id}/api-key`);
    return emit(io, rest, result.value, [`Disconnected API-key connector ${inlineText(id)} from agent ${inlineText(agent)}.`]);
  }
  writeErr(io, `Unknown os connectors api-key verb: ${maskEchoedSpan(verb)}\n`);
  printConnectorApiKeyHelp(io);
  return 1;
}

// ---------------------------------------------------------------------------------------------------
// managed channels — bounded reads plus explicit webhook administration.
// ---------------------------------------------------------------------------------------------------

async function osChannels(rest: readonly string[], io: OsCommandIo): Promise<number> {
  const verb = rest[0];
  if (verb === undefined || wantsHelp(rest)) {
    printChannelsHelp(io);
    return verb === undefined && !wantsHelp(rest) ? 1 : 0;
  }
  rejectAuthorityFlags(rest);
  if (verb === "list" || verb === "ls") {
    const limit = managedOutputLimit(rest);
    const ctx = requestContext(rest.slice(1), io);
    const result = await osGet(ctx, "/os/channels");
    if (!result.ok) return renderHttpError(ctx, result, "GET /os/channels");
    return emit(io, rest, result.value, renderChannelList(result.value, ctx.url, limit));
  }

  const channel = positionalId(rest, 1);
  if (verb === "events") {
    if (channel === undefined) return usageError(io, "omega os channels events <channel> [--agent <agent>] [--limit <n>]");
    const limit = managedOutputLimit(rest);
    const query = new URLSearchParams();
    const agent = nonEmptyValueAfter(rest, "--agent");
    if (agent !== undefined) query.set("agentId", agent);
    const suffix = query.toString().length > 0 ? `?${query.toString()}` : "";
    const ctx = requestContext(rest.slice(2), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/events${suffix}`;
    const result = await osGet(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/events`);
    return emit(io, rest, result.value, renderChannelEvents(channel, result.value, ctx.url, limit));
  }
  if (verb === "event") {
    const event = positionalId(rest, 2);
    if (channel === undefined || event === undefined) return usageError(io, "omega os channels event <channel> <event>");
    const ctx = requestContext(rest.slice(3), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/events/${encodeURIComponent(event)}`;
    const result = await osGet(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/events/${event}`);
    return emit(io, rest, result.value, renderChannelEvent(channel, event, result.value));
  }
  if (verb === "subscriptions") {
    if (channel === undefined) return usageError(io, "omega os channels subscriptions <channel> [--limit <n>]");
    const limit = managedOutputLimit(rest);
    const ctx = requestContext(rest.slice(2), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/subscriptions`;
    const result = await osGet(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/subscriptions`);
    return emit(io, rest, result.value, renderChannelSubscriptions(channel, result.value, ctx.url, limit));
  }
  if (verb === "subscription") {
    const subscription = positionalId(rest, 2);
    if (channel === undefined || subscription === undefined) return usageError(io, "omega os channels subscription <channel> <subscription>");
    const ctx = requestContext(rest.slice(3), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/subscriptions/${encodeURIComponent(subscription)}`;
    const result = await osGet(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/subscriptions/${subscription}`);
    return emit(io, rest, result.value, renderChannelSubscription(channel, subscription, result.value));
  }
  if (verb === "deliveries") {
    const event = positionalId(rest, 2);
    if (channel === undefined || event === undefined) return usageError(io, "omega os channels deliveries <channel> <event> [--limit <n>]");
    const limit = managedOutputLimit(rest);
    const ctx = requestContext(rest.slice(3), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/events/${encodeURIComponent(event)}/deliveries`;
    const result = await osGet(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/events/${event}/deliveries`);
    return emit(io, rest, result.value, renderChannelDeliveries(channel, event, result.value, ctx.url, limit));
  }
  if (verb === "schemas") {
    if (channel === undefined) return usageError(io, "omega os channels schemas <channel> [<event-type> <version>] [--limit <n>]");
    const eventType = positionalId(rest, 2);
    const version = eventType !== undefined ? positionalId(rest, 3) : undefined;
    if ((eventType === undefined) !== (version === undefined)) {
      return usageError(io, "omega os channels schemas <channel> [<event-type> <version>] [--limit <n>]");
    }
    const ctx = requestContext(rest.slice(eventType === undefined ? 2 : 4), io);
    const base = `/os/channels/${encodeURIComponent(channel)}/schemas`;
    if (eventType !== undefined && version !== undefined) {
      if (!isPositiveInteger(version)) return usageError(io, "omega os channels schemas <channel> <event-type> <version>");
      const route = `${base}/${encodeURIComponent(eventType)}/${encodeURIComponent(version)}`;
      const result = await osGet(ctx, route);
      if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/schemas/${eventType}/${version}`);
      return emit(io, rest, result.value, renderChannelSchema(channel, eventType, version, result.value));
    }
    const limit = managedOutputLimit(rest);
    const result = await osGet(ctx, base);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/schemas`);
    return emit(io, rest, result.value, renderChannelSchemas(channel, result.value, ctx.url, limit));
  }
  if (verb === "replays") {
    if (channel === undefined) return usageError(io, "omega os channels replays <channel> [<replay>] [--limit <n>]");
    const replay = positionalId(rest, 2);
    const ctx = requestContext(rest.slice(replay === undefined ? 2 : 3), io);
    const base = `/os/channels/${encodeURIComponent(channel)}/replays`;
    if (replay !== undefined) {
      const result = await osGet(ctx, `${base}/${encodeURIComponent(replay)}`);
      if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/replays/${replay}`);
      return emit(io, rest, result.value, renderChannelReplay(channel, replay, result.value));
    }
    const limit = managedOutputLimit(rest);
    const result = await osGet(ctx, base);
    if (!result.ok) return renderHttpError(ctx, result, `GET /os/channels/${channel}/replays`);
    return emit(io, rest, result.value, renderChannelReplays(channel, result.value, ctx.url, limit));
  }
  if (verb === "subscribe") {
    const targetUrl = nonEmptyValueAfter(rest, "--url");
    if (channel === undefined || targetUrl === undefined) {
      return usageError(io, "omega os channels subscribe <channel> --url <https-url> [--description <text>] [--agent <agent>] [--event-type <type> ...] [--signing-secret-env <ENV>]");
    }
    const eventTypes = repeatedNonEmptyValuesAfter(rest, "--event-type");
    const secretEnv = nonEmptyValueAfter(rest, "--signing-secret-env");
    const signingSecret = secretEnv !== undefined
      ? secretFromEnv(rest, "--signing-secret-env", io, MAX_CREDENTIAL_BYTES)
      : undefined;
    const body = cleanRecord({
      url: targetUrl,
      description: nonEmptyValueAfter(rest, "--description"),
      agentId: nonEmptyValueAfter(rest, "--agent"),
      ...(eventTypes.length > 0 ? { eventTypes } : {}),
      signingSecret
    });
    const ctx = requestContext(withoutOption(rest.slice(2), "--url"), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/subscriptions`;
    const result = await osPost(ctx, route, body, { redact: signingSecret !== undefined ? [signingSecret] : [] });
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/channels/${channel}/subscriptions`);
    return emit(io, rest, result.value, renderChannelSubscriptionMutation("Subscribed", channel, result.value));
  }
  if (verb === "rotate-secret") {
    const subscription = positionalId(rest, 2);
    if (channel === undefined || subscription === undefined || nonEmptyValueAfter(rest, "--signing-secret-env") === undefined) {
      return usageError(io, "omega os channels rotate-secret <channel> <subscription> --signing-secret-env <ENV>");
    }
    const signingSecret = secretFromEnv(rest, "--signing-secret-env", io, MAX_CREDENTIAL_BYTES);
    const ctx = requestContext(rest.slice(3), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/subscriptions/${encodeURIComponent(subscription)}/signing-secret`;
    const result = await osPost(ctx, route, { signingSecret }, { redact: [signingSecret] });
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/channels/${channel}/subscriptions/${subscription}/signing-secret`);
    return emit(io, rest, result.value, [`Rotated the signing secret for subscription ${inlineText(subscription)} on channel ${inlineText(channel)}.`]);
  }
  if (verb === "test" || verb === "endpoint-test") {
    const subscription = positionalId(rest, 2);
    if (channel === undefined || subscription === undefined) return usageError(io, "omega os channels test <channel> <subscription>");
    const ctx = requestContext(rest.slice(3), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/subscriptions/${encodeURIComponent(subscription)}/test`;
    const result = await osPost(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/channels/${channel}/subscriptions/${subscription}/test`);
    return emit(io, rest, result.value, renderChannelEndpointTest(channel, subscription, result.value));
  }
  if (verb === "emit") {
    const event = positionalId(rest, 2);
    if (channel === undefined || event === undefined || !hasFlag(rest, "--confirm")) {
      return usageError(io, "omega os channels emit <channel> <event> [--subscription <subscription>] --confirm");
    }
    const subscriptionId = nonEmptyValueAfter(rest, "--subscription") ?? nonEmptyValueAfter(rest, "--subscription-id");
    const ctx = requestContext(rest.slice(3), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/events/${encodeURIComponent(event)}/emit`;
    const result = await osPost(ctx, route, subscriptionId !== undefined ? { subscriptionId } : {});
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/channels/${channel}/events/${event}/emit`);
    return emit(io, rest, result.value, renderChannelEmit(channel, event, result.value));
  }
  if (verb === "redrive") {
    const event = positionalId(rest, 2);
    const delivery = positionalId(rest, 3);
    if (channel === undefined || event === undefined || delivery === undefined || !hasFlag(rest, "--confirm")) {
      return usageError(io, "omega os channels redrive <channel> <event> <delivery> --confirm");
    }
    const ctx = requestContext(rest.slice(4), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/events/${encodeURIComponent(event)}/deliveries/${encodeURIComponent(delivery)}/redrive`;
    const result = await osPost(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `POST /os/channels/${channel}/events/${event}/deliveries/${delivery}/redrive`);
    return emit(io, rest, result.value, renderChannelRedrive(channel, delivery, result.value));
  }
  if (verb === "disable") {
    const subscription = positionalId(rest, 2);
    if (channel === undefined || subscription === undefined || !hasFlag(rest, "--confirm")) {
      return usageError(io, "omega os channels disable <channel> <subscription> --confirm");
    }
    const ctx = requestContext(rest.slice(3), io);
    const route = `/os/channels/${encodeURIComponent(channel)}/subscriptions/${encodeURIComponent(subscription)}`;
    const result = await osDelete(ctx, route);
    if (!result.ok) return renderHttpError(ctx, result, `DELETE /os/channels/${channel}/subscriptions/${subscription}`);
    return emit(io, rest, result.value, [`Disabled subscription ${inlineText(subscription)} on channel ${inlineText(channel)}.`]);
  }
  writeErr(io, `Unknown os channels verb: ${maskEchoedSpan(verb)}\n`);
  printChannelsHelp(io);
  return 1;
}

// ---------------------------------------------------------------------------------------------------
// HTTP client (typed error mapping).
// ---------------------------------------------------------------------------------------------------

type OsHttpResult =
  | { readonly ok: true; readonly value: JsonRecord }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code?: string;
      readonly message: string;
      readonly responseFailure?: boolean;
    };

type OsHttpMethod = "GET" | "POST" | "DELETE";

interface OsSendOptions {
  readonly body?: JsonRecord;
  readonly headers?: Readonly<Record<string, string>>;
  readonly redact?: readonly string[];
}

function requestContext(rest: readonly string[], io: OsCommandIo): OsRequestContext {
  const env = io.env ?? process.env;
  const url = (valueAfter(rest, "--url") ?? valueAfter(rest, "--server") ?? valueAfter(rest, "--server-url") ?? env.OMEGA_OS_URL ?? DEFAULT_OS_URL).replace(/\/+$/, "");
  const apiKey = valueAfter(rest, "--api-key") ?? env.OMEGA_OS_API_KEY;
  return {
    url,
    ...(apiKey !== undefined && apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
    fetchImpl: io.fetch ?? fetch,
    io
  };
}

function authHeaders(ctx: OsRequestContext): Record<string, string> {
  return ctx.apiKey !== undefined ? { authorization: `Bearer ${ctx.apiKey}` } : {};
}

async function osGet(ctx: OsRequestContext, pathname: string): Promise<OsHttpResult> {
  return sendOs(ctx, "GET", pathname);
}

async function osPost(
  ctx: OsRequestContext,
  pathname: string,
  body?: JsonRecord,
  options: Omit<OsSendOptions, "body"> = {}
): Promise<OsHttpResult> {
  return sendOs(ctx, "POST", pathname, { ...options, ...(body !== undefined ? { body } : {}) });
}

async function osDelete(
  ctx: OsRequestContext,
  pathname: string,
  body?: JsonRecord,
  options: Omit<OsSendOptions, "body"> = {}
): Promise<OsHttpResult> {
  return sendOs(ctx, "DELETE", pathname, { ...options, ...(body !== undefined ? { body } : {}) });
}

async function sendOs(
  ctx: OsRequestContext,
  method: OsHttpMethod,
  pathname: string,
  options: OsSendOptions = {}
): Promise<OsHttpResult> {
  const sensitiveValues = [ctx.apiKey, ...(options.redact ?? [])]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  let response: Response;
  try {
    response = await ctx.fetchImpl(`${ctx.url}${pathname}`, {
      method,
      headers: {
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        ...options.headers,
        ...authHeaders(ctx)
      },
      ...(options.body !== undefined ? { body: JSON.stringify(maskServerPostBody(pathname, options.body as JsonObject, sensitiveValues)) } : {})
    });
  } catch (error) {
    const detail = redactText(error instanceof Error ? error.message : String(error), sensitiveValues);
    const mutationNote = method === "GET"
      ? ""
      : " The mutation outcome may be unknown; the request was not retried.";
    return {
      ok: false,
      status: 0,
      message: maskCaughtErrorText(error, `Could not reach the Omega OS daemon at ${displayDaemonUrl(ctx.url)}: ${detail}. Set --url or OMEGA_OS_URL to a hosted daemon.${mutationNote}`)
    };
  }
  const read = await readBoundedResponse(response);
  if (!read.ok) {
    const mutationNote = method === "GET"
      ? ""
      : " The mutation response was not retried because its outcome may be ambiguous.";
    return {
      ok: false,
      status: response.status,
      code: read.code,
      message: `${maskEchoedSpan(read.message)}${mutationNote}`,
      responseFailure: true
    };
  }
  const text = read.text;
  const parsed = text ? safeJson(text) : undefined;
  if (response.ok && text.length > 0 && parsed === undefined) {
    return {
      ok: false,
      status: response.status,
      code: "invalid_json_response",
      message: "The daemon returned malformed JSON.",
      responseFailure: true
    };
  }
  if (!response.ok) {
    const record = isRecord(parsed) ? parsed : undefined;
    return {
      ok: false,
      status: response.status,
      ...(record !== undefined && typeof record.code === "string" ? { code: record.code } : {}),
      message: redactText(
        record !== undefined && typeof record.message === "string" ? record.message : text || `HTTP ${maskEchoedSpan(response.status)}`,
        sensitiveValues
      )
    };
  }
  const value = isRecord(parsed) ? parsed : {};
  return { ok: true, value: redactJsonRecord(value, sensitiveValues) };
}

function renderHttpError(ctx: OsRequestContext, result: Extract<OsHttpResult, { ok: false }>, route: string): number {
  const message = inlineText(result.message, MAX_ERROR_TEXT_LENGTH);
  const detail = result.code !== undefined ? `${inlineText(result.code)}: ${message}` : message;
  const prefix = (() => {
    if (result.responseFailure === true) return `Invalid daemon response (${result.status}) on ${terminalSafeSingleLine(route)}: `;
    switch (result.status) {
      case 0: return "";
      case 401: return "Unauthorized (401): the daemon requires a Bearer API key — pass --api-key <key> or set OMEGA_OS_API_KEY. ";
      case 403: return "Forbidden (403): ";
      case 404: return "Not found (404): ";
      case 409: return "Conflict (409, illegal state transition): ";
      case 422: return "Unprocessable (422): ";
      case 503: return `Unavailable (503): this route is not wired on the daemon at ${displayDaemonUrl(ctx.url)}. `;
      default: return `Request failed (${result.status}) on ${terminalSafeSingleLine(route)}: `;
    }
  })();
  writeErr(ctx.io, `${maskEchoedSpan(prefix)}${maskEchoedSpan(detail)}\n`);
  return 1;
}

type BoundedResponseRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: "response_too_large" | "invalid_utf8_response" | "response_read_failed"; readonly message: string };

async function readBoundedResponse(response: Response): Promise<BoundedResponseRead> {
  const contentLength = response.headers.get("content-length")?.trim();
  if (contentLength !== undefined && /^[0-9]+$/.test(contentLength) && Number(contentLength) > MAX_OS_RESPONSE_BYTES) {
    await cancelResponseBody(response);
    return {
      ok: false,
      code: "response_too_large",
      message: `The daemon response exceeds the ${formatByteLimit(MAX_OS_RESPONSE_BYTES)} limit.`
    };
  }
  if (response.body === null) return { ok: true, text: "" };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_OS_RESPONSE_BYTES) {
        await reader.cancel();
        return {
          ok: false,
          code: "response_too_large",
          message: `The daemon response exceeds the ${formatByteLimit(MAX_OS_RESPONSE_BYTES)} limit.`
        };
      }
      chunks.push(chunk.value);
    }
  } catch {
    return { ok: false, code: "response_read_failed", message: "The daemon response body could not be read." };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, code: "invalid_utf8_response", message: "The daemon response is not valid UTF-8." };
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort cancellation after an advertised oversized response.
  }
}

function formatByteLimit(bytes: number): string {
  return bytes === 1024 * 1024 ? "1 MiB" : `${bytes} bytes`;
}

// ---------------------------------------------------------------------------------------------------
// Renderers (human view; `--json` dumps the raw envelope).
// ---------------------------------------------------------------------------------------------------

function emit(io: OsCommandIo, args: readonly string[], value: JsonRecord, humanLines: readonly string[]): number {
  if (hasFlag(args, "--json")) {
    writeOut(io, `${stringifyTerminalSafeJson(value, 2)}\n`);
    return 0;
  }
  const lines = humanLines.length > 0
    ? humanLines
    : ["Request succeeded. Use --json to inspect the response envelope."];
  writeOut(io, `${sanitizeDaemonTerminalText(lines.join("\n"))}\n`);
  return 0;
}

function renderProcessList(value: JsonRecord): string[] {
  // The list route returns `{ items, total, offset, limit }`; each item is `{ id, status?, kind? }`.
  const items = Array.isArray(value.items) ? (value.items as JsonRecord[]) : undefined;
  if (items === undefined) return [];
  const header = `Processes: ${items.length}${value.total !== undefined ? ` of ${inlineText(value.total)}` : ""}`;
  return [header, ...items.map((p) => `  ${inlineText(p.id)}  ${inlineText(p.status ?? "?")}${p.kind !== undefined ? `  ${inlineText(p.kind)}` : ""}`)];
}

function renderProcessInspect(value: JsonRecord): string[] {
  // The inspect route spreads the inspection at the top level (id/status/kind/parentProcessId/eventCount).
  return [
    `Process ${inlineText(value.id ?? "?")} (${inlineText(value.status ?? "?")})`,
    ...(value.kind !== undefined ? [`  kind:   ${inlineText(value.kind)}`] : []),
    ...(value.parentProcessId !== undefined ? [`  parent: ${inlineText(value.parentProcessId)}`] : []),
    ...(value.eventCount !== undefined ? [`  events: ${inlineText(value.eventCount)}`] : [])
  ];
}

function renderProcessEvents(value: JsonRecord): string[] {
  // The events route returns `{ id, items, nextSince, done }`.
  const items = Array.isArray(value.items) ? (value.items as JsonRecord[]) : undefined;
  if (items === undefined) return [];
  const tail = value.done === false && value.nextSince !== undefined ? ` (more from --since ${inlineText(value.nextSince)})` : "";
  return [`Events: ${items.length}${tail}`, ...items.map((e) => `  #${inlineText(e.seq ?? "?")}  ${inlineText(e.type ?? e.kind ?? "event")}`)];
}

function renderProcessControl(verb: string, value: JsonRecord): string[] {
  const id = inlineText(value.id ?? "?");
  if (verb === "retry") {
    return [`Retried -> new process ${id}${value.retryOf !== undefined ? ` (from ${inlineText(value.retryOf)})` : ""}, status ${inlineText(value.status ?? "?")}.`];
  }
  return [`${verb} ${id} -> status ${inlineText(value.status ?? "?")} (events ${inlineText(value.eventCount ?? "?")}).`];
}

function renderPromotionList(value: JsonRecord): string[] {
  // The list route returns `{ items, total, offset, limit }`; each item is a decision record.
  const items = Array.isArray(value.items) ? (value.items as JsonRecord[]) : undefined;
  if (items === undefined) return [];
  return [`Promotions: ${items.length}${value.total !== undefined ? ` of ${inlineText(value.total)}` : ""}`, ...items.map((p) => `  ${inlineText(p.id)}  ${inlineText(p.decision ?? p.status ?? "?")}`)];
}

function renderPromotionVerify(value: JsonRecord): string[] {
  const valid = value.valid === true;
  return [
    `Promotion ledger: ${valid ? "VALID" : "INVALID"}`,
    ...(!valid && value.reason !== undefined ? [`  reason: ${inlineText(value.reason)}`] : []),
    ...(!valid && value.brokenAtSeq !== undefined ? [`  broken at seq: ${inlineText(value.brokenAtSeq)}`] : [])
  ];
}

function renderPromotionInspect(value: JsonRecord): string[] {
  // The inspect route spreads the decision record at the top level.
  return [
    `Promotion ${inlineText(value.id ?? "?")}`,
    ...(value.decision !== undefined ? [`  decision: ${inlineText(value.decision)}`] : []),
    ...(value.seq !== undefined ? [`  seq:      ${inlineText(value.seq)}`] : []),
    ...(value.rollbackRef !== undefined ? [`  rollback: ${inlineText(value.rollbackRef)}`] : [])
  ];
}

function renderConnectorList(value: JsonRecord, daemonUrl: string, limit: number): string[] {
  const connectors = recordArray(value.connectors);
  if (connectors === undefined) return [`Connectors @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = connectors.slice(0, limit);
  const total = safeInventoryTotal(value.total, connectors.length);
  return [
    inventoryHeader("Connectors", daemonUrl, shown.length, total),
    ...shown.map((connector) => {
      const bindings = recordArray(connector.bindings)?.length;
      return `  ${inlineText(connector.id)}` +
        `${connector.name !== undefined ? `  ${inlineText(connector.name)}` : ""}` +
        `  ${inlineText(connector.status)}  ${inlineText(connector.origin)}` +
        `${connector.auth !== undefined ? `  auth=${inlineText(connector.auth)}` : ""}` +
        `${connector.toolCount !== undefined ? `  tools=${inlineText(connector.toolCount)}` : ""}` +
        `${bindings !== undefined ? `  bindings=${String(bindings)}` : connector.boundAgent !== undefined ? "  bindings=1" : ""}`;
    })
  ];
}

function renderConnectorDetail(value: JsonRecord, daemonUrl: string, requestedId: string, limit: number): string[] {
  const tools = recordArray(value.tools) ?? [];
  const bindings = recordArray(value.bindings) ?? [];
  const tags = scalarArray(value.tags);
  const files = scalarArray(value.files);
  const trail = recordArray(value.buildTrail) ?? [];
  const lines = [
    `Connector ${inlineText(value.id ?? requestedId)} @ ${displayDaemonUrl(daemonUrl)}`,
    ...(value.name !== undefined ? [`  name:        ${inlineText(value.name)}`] : []),
    ...(value.description !== undefined ? [`  description: ${inlineText(value.description, 320)}`] : []),
    ...(value.status !== undefined ? [`  status:      ${inlineText(value.status)}`] : []),
    ...(value.origin !== undefined ? [`  origin:      ${inlineText(value.origin)}`] : []),
    ...(value.auth !== undefined ? [`  auth:        ${inlineText(value.auth)}`] : []),
    ...(value.hosted !== undefined ? [`  hosted:      ${inlineText(value.hosted)}`] : []),
    ...(value.trusted !== undefined ? [`  trusted:     ${inlineText(value.trusted)}`] : []),
    ...(value.toolCount !== undefined ? [`  tool count:  ${inlineText(value.toolCount)}`] : []),
    ...(value.boundAgent !== undefined ? [`  bound agent: ${inlineText(value.boundAgent)}`] : []),
    ...(tags !== undefined ? [`  tags:        ${limitedScalars(tags, Math.min(limit, MAX_MANAGED_INLINE_ITEMS))}`] : []),
    ...renderConnectorBindings(bindings, limit),
    ...renderConnectorToolRows(tools, limit),
    ...(files !== undefined ? [`  files:       ${limitedScalars(files, Math.min(limit, MAX_MANAGED_INLINE_ITEMS))}`] : []),
    ...renderConnectorTrail(trail, limit)
  ];
  return lines;
}

function renderConnectorTools(value: JsonRecord, daemonUrl: string, requestedId: string, limit: number): string[] {
  const tools = recordArray(value.tools);
  if (tools === undefined) return [`Connector tools ${inlineText(requestedId)} @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = tools.slice(0, limit);
  return [
    inventoryHeader(`Connector tools ${inlineText(value.id ?? requestedId)}`, daemonUrl, shown.length, tools.length),
    ...shown.map(renderConnectorTool)
  ];
}

function renderConnectorAction(action: string, connectorId: string, agent: string, value: JsonRecord): string[] {
  return [
    `${action} connector ${inlineText(value.id ?? connectorId)} for agent ${inlineText(agent)}` +
      `${value.status !== undefined ? `; status ${inlineText(value.status)}` : ""}.`
  ];
}

function renderConnectorTest(connectorId: string, value: JsonRecord): string[] {
  const probe = isRecord(value.probe) ? value.probe : undefined;
  const connector = isRecord(value.connector) ? value.connector : undefined;
  if (probe === undefined) return [`Tested connector ${inlineText(connectorId)}; the response omitted probe details.`];
  return [
    `Connector ${inlineText(connector?.id ?? connectorId)} test: ` +
      `${probe.reachable === true ? "reachable" : "unreachable"}` +
      `${probe.toolCount !== undefined ? `, tools=${inlineText(probe.toolCount)}` : ""}` +
      `${probe.checkedAt !== undefined ? `, checked=${inlineText(probe.checkedAt)}` : ""}.`
  ];
}

function renderOAuthStatus(connectorId: string, value: JsonRecord, limit: number): string[] {
  const bindings = recordArray(value.bindings);
  if (bindings === undefined) return [`OAuth connector ${inlineText(connectorId)}: malformed status response.`];
  const shown = bindings.slice(0, limit);
  return [
    `OAuth connector ${inlineText(value.connectorId ?? connectorId)}: configured=${inlineText(value.configured)}, bindings=${shown.length}` +
      `${shown.length < bindings.length ? ` of ${bindings.length}` : ""}`,
    ...shown.map((binding) => {
      const mount = isRecord(binding.mount) ? binding.mount : {};
      const refresh = isRecord(binding.refresh) ? binding.refresh : {};
      return `  ${inlineText(binding.agentId)}  mount=${inlineText(mount.status)}` +
        `${refresh.status !== undefined ? `  refresh=${inlineText(refresh.status)}` : ""}` +
        `${binding.expiresAt !== undefined ? `  expires=${inlineText(binding.expiresAt)}` : ""}`;
    })
  ];
}

function renderOAuthStart(connectorId: string, agent: string, value: JsonRecord): string[] {
  return [
    `Started OAuth authorization for connector ${inlineText(value.connectorId ?? connectorId)} and agent ${inlineText(value.agentId ?? agent)}.`,
    ...(typeof value.authorizeUrl === "string" && value.authorizeUrl.length > 0
      ? [`  authorize: ${inlineText(value.authorizeUrl, 2_000)}`]
      : [])
  ];
}

function renderApiKeyStatus(connectorId: string, value: JsonRecord, limit: number): string[] {
  const bindings = recordArray(value.bindings);
  if (bindings === undefined) return [`API-key connector ${inlineText(connectorId)}: malformed status response.`];
  const shown = bindings.slice(0, limit);
  return [
    `API-key connector ${inlineText(value.connectorId ?? connectorId)}: bindings=${shown.length}` +
      `${shown.length < bindings.length ? ` of ${bindings.length}` : ""}`,
    ...shown.map((binding) => {
      const mount = isRecord(binding.mount) ? binding.mount : {};
      return `  ${inlineText(binding.agentId)}  generation=${inlineText(binding.generation)}` +
        `  mount=${inlineText(mount.status)}` +
        `${binding.updatedAt !== undefined ? `  updated=${inlineText(binding.updatedAt)}` : ""}`;
    })
  ];
}

function renderChannelList(value: JsonRecord, daemonUrl: string, limit: number): string[] {
  const channels = recordArray(value.channels);
  if (channels === undefined) return [`Channels @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = channels.slice(0, limit);
  const total = typeof value.total === "number" && Number.isSafeInteger(value.total) && value.total >= channels.length
    ? value.total
    : channels.length;
  return [
    inventoryHeader("Channels", daemonUrl, shown.length, total),
    ...shown.map((channel) => {
      const subscriptions = isRecord(channel.subscriptions) ? channel.subscriptions : {};
      const deliveries = isRecord(channel.deliveries) ? channel.deliveries : {};
      const declarations = isRecord(channel.declarations) ? channel.declarations : undefined;
      return `  ${inlineText(channel.channelId)}  ${renderChannelScope(channel.scope)}` +
        `  events=${inlineText(channel.events)}` +
        `  subscriptions=${inlineText(subscriptions.active)}/${inlineText(subscriptions.total)}` +
        `  deliveries=${inlineText(deliveries.delivered)}/${inlineText(deliveries.total)}` +
        `  pending=${inlineText(deliveries.pending)}  dead-letter=${inlineText(deliveries.deadLetter)}` +
        `${declarations !== undefined ? `  agents=${inlineText(declarations.activeAgents)}/${inlineText(declarations.total)}` : ""}`;
    })
  ];
}

function renderChannelEvents(channelId: string, value: JsonRecord, daemonUrl: string, limit: number): string[] {
  const items = recordArray(value.items);
  if (items === undefined) return [`Channel events ${inlineText(channelId)} @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = items.slice(0, limit);
  const total = safeInventoryTotal(value.total, items.length);
  return [
    inventoryHeader(`Channel events ${inlineText(value.channelId ?? channelId)}`, daemonUrl, shown.length, total),
    ...shown.map(renderChannelEventRow)
  ];
}

function renderChannelEvent(channelId: string, requestedEvent: string, value: JsonRecord): string[] {
  const event = isRecord(value.event) ? value.event : undefined;
  if (event === undefined) return [`Channel event ${inlineText(channelId)}/${inlineText(requestedEvent)}: malformed response.`];
  return [
    `Channel event ${inlineText(event.id ?? requestedEvent)} on ${inlineText(value.channelId ?? channelId)}`,
    `  seq=${inlineText(event.seq)}  at=${inlineText(event.at)}  agent=${inlineText(event.agentId)}`,
    ...(event.eventId !== undefined ? [`  provider event: ${inlineText(event.eventId)}`] : []),
    ...(event.taskId !== undefined ? [`  task: ${inlineText(event.taskId)}`] : []),
    ...(event.dedupeKey !== undefined ? [`  dedupe key: ${inlineText(event.dedupeKey)}`] : [])
  ];
}

function renderChannelEventRow(event: JsonRecord): string {
  return `  ${inlineText(event.id)}  seq=${inlineText(event.seq)}  ${inlineText(event.at)}` +
    `  agent=${inlineText(event.agentId)}` +
    `${event.eventId !== undefined ? `  event=${inlineText(event.eventId)}` : ""}`;
}

function renderChannelSubscriptions(channelId: string, value: JsonRecord, daemonUrl: string, limit: number): string[] {
  const subscriptions = recordArray(value.subscriptions);
  if (subscriptions === undefined) return [`Channel subscriptions ${inlineText(channelId)} @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = subscriptions.slice(0, limit);
  return [
    inventoryHeader(`Channel subscriptions ${inlineText(value.channelId ?? channelId)}`, daemonUrl, shown.length, subscriptions.length),
    ...shown.map(renderChannelSubscriptionRow)
  ];
}

function renderChannelSubscription(channelId: string, requestedSubscription: string, value: JsonRecord): string[] {
  const subscription = isRecord(value.subscription) ? value.subscription : undefined;
  if (subscription === undefined) {
    return [`Channel subscription ${inlineText(channelId)}/${inlineText(requestedSubscription)}: malformed response.`];
  }
  const eventTypes = scalarArray(subscription.eventTypes);
  const headerNames = scalarArray(subscription.headerNames);
  return [
    `Channel subscription ${inlineText(subscription.id ?? requestedSubscription)} on ${inlineText(value.channelId ?? channelId)}`,
    `  status=${inlineText(subscription.status)}  signing=${subscription.hasSigningSecret === true ? "configured" : "none"}`,
    ...(subscription.agentId !== undefined ? [`  agent: ${inlineText(subscription.agentId)}`] : []),
    ...(eventTypes !== undefined ? [`  event types: ${limitedScalars(eventTypes, MAX_MANAGED_INLINE_ITEMS)}`] : []),
    ...(headerNames !== undefined ? [`  header names: ${limitedScalars(headerNames, MAX_MANAGED_INLINE_ITEMS)}`] : [])
  ];
}

function renderChannelSubscriptionRow(subscription: JsonRecord): string {
  const eventTypes = scalarArray(subscription.eventTypes);
  return `  ${inlineText(subscription.id)}  ${inlineText(subscription.status)}` +
    `${subscription.agentId !== undefined ? `  agent=${inlineText(subscription.agentId)}` : ""}` +
    `${eventTypes !== undefined ? `  event-types=${eventTypes.length}` : ""}` +
    `  signing=${subscription.hasSigningSecret === true ? "yes" : "no"}`;
}

function renderChannelDeliveries(
  channelId: string,
  eventId: string,
  value: JsonRecord,
  daemonUrl: string,
  limit: number
): string[] {
  const deliveries = recordArray(value.deliveries);
  if (deliveries === undefined) return [`Channel deliveries ${inlineText(channelId)}/${inlineText(eventId)} @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = deliveries.slice(0, limit);
  const total = safeInventoryTotal(value.total, deliveries.length);
  return [
    inventoryHeader(`Channel deliveries ${inlineText(value.channelId ?? channelId)}/${inlineText(value.eventKey ?? eventId)}`, daemonUrl, shown.length, total),
    ...shown.map((delivery) => `  ${inlineText(delivery.id)}  ${inlineText(delivery.status)}` +
      `  subscription=${inlineText(delivery.subscriptionId)}  attempts=${inlineText(delivery.attempts)}` +
      `${delivery.nextAttemptAt !== undefined ? `  next=${inlineText(delivery.nextAttemptAt)}` : ""}`)
  ];
}

function renderChannelSchemas(channelId: string, value: JsonRecord, daemonUrl: string, limit: number): string[] {
  const schemas = recordArray(value.items);
  if (schemas === undefined) return [`Channel schemas ${inlineText(channelId)} @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = schemas.slice(0, limit);
  const total = safeInventoryTotal(value.total, schemas.length);
  return [
    inventoryHeader(`Channel schemas ${inlineText(value.channelId ?? channelId)}`, daemonUrl, shown.length, total),
    ...shown.map((schema) => `  ${inlineText(schema.eventType)}  version=${inlineText(schema.version)}` +
      `  digest=${inlineText(schema.digest)}  created=${inlineText(schema.createdAt)}`)
  ];
}

function renderChannelSchema(channelId: string, eventType: string, version: string, value: JsonRecord): string[] {
  const schema = isRecord(value.eventSchema) ? value.eventSchema : undefined;
  if (schema === undefined) return [`Channel schema ${inlineText(channelId)}/${inlineText(eventType)}@${inlineText(version)}: malformed response.`];
  return [
    `Channel schema ${inlineText(schema.eventType ?? eventType)}@${inlineText(schema.version ?? version)} on ${inlineText(value.channelId ?? channelId)}`,
    `  id=${inlineText(schema.id)}  digest=${inlineText(schema.digest)}  created=${inlineText(schema.createdAt)}`,
    ...(schema.dialect !== undefined ? [`  dialect: ${inlineText(schema.dialect)}`] : [])
  ];
}

function renderChannelReplays(channelId: string, value: JsonRecord, daemonUrl: string, limit: number): string[] {
  const replays = recordArray(value.items);
  if (replays === undefined) return [`Channel replays ${inlineText(channelId)} @ ${displayDaemonUrl(daemonUrl)}: malformed response.`];
  const shown = replays.slice(0, limit);
  const total = safeInventoryTotal(value.total, replays.length);
  return [
    inventoryHeader(`Channel replays ${inlineText(value.channelId ?? channelId)}`, daemonUrl, shown.length, total),
    ...shown.map(renderChannelReplayRow)
  ];
}

function renderChannelReplay(channelId: string, requestedReplay: string, value: JsonRecord): string[] {
  const replay = isRecord(value.replay) ? value.replay : undefined;
  if (replay === undefined) return [`Channel replay ${inlineText(channelId)}/${inlineText(requestedReplay)}: malformed response.`];
  return [
    `Channel replay ${inlineText(replay.id ?? requestedReplay)} on ${inlineText(value.channelId ?? channelId)}`,
    `  subscription=${inlineText(replay.subscriptionId)}  selected=${inlineText(replay.selected)}` +
      `  limit=${inlineText(replay.limit)}  truncated=${inlineText(replay.truncated)}`,
    `  range=${inlineText(replay.from)} to ${inlineText(replay.to)}`
  ];
}

function renderChannelReplayRow(replay: JsonRecord): string {
  return `  ${inlineText(replay.id)}  subscription=${inlineText(replay.subscriptionId)}` +
    `  selected=${inlineText(replay.selected)}  ${inlineText(replay.from)} to ${inlineText(replay.to)}`;
}

function renderChannelSubscriptionMutation(action: string, channelId: string, value: JsonRecord): string[] {
  const subscription = isRecord(value.subscription) ? value.subscription : undefined;
  return [
    `${action} ${inlineText(subscription?.id ?? "endpoint")} on channel ${inlineText(value.channelId ?? channelId)}` +
      `${subscription?.status !== undefined ? `; status ${inlineText(subscription.status)}` : ""}.`
  ];
}

function renderChannelEndpointTest(channelId: string, subscriptionId: string, value: JsonRecord): string[] {
  const delivery = isRecord(value.delivery) ? value.delivery : undefined;
  return [
    `Tested subscription ${inlineText(subscriptionId)} on channel ${inlineText(value.channelId ?? channelId)}` +
      `${delivery?.id !== undefined ? `; delivery ${inlineText(delivery.id)}` : ""}` +
      `${delivery?.status !== undefined ? ` is ${inlineText(delivery.status)}` : ""}.`
  ];
}

function renderChannelEmit(channelId: string, eventId: string, value: JsonRecord): string[] {
  const deliveries = recordArray(value.deliveries);
  const counts = isRecord(value.counts) ? value.counts : undefined;
  return [
    `Emitted event ${inlineText(eventId)} on channel ${inlineText(value.channelId ?? channelId)}` +
      `${deliveries !== undefined ? `; deliveries=${deliveries.length}` : ""}` +
      `${counts !== undefined && counts.delivered !== undefined ? `, delivered=${inlineText(counts.delivered)}` : ""}.`
  ];
}

function renderChannelRedrive(channelId: string, deliveryId: string, value: JsonRecord): string[] {
  const delivery = isRecord(value.delivery) ? value.delivery : undefined;
  return [
    `Redrove delivery ${inlineText(delivery?.id ?? deliveryId)} on channel ${inlineText(value.channelId ?? channelId)}` +
      `${delivery?.status !== undefined ? `; status ${inlineText(delivery.status)}` : ""}.`
  ];
}

function renderConnectorBindings(bindings: readonly JsonRecord[], limit: number): string[] {
  if (bindings.length === 0) return [];
  const shown = bindings.slice(0, limit);
  return [
    `  bindings:    ${shown.length}${shown.length < bindings.length ? ` of ${bindings.length}` : ""}`,
    ...shown.map((binding) => {
      const tools = scalarArray(binding.boundTools);
      return `    ${inlineText(binding.agent)}${tools !== undefined ? `  tools=${limitedScalars(tools, Math.min(limit, MAX_MANAGED_INLINE_ITEMS))}` : ""}`;
    })
  ];
}

function renderConnectorToolRows(tools: readonly JsonRecord[], limit: number): string[] {
  if (tools.length === 0) return [];
  const shown = tools.slice(0, limit);
  return [
    `  tools:       ${shown.length}${shown.length < tools.length ? ` of ${tools.length}` : ""}`,
    ...shown.map(renderConnectorTool)
  ];
}

function renderConnectorTool(tool: JsonRecord): string {
  return `    ${inlineText(tool.name)}` +
    `${tool.risk !== undefined ? `  risk=${inlineText(tool.risk)}` : ""}` +
    `${tool.description !== undefined ? `  ${inlineText(tool.description, 240)}` : ""}`;
}

function renderConnectorTrail(trail: readonly JsonRecord[], limit: number): string[] {
  if (trail.length === 0) return [];
  const shown = trail.slice(0, limit);
  return [
    `  build trail: ${shown.length}${shown.length < trail.length ? ` of ${trail.length}` : ""}`,
    ...shown.map((entry) => `    ${inlineText(entry.status)}  ${inlineText(entry.at)}`)
  ];
}

function renderChannelScope(value: unknown): string {
  if (!isRecord(value)) return "scope=?";
  if (value.kind === "tenant") {
    return `tenant=${inlineText(value.accountId)}` +
      `${value.orgId !== undefined ? `/org=${inlineText(value.orgId)}` : ""}` +
      `${value.workspaceId !== undefined ? `/workspace=${inlineText(value.workspaceId)}` : ""}`;
  }
  if (value.kind === "deployment") return `deployment=${inlineText(value.deploymentId)}`;
  return `scope=${inlineText(value.kind)}`;
}

function inventoryHeader(label: string, daemonUrl: string, shown: number, total: number): string {
  return `${label} @ ${displayDaemonUrl(daemonUrl)}: ${shown}${shown < total ? ` of ${total} (use --limit up to ${MAX_MANAGED_OUTPUT_LIMIT})` : ""}`;
}

function safeInventoryTotal(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= fallback ? value : fallback;
}

function recordArray(value: unknown): JsonRecord[] | undefined {
  return Array.isArray(value) && value.every(isRecord) ? value : undefined;
}

function scalarArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) && value.every(isScalar) ? value : undefined;
}

function isScalar(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function limitedScalars(values: readonly unknown[], limit: number): string {
  const shown = values.slice(0, limit).map((value) => inlineText(value)).join(", ");
  return shown + (values.length > limit ? `, ... (${values.length - limit} more)` : "");
}

function inlineText(value: unknown, maxLength = 160): string {
  const raw = isScalar(value) ? displayText(String(value ?? "?"), { keepTab: true, keepNewline: true }) : "?"; // NORMALISED (controls, zero-width, bidi deleted; a value split by a kept tab or newline masked whole) and masked whole BEFORE sanitizing, whitespace collapse and the cut (r5 R1/R2)
  const oneLine = maskForDisplay(terminalSafeSingleLine(raw)) || "?"; // os-command.ts:1247 turns tabs and newlines into spaces, which can make a registered value that holds a space whole: masked again (r8 P2-2, as REL did)
  return oneLine.length <= maxLength ? oneLine : displayText(oneLine, { max: maxLength - 3, suffix: "..." }); // os-command.ts:1248: displayText masks whole before its cut and drops a trailing registered start
}

function sanitizeDaemonTerminalText(value: string): string {
  return sanitizeExternalTerminalText(value).replace(/\t/gu, " ");
}

function terminalSafeSingleLine(value: string): string {
  return sanitizeDaemonTerminalText(value).replace(/\s+/gu, " ").trim();
}

// ---------------------------------------------------------------------------------------------------
// arg + io helpers.
// ---------------------------------------------------------------------------------------------------

function wantsHelp(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h") || args[0] === "help";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function nonEmptyValueAfter(args: readonly string[], flag: string): string | undefined {
  const value = valueAfter(args, flag);
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}

function repeatedValuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== flag) continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
    values.push(value);
    index += 1;
  }
  return values;
}

function repeatedNonEmptyValuesAfter(args: readonly string[], flag: string): string[] {
  const values = repeatedValuesAfter(args, flag);
  if (values.some((value) => value.trim().length === 0)) throw new Error(`${flag} requires a non-empty value.`);
  return values;
}

function withoutOption(args: readonly string[], flag: string): string[] {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) {
      index += 1;
      continue;
    }
    filtered.push(args[index]!);
  }
  return filtered;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

 function managedOutputLimit(args: readonly string[]): number {
  const raw = valueAfter(args, "--limit");
  if (raw === undefined) {
    if (hasFlag(args, "--limit")) throw new Error("--limit requires a value.");
    return DEFAULT_MANAGED_OUTPUT_LIMIT;
  }
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error("--limit must be a positive integer.");
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_MANAGED_OUTPUT_LIMIT) {
    throw new Error(`--limit must be a positive integer no greater than ${MAX_MANAGED_OUTPUT_LIMIT}.`);
  }
  return parsed;
}

function isPositiveInteger(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
}

function positionalId(args: readonly string[], index: number): string | undefined {
  const value = args[index];
  return value !== undefined && value.trim().length > 0 && !value.startsWith("--") ? value : undefined;
}

function rejectAuthorityFlags(args: readonly string[]): void {
  const forbidden = ["--accountId", "--orgId", "--account-id", "--org-id"];
  if (args.some((arg) => forbidden.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
    throw new Error("--accountId and --orgId are not accepted; account authority is derived from authentication.");
  }
}

function rejectCredentialArgvFlags(args: readonly string[]): void {
  const forbidden = ["--credential", "--credential-value", "--api-key-value"];
  if (args.some((arg) => forbidden.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
    throw new Error("Connector credentials must be supplied only through --credential-env <ENV>.");
  }
}

function secretFromEnv(
  args: readonly string[],
  flag: string,
  io: OsCommandIo,
  maxBytes: number
): string {
  const envName = nonEmptyValueAfter(args, flag);
  if (envName === undefined) throw new Error(`${flag} requires an environment variable name.`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
    throw new Error(`${flag} must name a valid environment variable.`);
  }
  const value = (io.env ?? process.env)[envName];
  if (value === undefined || value.length === 0) {
    throw new Error(`Environment variable ${terminalSafeSingleLine(environmentVariableNameForMessage(envName))} is required by ${flag}.`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`The credential in ${terminalSafeSingleLine(environmentVariableNameForMessage(envName))} exceeds the ${formatCredentialLimit(maxBytes)} limit.`);
  }
  return value;
}

function formatCredentialLimit(bytes: number): string {
  return bytes === 16 * 1024 ? "16 KiB" : `${bytes} byte`;
}

function displayDaemonUrl(value: string): string {
  let display = value;
  try {
    const parsed = new URL(value);
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      parsed.username = "";
      parsed.password = "";
      const redacted = parsed.toString();
      display = value.endsWith("/") ? redacted : redacted.replace(/\/$/, "");
    }
  } catch {
    // The request layer will report malformed URLs; the display path still must be terminal-safe.
  }
  return terminalSafeSingleLine(display) || "?";
}

function cleanRecord(value: Record<string, unknown>): JsonRecord {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as JsonRecord;
}

function redactText(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret.length > 0) redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

function redactJsonRecord(value: JsonRecord, secrets: readonly string[]): JsonRecord {
  if (secrets.length === 0) return value;
  return redactJsonValue(value, secrets) as JsonRecord;
}

function redactJsonValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactJsonValue(entry, secrets));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactJsonValue(entry, secrets)]));
  }
  return value;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

function usageError(io: OsCommandIo, usage: string): number {
  writeErr(io, `Usage: ${maskEchoedSpan(usage)}\n`);
  return 1;
}

function writeOut(io: OsCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

function writeErr(io: OsCommandIo, value: string): void {
  (io.stderr ?? process.stderr).write(value);
}

// ---------------------------------------------------------------------------------------------------
// help (fast, connection-free).
// ---------------------------------------------------------------------------------------------------

function printOsHelp(io: OsCommandIo): void {
  writeOut(io, `Omega OS — operate a hosted harness-OS daemon.

Usage:
  omega os status [--url <url>] [--api-key <key>] [--json]
  omega os processes <list|inspect|events|pause|resume|stop|kill|retry> ...
  omega os promotions <list|verify|inspect|rollback> ...
  omega os connectors <list|show|tools|connect|test|disconnect|oauth|api-key> ...
  omega os channels <list|events|event|subscriptions|subscription|deliveries|schemas|replays|subscribe|rotate-secret|test|emit|redrive|disable> ...

Target (client verbs): --url <url> (env OMEGA_OS_URL, default ${DEFAULT_OS_URL}),
                       --api-key <key> (env OMEGA_OS_API_KEY). Add --json for the raw envelope.

Run \`omega os <group> --help\` for a group's verbs.
`);
}
function printStatusHelp(io: OsCommandIo): void {
  writeOut(io, `Usage: omega os status [--url <url>] [--api-key <key>] [--json]

Fetch GET /os/status and print the plane registration table (which planes are wired).
`);
}

function printProcessesHelp(io: OsCommandIo): void {
  writeOut(io, `Usage:
  omega os processes list [--status <s>] [--kind <k>] [--parent <id>] [--stale] [--limit <n>] [--offset <n>]
  omega os processes inspect <id>
  omega os processes events <id> [--since <seq>] [--limit <n>]
  omega os processes pause|resume|stop|kill|retry <id> [--reason <text>] [--actor <who>] [--category <cat>]

Target: --url <url> (env OMEGA_OS_URL), --api-key <key> (env OMEGA_OS_API_KEY). Add --json for raw output.
`);
}

function printPromotionsHelp(io: OsCommandIo): void {
  writeOut(io, `Usage:
  omega os promotions list [--limit <n>]
  omega os promotions verify
  omega os promotions inspect <id>
  omega os promotions rollback <id> --reason <text> [--actor <who>]

Target: --url <url> (env OMEGA_OS_URL), --api-key <key> (env OMEGA_OS_API_KEY). Add --json for raw output.
`);
}

function printConnectorsHelp(io: OsCommandIo): void {
  writeOut(io, `Usage:
  omega os connectors list [--limit <n>]
  omega os connectors show <id> [--limit <n>]
  omega os connectors tools <id> [--limit <n>]
  omega os connectors connect <id> --agent <agent> [--tool <name> ...]
  omega os connectors test <id>
  omega os connectors disconnect <id> --agent <agent> --confirm
  omega os connectors oauth <status|start|remount|disconnect> ...
  omega os connectors api-key <status|connect|rotate|remount|disconnect> ...

--limit bounds human rows (default ${DEFAULT_MANAGED_OUTPUT_LIMIT}, max ${MAX_MANAGED_OUTPUT_LIMIT}); --json emits the API envelope.
Disconnects require --confirm. Connector API-key credentials are accepted only through --credential-env <ENV> and are never printed.
Target: --url <url> (env OMEGA_OS_URL), --api-key <key> (env OMEGA_OS_API_KEY).
`);
}

function printConnectorOAuthHelp(io: OsCommandIo): void {
  writeOut(io, `Usage:
  omega os connectors oauth status <id> [--limit <n>]
  omega os connectors oauth start <id> --agent <agent>
  omega os connectors oauth remount <id> --agent <agent>
  omega os connectors oauth disconnect <id> --agent <agent> --confirm

Target: --url <url> (env OMEGA_OS_URL), --api-key <key> (env OMEGA_OS_API_KEY). Add --json for the API envelope.
`);
}

function printConnectorApiKeyHelp(io: OsCommandIo): void {
  writeOut(io, `Usage:
  omega os connectors api-key status <id> [--agent <agent>] [--limit <n>]
  omega os connectors api-key connect <id> --agent <agent> --credential-env <ENV>
  omega os connectors api-key rotate <id> --agent <agent> --credential-env <ENV>
  omega os connectors api-key remount <id> --agent <agent>
  omega os connectors api-key disconnect <id> --agent <agent> --confirm

Credentials are read once from the named environment variable, limited to 16 KiB, and never printed. Disconnect requires --confirm.
Target: --url <url> (env OMEGA_OS_URL), --api-key <key> (env OMEGA_OS_API_KEY). Add --json for the API envelope.
`);
}

function printChannelsHelp(io: OsCommandIo): void {
  writeOut(io, `Usage:
  omega os channels list [--limit <n>]
  omega os channels events <channel> [--agent <agent>] [--limit <n>]
  omega os channels event <channel> <event>
  omega os channels subscriptions <channel> [--limit <n>]
  omega os channels subscription <channel> <subscription>
  omega os channels deliveries <channel> <event> [--limit <n>]
  omega os channels schemas <channel> [<event-type> <version>] [--limit <n>]
  omega os channels replays <channel> [<replay>] [--limit <n>]
  omega os channels subscribe <channel> --url <https-url> [--description <text>] [--agent <agent>] [--event-type <type> ...] [--signing-secret-env <ENV>]
  omega os channels rotate-secret <channel> <subscription> --signing-secret-env <ENV>
  omega os channels test <channel> <subscription>
  omega os channels emit <channel> <event> [--subscription <subscription>] --confirm
  omega os channels redrive <channel> <event> <delivery> --confirm
  omega os channels disable <channel> <subscription> --confirm

--limit bounds human rows (default ${DEFAULT_MANAGED_OUTPUT_LIMIT}, max ${MAX_MANAGED_OUTPUT_LIMIT}); --json emits the API envelope, including event payloads.
Signing secrets are accepted only through environment variables. Disable, emit, and redrive require --confirm.
Target: --url <url> (env OMEGA_OS_URL), --api-key <key> (env OMEGA_OS_API_KEY).
For subscribe, --url names the webhook endpoint; use --server <daemon-url> or OMEGA_OS_URL for the daemon.
`);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage, maskCaughtErrorText, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { JsonObject } from "@omega/core";
import { maskServerPostBody } from "./omega-server-client.js";
import { displayText, maskForDisplay } from "./display-cut.js";
