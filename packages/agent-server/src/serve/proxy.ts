// Forwarding one request to the Studio server inside this process: one concern. The Studio server binds
// loopback only and checks that the Host names it, so the front server (which may bind any address) hands
// each admitted request on with the Host rewritten, the Origin removed (the front already decided it) and
// the client's Authorization replaced by the Studio server's own token (or dropped).
// Bodies and responses are piped, never buffered, so event streams flow frame by frame; a client that goes
// away ends the upstream request, which ends a stream's subscription inside Studio.

import { STUDIO_TRUSTED_RUN_BODY_HEADER } from "@omega/studio";
import { PRESET_DECISION_HEADER, type ServePresetDecider } from "./preset-decision.js";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { serveAuthUsers } from "./auth-user.js";
import { ASK_PRINCIPAL_HEADER, serveAskPrincipals } from "./ask-principal.js";

/** Original keys for requests whose authenticated user key the front scoped. Never forwarded. */
export const originalIdempotencyKeys = new WeakMap<IncomingMessage, string>();

export interface ServeUpstream {
  readonly host: string;
  readonly port: number;
  /** Request-local route override, leaving the incoming request URL unchanged. */
  readonly path?: string;
  /** Decides the assistant a Studio run start uses (preset-decision.ts); every serve mount that starts a run sends what it answers. */
  readonly presetDecision?: ServePresetDecider;
}

/** Headers that describe one connection, not the message; never forwarded in either direction. */
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"
]);

export interface ForwardOptions {
  readonly upstream: ServeUpstream;
  /** The Authorization header Studio gets in place of the client's (null: none). */
  readonly authorization: string | null;
  /** The authenticated principal's bounded receipt actor, never a client-provided header. */
  readonly actor?: string;
  /** JSON of the decision's stamped thread metadata, never a client-provided header. */
  readonly threadStamp?: string;
  /** The runs a thread command was authorized on (JSON in x-omega-command-runs, never a client-provided header): Studio takes the command on one of them only. */
  readonly commandRuns?: readonly string[];
  /** The decision allowed a thread run to create its thread, never a client-provided header. */
  readonly threadCreate?: boolean;
  /** The entry the decision allowed a preset move to ("" for none), not a client-provided header. */
  readonly presetMove?: string;
  /** Whether the decisions on the preset a default-preset request names allowed it (true) or not (false); not a client-provided header. */
  readonly presetTarget?: boolean;
  /** The front's decision on the assistant each run this request starts uses (`x-omega-preset-decision`); not a client-provided header. */
  readonly presetDecision?: string;
  /** The front's thread-read decision for a run start that names a checkpoint: `allowed`, or the refusal's status. */
  readonly checkpointRead?: "allowed" | 403 | 404;
  /** JSON of the decision's thread-list scope, never a client-provided header. */
  readonly threadScope?: string;
  /** JSON of the scope a thread run's decision gives the tracing project it names, never a client-provided header. */
  readonly projectScope?: string;
  /** Headers added to the response (an allowed origin's CORS headers). */
  readonly responseHeaders?: Readonly<Record<string, string>>;
  /** The request body already read in full (a batch resolve authorized per interrupt); otherwise the request is piped. */
  readonly body?: Buffer;
  /** Keep a serialized buffered mutation running until its upstream response completes. */
  readonly finishOnDisconnect?: boolean;
  /** A run that creates its thread: a client that leaves ends the upstream request only once this settles (the thread
   *  exists, or the run's answer ended), so the run's create lock is never released over undecided storage. */
  readonly finishUntil?: Promise<void>;
  /** Called when the upstream cannot be reached, before anything was written to the client. */
  readonly onUnavailable: (res: ServerResponse, error: Error) => void;
  /** Called with the upstream status and headers before they are written to the caller. */
  readonly onResponse?: (status: number, headers: IncomingHttpHeaders) => void;
  /** The upstream method in place of the request's (a translating mount); default the request's own. */
  readonly method?: string;
  /** Request header overrides after the usual filtering: a string sets one, null removes it. */
  readonly headers?: Readonly<Record<string, string | null>>;
  /**
   * Takes over the answer: the mount writes the caller's response itself (a translating mount reads and reshapes it).
   * The forward settles once the returned promise does.
   */
  readonly onAnswer?: (answer: IncomingMessage) => Promise<void>;
}

export function forwardRequest(req: IncomingMessage, res: ServerResponse, options: ForwardOptions): Promise<void> {
  return new Promise((resolve) => {
    const upstreamHost = options.upstream.host.includes(":") ? `[${options.upstream.host}]` : options.upstream.host;
    const actor = Object.hasOwn(options, "actor") ? options.actor : undefined;
    const threadStamp = Object.hasOwn(options, "threadStamp") ? options.threadStamp : undefined;
    const threadScope = Object.hasOwn(options, "threadScope") ? options.threadScope : undefined;
    const projectScope = Object.hasOwn(options, "projectScope") ? options.projectScope : undefined;
    const commandRuns = Object.hasOwn(options, "commandRuns") ? options.commandRuns : undefined;
    const path = Object.hasOwn(options.upstream, "path") ? options.upstream.path : undefined;
    const method = Object.hasOwn(options, "method") ? options.method : undefined;
    const overrides = Object.hasOwn(options, "headers") ? options.headers : undefined;
    const onAnswer = Object.hasOwn(options, "onAnswer") ? options.onAnswer : undefined;
    const outgoing = requestHeaders(req.headers);
    for (const [name, value] of Object.entries(overrides ?? {})) {
      if (value === null) delete outgoing[name];
      else outgoing[name] = value;
    }
    const upstream = httpRequest({
      host: options.upstream.host,
      port: options.upstream.port,
      method: method ?? req.method,
      path: path ?? req.url ?? "/",
      headers: {
        ...outgoing, host: `${upstreamHost}:${options.upstream.port}`,
        ...(options.authorization === null ? {} : { authorization: options.authorization }),
        ...(originalIdempotencyKeys.get(req)?.startsWith("p.v1.") === false ? { "x-omega-serve-scoped-key": "1" } : {}),
        ...(actor === undefined ? {} : { "x-omega-actor": actor }),
        // The front's verified user, only beside Studio's own token (auth-user.ts); a client's copy never passes.
        ...(options.authorization !== null && serveAuthUsers.has(req) ? { "x-omega-auth-user": serveAuthUsers.get(req)! } : {}),
        ...(options.authorization !== null && serveAskPrincipals.has(req) ? { [ASK_PRINCIPAL_HEADER]: serveAskPrincipals.get(req)! } : {}),
        ...(threadStamp === undefined ? {} : { "x-omega-thread-stamp": threadStamp }),
        ...(projectScope === undefined ? {} : { "x-omega-project-scope": projectScope }),
        ...(threadScope === undefined ? {} : { "x-omega-thread-scope": threadScope }),
        ...(commandRuns === undefined ? {} : { "x-omega-command-runs": JSON.stringify(commandRuns) }),
        ...(Object.hasOwn(options, "threadCreate") && options.threadCreate === true ? { "x-omega-thread-create": "1" } : {}),
        ...(Object.hasOwn(options, "presetMove") && options.presetMove !== undefined ? { "x-omega-preset-move": options.presetMove } : {}),
        ...(Object.hasOwn(options, "presetTarget") && typeof options.presetTarget === "boolean" ? { "x-omega-preset-target": options.presetTarget ? "1" : "0" } : {}),
        ...(Object.hasOwn(options, "presetDecision") && typeof options.presetDecision === "string" ? { [PRESET_DECISION_HEADER]: options.presetDecision } : {}),
        ...(Object.hasOwn(options, "checkpointRead") && options.checkpointRead !== undefined ? { "x-omega-checkpoint-read": options.checkpointRead === "allowed" ? "1" : String(options.checkpointRead) } : {})
      }
    });
    const finishOnDisconnect = Object.hasOwn(options, "finishOnDisconnect") && options.finishOnDisconnect === true && options.body !== undefined;
    const finishUntil = Object.hasOwn(options, "finishUntil") ? options.finishUntil : undefined;
    let answerStream: IncomingMessage | undefined;
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    upstream.on("response", (answer) => {
      const headers: OutgoingHttpHeaders = { ...responseHeaders(answer.headers), ...(options.responseHeaders ?? {}) };
      answerStream = answer;
      if (Object.hasOwn(options, "onResponse")) options.onResponse?.(answer.statusCode ?? 502, answer.headers);
      if (onAnswer !== undefined) {
        if (res.destroyed) { answer.resume(); done(); return; }
        void onAnswer(answer).catch(() => { if (!res.headersSent) res.destroy(); }).finally(done);
        return;
      }
      if (res.destroyed) answer.resume();
      else {
        // The head goes out now, not with the first body chunk: a run start that sent `Prefer: respond-early` gets Studio's
        // head (the run's ids) while the run goes on, before a body that comes when the run stops.
        res.writeHead(answer.statusCode ?? 502, headers);
        res.flushHeaders();
        answer.pipe(res);
      }
      answer.on("end", () => {
        // An answer that ends before the whole request body arrived (Studio refused it early, as a 413 does): the rest of the
        // body is read and dropped here, not piped on to a request that is already answered, so the client finishes sending
        // and its connection stays usable for the next request.
        if (!req.complete) { req.unpipe(upstream); req.resume(); upstream.destroy(); }
        done();
      });
      answer.on("close", done);
      answer.on("error", () => { res.destroy(); done(); });
    });
    upstream.on("error", (error) => {
      if (!res.headersSent && !res.destroyed) options.onUnavailable(res, error);
      else res.destroy();
      done();
    });
    // A client that leaves (a closed tab, an aborted fetch) ends the upstream request and its stream.
    res.on("close", () => {
      if (finishOnDisconnect) {
        // Releasing a caller-id key here would let the next create preflight stale storage.
        answerStream?.unpipe(res); answerStream?.resume();
        return;
      }
      if (finishUntil !== undefined && !res.writableFinished) {
        answerStream?.unpipe(res); answerStream?.resume();
        // Then the client is gone as for any run: Studio sees its request end (`onDisconnect: cancel` cancels the run).
        void finishUntil.then(() => { upstream.destroy(); done(); });
        return;
      }
      if (!res.writableFinished) upstream.destroy();
      done();
    });
    const body = Object.hasOwn(options, "body") ? options.body : undefined;
    if (body !== undefined) upstream.end(body);
    else req.pipe(upstream);
  });
}

/** The headers a client sent that the front forwards: the private x-omega-* headers it sets itself are dropped here. */
export function requestHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    // x-api-key is a LangGraph client's bearer (mounts/langgraph): it is admission material, never forwarded.
    if (name.toLowerCase() === "x-api-key") continue;
    if (["x-omega-actor", "x-omega-thread-stamp", "x-omega-thread-scope", "x-omega-project-scope", "x-omega-command-runs", "x-omega-thread-create", "x-omega-preset-move", "x-omega-preset-target", "x-omega-preset-decision", "x-omega-checkpoint-read", "x-omega-expire-before", "x-omega-serve-scoped-key", "x-omega-dispatch-scope", "x-omega-auth-user", ASK_PRINCIPAL_HEADER, "x-omega-caller-may", "x-omega-cron-run", "x-omega-cron-cleanup", "x-omega-serve-auth", "x-omega-source-address", "x-omega-public-origin", STUDIO_TRUSTED_RUN_BODY_HEADER].includes(name.toLowerCase())) continue;
    if (value === undefined || HOP_BY_HOP.has(name) || name === "host" || name === "origin" || name === "authorization" || name.startsWith("x-forwarded-")) continue;
    out[name] = value;
  }
  return out;
}

function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    out[name] = value;
  }
  return out;
}
