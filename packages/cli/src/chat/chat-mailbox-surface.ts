import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatMailbox } from "./chat-mailbox.js";
import { writeOut } from "./utils.js";

export interface ChatMailboxSlashCommandInput {
  readonly io: import("./types.js").ChatCommandIo;
  readonly json: boolean;
  readonly mailbox: ChatMailbox;
}

const CHAT_MAILBOX_PROTOCOL = "omega-chat-mailbox/v1" as const;

/** `/send <session> <text>` is the human-facing durable cross-chat handoff. */
export function createChatMailboxSlashCommand<Ctx>(
  input: ChatMailboxSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/send",
    aliases: ["/message"],
    summary: "send a durable note to another chat — /send <session> <text>",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/send" || slashToken(line) === "/message",
    async run(line) {
      const args = line.trim().split(/\s+/u).slice(1);
      const json = input.json || args.includes("--json");
      const values = args.filter((arg) => arg !== "--json");
      const session = values.shift();
      const text = values.join(" ").trim();
      if (session === undefined || text.length === 0) {
        writeOut(
          input.io,
          json
            ? `${JSON.stringify({ mailbox: { protocol: CHAT_MAILBOX_PROTOCOL, ok: false, error: "Usage: /send <session> <text>" } })}\n`
            : "Usage: /send <session> <text>\n",
        );
        return;
      }
      try {
        const sent = await input.mailbox.send(session, text);
        writeOut(
          input.io,
          json
            ? `${JSON.stringify({ mailbox: { protocol: CHAT_MAILBOX_PROTOCOL, ok: true, deliveryId: sent.id, from: sent.from, to: sent.to } })}\n`
            : `Sent to ${sent.to} (delivery ${sent.id}).\n`,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        writeOut(
          input.io,
          json
            ? `${JSON.stringify({ mailbox: { protocol: CHAT_MAILBOX_PROTOCOL, ok: false, error: reason } })}\n`
            : `Could not send the message: ${reason}\n`,
        );
      }
    },
  };
}
