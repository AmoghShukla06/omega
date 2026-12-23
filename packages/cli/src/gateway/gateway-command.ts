/**
 * `omega gateway [--platform telegram] --allow <id>` — run Omega as a bot you DM (self-hosted, local).
 *
 * CONVERGED (P5): this drives the SHARED `@omega/gateway` runner + Telegram poller — the SAME code path the
 * hosted server gateway uses — with a LOCAL brain that wraps the CLI chat-turn runner. There is no longer a
 * duplicate gateway loop or a second Telegram adapter in the CLI; the only difference from the server is the
 * brain (the local chat runtime here vs `WorkspaceService` there) and the access model (an allowlist here vs
 * pairing there). The agent turn is the SAME governed Omega chat backend; approvals are auto-denied in DMs.
 *
 * PER-SENDER SESSIONS: the local brain keeps one chat session per conversation (`gateway-sessions.ts`): a DM
 * by its chat id, a group message by its chat id and sender id. Every allowed user id is admitted; with more
 * than one, each user also gets their own project id, chat-session store, memory store and society brain
 * under `<omega home>/gateway/` (outside the working directory, 0700), and messages that start with `/` are answered with a refusal, not run. `--allow-all` stays refused: every
 * admitted turn runs the chat agent's tools in this working directory, so each user is named.
 */
import { randomUUID } from "node:crypto";
import { buildSessionKey, createFsGatewayDedupeStore, createGatewayRunner, createTelegramPoller, type GatewayBrain } from "@omega/gateway";
import { parseGatewayConfig, gatewayIsAllowed, type GatewayConfig } from "./gateway-config.js";
import { createChatTurnRunner } from "./chat-turn.js";
import { GATEWAY_MAX_TURN_TIMEOUT_SEC, GATEWAY_TURN_TIMEOUT_MS, createGatewaySessionBrain, isDirectMessage } from "./gateway-sessions.js";
import { GATEWAY_SLASH_REFUSAL, ensureGatewaySenderDir, gatewayFreshSessionId, gatewaySenderArgs, gatewaySenderDir, gatewaySenderProjectId, gatewaySessionId, gatewayStoreRootInside } from "./gateway-turn-policy.js";
import { connectHomeDir } from "../connect/store.js";
import { resolveProjectId } from "../chat/agent-runtime.js";
import { valueAfter, writeOut } from "../chat/utils.js";
import type { ChatCommandIo } from "../chat/types.js";

const GATEWAY_USAGE = [
  "omega gateway — run Omega as a bot you DM (self-hosted, local, one session per sender).",
  "",
  "  omega gateway --platform telegram --allow <userId> [--backend <name>]",
  "  omega gateway <connect|approve|status|disconnect|unpair>   gateway SERVER config (hosted); the local bot does not read it",
  "",
  "  --platform <telegram>   messaging platform to serve; this command serves only telegram",
  "  --allow <userId>        a Telegram user id this bot answers (repeat or comma-separate); every other sender is DENIED",
  "  --backend <name>        model backend, as for `omega chat --backend` (e.g. echo, gateway)",
  "  --session <id>          with one allowed user: resume this saved chat session for their DM (default gateway-<platform>-<userId>)",
  "  --new-session           start fresh conversations for this run instead of resuming each sender's session",
  "  --allow-all             refused: every admitted message runs the chat agent's tools in this directory",
  "  --turn-timeout <sec>    abandon a turn that has not replied after this long (default 600, at most 2147483; 0 = no deadline)",
  "",
  "  environment:",
  "    TELEGRAM_BOT_TOKEN      required — the bot token from @BotFather",
  "    TELEGRAM_ALLOWED_USERS  alternative to --allow (comma-separated, merged with --allow); ids are plain positive integers",
  "",
  "  example:",
  "    TELEGRAM_BOT_TOKEN=<botfather-token> omega gateway --platform telegram --allow <your-telegram-user-id>",
  ""
].join("\n");

/**
 * `--allow-all` is refused: every admitted message runs the chat agent's tools in this working directory, so
 * the operator names each user. `--session <id>` names ONE saved session, so it needs exactly one allowed user.
 */
function accessErrors(args: readonly string[], config: GatewayConfig, workspaceRoot: string, env: NodeJS.ProcessEnv): string[] {
  if (config.allowAll) {
    return ["--allow-all is refused: every admitted message runs the chat agent's tools in this working directory, so name each user with --allow <telegram-user-id>."];
  }
  if (config.allowed.size > 1 && valueAfter(args, "--session") !== undefined) {
    return [`--session names one saved chat session, but ${config.allowed.size} user ids are allowed (${[...config.allowed].join(", ")}); each sender gets their own session. Drop --session or allow exactly one id.`];
  }
  if (config.allowed.size > 1) {
    const ignored = ["--solo", "--session-store", "--memory-store", "--brain-dir"].filter((flag) => args.includes(flag));
    if (ignored.length > 0) {
      return [`${ignored.join(", ")} cannot be used with more than one allowed user (${config.allowed.size} user ids): the bot gives each user their own session store, memory store and society brain and would have to drop ${ignored.length === 1 ? "it" : "them"}. Drop ${ignored.length === 1 ? "it" : "them"} or allow exactly one id.`];
    }
  }
  const timeout = valueAfter(args, "--turn-timeout");
  if (args.includes("--turn-timeout") && timeout === undefined) {
    return ["--turn-timeout takes a whole number of seconds (0 turns the deadline off), and none was given."];
  }
  if (timeout !== undefined && !/^[0-9]+$/u.test(timeout)) {
    return [`--turn-timeout takes a whole number of seconds (0 turns the deadline off), got "${timeout}".`];
  }
  // A timer longer than 2^31-1 ms fires at once in Node, which would abandon every turn.
  if (timeout !== undefined && Number(timeout) > GATEWAY_MAX_TURN_TIMEOUT_SEC) {
    return [`--turn-timeout is at most ${GATEWAY_MAX_TURN_TIMEOUT_SEC} seconds (about 24 days; 0 turns the deadline off), got ${timeout}.`];
  }
  if (config.allowed.size > 1) {
    const inside = gatewayStoreRootInside(workspaceRoot, env);
    if (inside !== undefined) {
      return [`with more than one allowed user, each user's stores go under ${inside}, which is inside this working directory, where every user's agent could list them. Set OMEGA_HOME to a directory outside the working directory, or start the bot from a directory that does not contain the Omega home.`];
    }
  }
  return [];
}

/** One user's store directory under the Omega home (outside the working directory), created 0700. */
function ensuredSenderDir(workspaceRoot: string, platform: string, userId: string, env: NodeJS.ProcessEnv): string {
  const dir = gatewaySenderDir(workspaceRoot, platform, userId, env);
  ensureGatewaySenderDir(dir, connectHomeDir(env));
  return dir;
}

export async function runGatewayCommand(args: readonly string[], io: ChatCommandIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  // `--help` asks for the usage; it is not a misconfiguration, so it prints and exits 0.
  if (args.includes("--help") || args.includes("-h")) {
    writeOut(io, GATEWAY_USAGE);
    return 0;
  }
  const config = parseGatewayConfig(args, env);
  const errors = [...config.errors, ...accessErrors(args, config, io.workspace ?? process.cwd(), env)];
  if (errors.length > 0) {
    writeOut(io, "omega gateway — run Omega as a bot you DM (self-hosted, local, one session per sender).\n\n");
    for (const e of errors) { writeOut(io, `  ✗ ${maskEchoedSpan(e)}\n`); }
    writeOut(io, "\n  example:\n    TELEGRAM_BOT_TOKEN=<botfather-token> omega gateway --platform telegram --allow <your-telegram-user-id>\n");
    return 1;
  }

  const workspaceRoot = io.workspace ?? process.cwd();
  writeOut(io, `omega gateway — starting Omega on ${config.platform} (governed; approvals auto-denied in DMs)…\n`);

  // The LOCAL brain: one chat session per conversation (a DM by chat id, a group message by chat and sender),
  // each driving the CLI chat runtime. Session ids are stable, so a restart resumes every conversation.
  const allowed = [...config.allowed];
  const operator = allowed.length === 1 ? allowed[0] : undefined;
  const project = resolveProjectId(args, workspaceRoot);
  const turnTimeout = valueAfter(args, "--turn-timeout");
  // Fresh conversations need a new durable id once per gateway process, not once per runner build.
  const freshRunNonce = args.includes("--new-session") ? randomUUID() : undefined;
  const sessions = createGatewaySessionBrain({
    turnTimeoutMs: turnTimeout !== undefined ? Number(turnTimeout) * 1000 : GATEWAY_TURN_TIMEOUT_MS,
    createRunner: (sessionId, source) => createChatTurnRunner({
      args: gatewaySenderArgs(args, {
        // `--session <id>` is the single operator's own DM session; every other conversation keeps its own.
        keepExplicitSession: operator !== undefined && isDirectMessage(source) && source.chatId === operator,
        // With more than one user, each user's project, chat sessions, memory and society brain are kept apart.
        ...(operator === undefined ? { user: {
          projectId: gatewaySenderProjectId(project, source.platform, source.userId),
          dir: ensuredSenderDir(workspaceRoot, source.platform, source.userId, env)
        } } : {})
      }),
      io,
      workspaceRoot,
      sessionId,
      ...(freshRunNonce === undefined ? {} : { freshSessionId: gatewayFreshSessionId(sessionId, freshRunNonce) }),
      onFailedTurn: (text) => { writeOut(io, `  ✗ turn failed: ${text.replace(/\n/g, "\n    ")}\n`); }
    }),
    // With more than one user, no slash command runs: they read and change state beyond one conversation.
    ...(operator === undefined ? { slashCommandReply: GATEWAY_SLASH_REFUSAL } : {})
  });
  // Build the first allowed user's DM session now, so the start line names the model and a broken backend
  // fails before the bot goes live.
  const first = allowed[0] ?? "operator";
  const cliRunner = await sessions.open(gatewaySessionId(config.platform, first),
    { platform: config.platform, chatId: first, userId: first, chatType: "dm" });
  const stopping = createGatewayStop(sessions), brain: GatewayBrain = stopping.brain;

  // The SHARED runner (default-DENY via the allowlist) + the SHARED Telegram long-poll ingress.
  const botToken = config.token!;
  let received = 0;
  const runner = createGatewayRunner({
    brain,
    // Telegram sends an unconfirmed message again after a restart, or to a second copy of the bot: do not run it
    // twice. Message ids are per bot, so claims are scoped by the bot id: the token's public part before the colon.
    dedupeStore: createFsGatewayDedupeStore(env, { scope: `telegram:${botToken.slice(0, Math.max(0, botToken.indexOf(":")))}` }),
    authorize: gatewayIsAllowed(config),
    // A key per message, so the runner does not hold a session's next message until the turn before it ends:
    // the brain sees every waiting message (and bounds each sender's), and its one queue keeps each session in order.
    sessionKey: (event) => `${buildSessionKey(event.source)}#${(received += 1)}`,
    onEvent: (e) => {
      if (e.kind === "denied") { writeOut(io, `  · ignored a message from non-allowlisted user ${e.source.userId}\n`); }
      else if (e.kind === "replied") { writeOut(io, `  ↳ replied to ${e.source.userId}\n`); }
      else if (e.kind === "duplicate") { writeOut(io, `  · skipped a message from ${e.source.userId} that was already handled\n`); }
      else if (e.kind === "error") { writeOut(io, `  ✗ turn error: ${maskEchoedValue(String(e.error))}\n`); }
    }
  });
  // Each message's delivery starts without waiting for the one before it, so the brain sees every queued
  // message and can bound each sender's queue; the poller still confirms an update only once it settled.
  const poller = createTelegramPoller({
    botToken,
    runner,
    concurrentDispatch: true,
    onStatus: (status) => {
      if (status.state === "connecting") { writeOut(io, `  · connecting to Telegram (attempt ${status.attempt})…\n`); }
      else if (status.state === "connected") { writeOut(io, "  ✓ connected to Telegram\n"); }
      else if (status.state === "reconnecting") {
        writeOut(io, `  · Telegram connection lost: ${maskEchoedValue(status.error)} · retrying in ${Math.ceil(status.retryInMs / 1000)}s\n`);
      } else { writeOut(io, `  ✗ Telegram connection failed: ${maskEchoedValue(status.error)}\n`); }
    }
  });

  const connected = await poller.start();
  if (!connected) {
    writeOut(io, "  ✗ couldn't connect — check TELEGRAM_BOT_TOKEN (is it the real @BotFather token?).\n");
    void sessions.stop();
    return 1;
  }
  // The stop handlers go in before the live line: whoever runs the bot may signal it as soon as that line shows.

  await new Promise<void>((resolve) => {
    const onStop = (): void => { const stopped = stopping.stop(poller, (line) => writeOut(io, line)); process.off("SIGINT", onStop); process.off("SIGTERM", onStop); void stopped.finally(resolve); };
    process.on("SIGINT", onStop);
    process.on("SIGTERM", onStop);
    writeOut(io, `  ✓ live on ${config.platform} as ${cliRunner.model || "(starting)"} · allowlist: ${[...config.allowed].join(", ")}\n  DM your bot. Ctrl-C to stop.\n`);
  });
  writeOut(io, "\nomega gateway — stopped.\n");
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan, maskEchoedValue } from "../environment-variable-name.js";
import { createGatewayStop } from "./gateway-stop.js";
