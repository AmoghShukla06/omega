/**
 * `omega gateway <connect|approve|status|disconnect|unpair>` — the OWNER-side setup + management for the messaging
 * gateway hosted by the gateway SERVER (the hosted product; there is no such server in open-source Omega).
 * These write the SHARED files under the Omega home (`gateway.json`, `gateway-pairing.json`,
 * `gateway-identity.json`) that the running server reads, so a bot is provisioned and a user is paired
 * WITHOUT hand-editing env vars:
 *
 *   omega gateway connect telegram --bot-token <t> [--webhook-secret <s>]   # provision the bot
 *   omega gateway status                                                    # what's configured / who's paired
 *   omega gateway approve <CODE> [--account <id>]                           # link a pairing code to an account
 *   omega gateway disconnect telegram                                       # remove a platform
 *   omega gateway unpair telegram <platform-user-id>                         # revoke a user's access
 *
 * `omega gateway --platform telegram …` (no subcommand) runs the LOCAL self-hosted bot (gateway-command),
 * which does NOT read these files: it takes its token from `TELEGRAM_BOT_TOKEN`.
 */
import {
  createFsIdentityStore,
  createFsPairingStore,
  gatewayHomeDir,
  listPendingGatewayPairings,
  loadGatewayConfig,
  removeGatewayPlatform,
  saveGatewayPlatform
} from "@omega/gateway";
import { writeOut } from "../chat/utils.js";
import type { ChatCommandIo } from "../chat/types.js";

/** The management subcommands (anything else falls through to the local-run gateway). */
export const GATEWAY_SUBCOMMANDS = ["connect", "disconnect", "approve", "status", "list", "unpair"] as const;
export type GatewaySubcommand = (typeof GATEWAY_SUBCOMMANDS)[number];

/** Default account a pairing links to when the owner doesn't name one (P3 threads this into metering). */
export const GATEWAY_DEFAULT_ACCOUNT = "owner";

export function isGatewaySubcommand(token: string | undefined): token is GatewaySubcommand {
  return token !== undefined && (GATEWAY_SUBCOMMANDS as readonly string[]).includes(token);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

/** The management flags that take a value; the positional search skips each one AND its value. */
const GATEWAY_VALUE_FLAGS: readonly string[] = ["--account", "--bot-token", "--webhook-secret", "--verify-token", "--phone-number-id"];

/**
 * Positional arguments wherever they sit among the flags:
 * `approve --account acct-ana ABC123` has code ABC123, not "acct-ana".
 */
function positionalArgs(args: readonly string[]): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (GATEWAY_VALUE_FLAGS.includes(arg)) {
        index += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

function firstPositionalArg(args: readonly string[]): string | undefined {
  return positionalArgs(args)[0];
}

const GATEWAY_MANAGE_USAGE = [
  "omega gateway <connect|approve|status|disconnect|unpair> — configure the gateway SERVER (hosted).",
  "",
  "  These write gateway.json, gateway-pairing.json and gateway-identity.json under $OMEGA_HOME (default ~/.omega),",
  "  which the hosted gateway server reads. The open-source local bot (omega gateway --platform telegram",
  "  --allow <id>) does not read them: it takes its token from TELEGRAM_BOT_TOKEN.",
  "",
  "  omega gateway connect <platform> --bot-token <token> [--webhook-secret <secret>] [--verify-token <t>] [--phone-number-id <id>]",
  "  omega gateway status                            configured platforms, pending pairings, linked users (alias: list)",
  "  omega gateway approve <CODE> [--account <id>]   link a pairing code to an account",
  "  omega gateway disconnect <platform>             remove a platform",
  "  omega gateway unpair <platform> <user-id>       revoke a linked user's access",
  ""
].join("\n");

function redact(secret: string | undefined): string { // the CLI's last-4 display convention
  if (secret === undefined || secret.length === 0) { return "—"; }
  return secret.length >= LAST4_DISPLAY_MIN_LENGTH ? `…${secret.slice(-4)}` : "••••";
}

/** Handle a `omega gateway <subcommand>` invocation. `args` is everything AFTER `gateway`. */
export async function runGatewayManage(subcommand: GatewaySubcommand, args: readonly string[], io: ChatCommandIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const rest = args.slice(1); // drop the subcommand token

  // `--help` prints the usage BEFORE any store is opened (connect would otherwise save its flags).
  if (rest.includes("--help") || rest.includes("-h")) {
    writeOut(io, GATEWAY_MANAGE_USAGE);
    return 0;
  }

  if (subcommand === "connect") {
    const platform = firstPositionalArg(rest)?.toLowerCase();
    const botToken = valueAfter(rest, "--bot-token");
    const webhookSecret = valueAfter(rest, "--webhook-secret");
    const verifyToken = valueAfter(rest, "--verify-token");         // WhatsApp GET handshake
    const phoneNumberId = valueAfter(rest, "--phone-number-id");    // WhatsApp outbound routing
    if (platform === undefined) {
      writeOut(io, "usage: omega gateway connect <platform> --bot-token <token> [--webhook-secret <secret>] [--verify-token <t>] [--phone-number-id <id>]\n");
      return 1;
    }
    if (botToken === undefined && webhookSecret === undefined && verifyToken === undefined && phoneNumberId === undefined) {
      writeOut(io, `  ✗ nothing to set — provide --bot-token and/or --webhook-secret (WhatsApp also needs --verify-token + --phone-number-id).\n`);
      return 1;
    }
    saveGatewayPlatform(platform, {
      ...(botToken !== undefined ? { botToken } : {}),
      ...(webhookSecret !== undefined ? { webhookSecret } : {}),
      ...(verifyToken !== undefined ? { verifyToken } : {}),
      ...(phoneNumberId !== undefined ? { phoneNumberId } : {})
    }, env);
    const mode = webhookSecret !== undefined ? "webhook" : "long-poll (dev, no public URL)";
    writeOut(io, [
      `  ✓ ${platform} connected (${mode}). Saved to ${gatewayHomeDir(env)}/gateway.json for the hosted gateway server.`,
      webhookSecret !== undefined
        ? `    Point Telegram's setWebhook at  https://<your-host>/gateway/${platform}/webhook  with secret_token = your --webhook-secret.`
        : `    The gateway server long-polls when it next starts — no public URL needed.`,
      `    Restart the gateway server to pick it up. Unpaired users get a one-time code (approve with 'omega gateway approve').`,
      `    The open-source local bot does not read gateway.json: run it with TELEGRAM_BOT_TOKEN=<token> omega gateway --platform telegram --allow <id>.`,
      ""
    ].join("\n"));
    return 0;
  }

  if (subcommand === "disconnect") {
    const platform = firstPositionalArg(rest)?.toLowerCase();
    if (platform === undefined) { writeOut(io, "usage: omega gateway disconnect <platform>\n"); return 1; }
    const removed = removeGatewayPlatform(platform, env);
    writeOut(io, removed ? `  ✓ ${platform} disconnected. Restart the hosted gateway server to apply.\n` : `  · ${platform} was not configured.\n`);
    return removed ? 0 : 1;
  }

  if (subcommand === "unpair") {
    const [platformArg, platformUserId] = positionalArgs(rest);
    const platform = platformArg?.toLowerCase();
    if (platform === undefined || platformUserId === undefined) {
      writeOut(io, "usage: omega gateway unpair <platform> <platform-user-id>\n");
      return 1;
    }
    const revoked = createFsIdentityStore(env).unlink(platform, platformUserId);
    writeOut(io, revoked
      ? `  ✓ revoked ${platform} user ${platformUserId}. They must pair again before messaging the bot.\n`
      : `  · ${platform} user ${platformUserId} not found.\n`);
    return revoked ? 0 : 1;
  }

  if (subcommand === "approve") {
    const code = firstPositionalArg(rest);
    const accountId = valueAfter(rest, "--account") ?? GATEWAY_DEFAULT_ACCOUNT;
    if (code === undefined) { writeOut(io, "usage: omega gateway approve <CODE> [--account <id>]\n"); return 1; }
    const pairing = createFsPairingStore(env);
    const claim = pairing.claim(code);
    if (!claim.ok) {
      writeOut(io, claim.reason === "expired" ? `  ✗ that code has expired — ask the user to message again for a fresh one.\n` : `  ✗ unknown code — check it and try again.\n`);
      return 1;
    }
    const identity = createFsIdentityStore(env);
    identity.link({
      platform: claim.record.platform,
      platformUserId: claim.record.platformUserId,
      accountId,
      ...(claim.record.userName !== undefined ? { userName: claim.record.userName } : {})
    });
    const who = claim.record.userName !== undefined ? `${claim.record.userName} (${claim.record.platformUserId})` : claim.record.platformUserId;
    writeOut(io, `  ✓ linked ${claim.record.platform} user ${who} → account ${accountId}. They can message the bot now.\n`);
    return 0;
  }

  // status / list — read-only: the pending pairings are read without the salt, so no file is created.
  const config = loadGatewayConfig(env);
  const identity = createFsIdentityStore(env);
  const platforms = Object.entries(config.platforms);
  const pending = listPendingGatewayPairings(env);
  const links = identity.links();

  const lines: string[] = ["", `  gateway server config (hosted) — ${gatewayHomeDir(env)}`, ""];
  lines.push("  configured platforms:");
  if (platforms.length === 0) {
    lines.push("    (none) — add one: omega gateway connect telegram --bot-token <token>");
  } else {
    for (const [platform, cfg] of platforms) {
      const mode = cfg.webhookSecret !== undefined ? "webhook" : "long-poll";
      lines.push(`    ● ${platform.padEnd(10)} bot ${redact(cfg.botToken)}  secret ${redact(cfg.webhookSecret)}  (${mode})`);
    }
  }
  lines.push("", `  pending pairings: ${pending.length}`);
  for (const p of pending) {
    const who = p.userName !== undefined ? `${p.userName} (${p.platformUserId})` : p.platformUserId;
    lines.push(`    · ${p.platform} ${who} — approve with a code they were shown`);
  }
  lines.push("", `  linked users: ${links.length}`);
  for (const l of links) {
    const who = l.userName !== undefined ? `${l.userName} (${l.platformUserId})` : l.platformUserId;
    lines.push(`    · ${l.platform} ${who} → ${l.accountId}`);
  }
  lines.push("");
  writeOut(io, lines.join("\n"));
  return 0;
}

import { LAST4_DISPLAY_MIN_LENGTH } from "../connect/redacted-secret.js";
