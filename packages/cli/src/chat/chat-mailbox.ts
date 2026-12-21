import { existsSync } from "node:fs";
import path from "node:path";
import {
  FileAgentMailboxStore,
  createAgentMessage,
  type AgentMailboxDelivery,
  type AgentMailboxStore,
  type ToolDefinition,
  defineTool,
  withBuiltInToolIdentity,
} from "@omega/core";
import { connectHomeDir } from "../connect/store.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

export const CHAT_MAILBOX_SESSION_ID = "omega-chat-sessions";
const CHAT_MAILBOX_POLL_MS = 1_000;
const CHAT_MAILBOX_CLAIM_LEASE_MS = 5 * 60_000;
const CHAT_MAILBOX_MAX_TEXT = 64 * 1024;

export interface ChatMailboxMessage {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly text: string;
  readonly sentAt: string;
}

export interface ChatMailbox {
  readonly storePath: string;
  currentAddress(): string;
  ensure(): Promise<void>;
  send(to: string, text: string): Promise<ChatMailboxMessage>;
  poll(onMessage: (message: ChatMailboxMessage) => void | Promise<void>): Promise<void>;
  start(onMessage: (message: ChatMailboxMessage) => void | Promise<void>): () => void;
}

export interface CreateChatMailboxOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly getCurrentAddress: () => string;
  readonly store?: AgentMailboxStore;
  readonly storePath?: string;
}

/**
 * The local chat bus deliberately uses the durable mailbox store rather than process pipes. A delivery
 * therefore survives the sender and recipient exiting, and a resumed session keeps the same address.
 */
export function createChatMailbox(options: CreateChatMailboxOptions): ChatMailbox {
  const env = options.env ?? process.env;
  const storePath = options.storePath ?? path.join(connectHomeDir(env), "agent-mailboxes.json");
  const store = options.store ?? new FileAgentMailboxStore(storePath);
  let ensurePromise: Promise<void> | undefined;
  let polling = false;

  const ensure = async (): Promise<void> => {
    if (ensurePromise !== undefined) return ensurePromise;
    ensurePromise = (async () => {
      const existing = await store.getSession(CHAT_MAILBOX_SESSION_ID);
      if (existing !== undefined) return;
      try {
        await store.saveSession({
          id: CHAT_MAILBOX_SESSION_ID,
          objective: "Addressed messages between local Omega chat sessions.",
          participants: [
            { endpoint: { id: "omega-chat", kind: "system" }, role: "main", required: true },
          ],
        });
      } catch (error) {
        // Another chat may have opened the shared bus between getSession and saveSession.
        if ((await store.getSession(CHAT_MAILBOX_SESSION_ID)) === undefined) throw error;
      }
    })().catch((error) => {
      ensurePromise = undefined;
      throw error;
    });
    return ensurePromise;
  };

  const currentAddress = (): string => options.getCurrentAddress().trim();

  const send = async (to: string, text: string): Promise<ChatMailboxMessage> => {
    const from = currentAddress();
    const recipient = to.trim();
    const content = text.trim();
    if (from.length === 0) throw new Error("This chat does not have a session address yet.");
    if (recipient.length === 0) throw new Error("A recipient session is required.");
    if (content.length === 0) throw new Error("A message is required.");
    if (content.length > CHAT_MAILBOX_MAX_TEXT)
      throw new Error(`Messages are limited to ${CHAT_MAILBOX_MAX_TEXT} characters.`);
    await ensure();
    const delivery = await store.appendDelivery({
      sessionId: CHAT_MAILBOX_SESSION_ID,
      message: createAgentMessage({
        from: { id: from, kind: "agent" },
        to: { id: recipient, kind: "agent" },
        intent: "request",
        content,
        conversationId: CHAT_MAILBOX_SESSION_ID,
      }),
      requiresAck: true,
    });
    return chatMailboxMessage(delivery);
  };

  const poll = async (
    onMessage: (message: ChatMailboxMessage) => void | Promise<void>,
  ): Promise<void> => {
    if (polling) return;
    const recipient = currentAddress();
    if (recipient.length === 0) return;
    // Polling never creates the shared bus: until a chat sends a message there is nothing to claim.
    if (options.store === undefined && !existsSync(storePath)) return;
    polling = true;
    try {
      await ensure();
      const delivery = await store.claimNextDelivery(
        { sessionId: CHAT_MAILBOX_SESSION_ID, toId: recipient, availableOnly: true },
        { id: recipient, kind: "agent" },
        { leaseMs: CHAT_MAILBOX_CLAIM_LEASE_MS },
      );
      if (delivery === undefined) return;
      await onMessage(chatMailboxMessage(delivery));
      await store.acknowledgeDelivery(delivery.id, {
        by: { id: recipient, kind: "agent" },
        status: "handled",
        summary: "Displayed in the receiving chat.",
      });
    } finally {
      polling = false;
    }
  };

  return {
    storePath,
    currentAddress,
    ensure,
    send,
    poll: (onMessage) => poll(onMessage),
    start(onMessage) {
      let stopped = false;
      const tick = (): void => {
        if (!stopped) void poll(onMessage).catch(() => undefined);
      };
      tick();
      const timer = setInterval(tick, CHAT_MAILBOX_POLL_MS);
      timer.unref?.();
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    },
  };
}

function chatMailboxMessage(delivery: AgentMailboxDelivery): ChatMailboxMessage {
  const content = delivery.message.content;
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return {
    id: delivery.id,
    from: delivery.message.from.id,
    to: delivery.message.to.id,
    text,
    sentAt: delivery.createdAt,
  };
}

const CHAT_MAILBOX_SENDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Sender and text come from a shared on-disk store any chat can write, so strip terminal controls. */
export function formatChatMailboxMessage(message: ChatMailboxMessage): string {
  const text = sanitizeExternalTerminalText(message.text);
  if (!CHAT_MAILBOX_SENDER_PATTERN.test(message.from)) {
    return ["Incoming message from an unrecognized sender:", text].join("\n");
  }
  return [
    `Incoming message from ${message.from} (reply with /send ${message.from} <text>):`,
    text,
  ].join("\n");
}

/** Agent-facing counterpart to `/send`; the receiver remains a visible note, never an injected prompt. */
export function createChatMailboxTool(mailbox: ChatMailbox): ToolDefinition {
  return defineTool({
    name: "send_chat_message",
    description:
      "Send a durable note to another live or resumable Omega chat session by session id.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "Recipient chat session id." },
        text: { type: "string", description: "Message to deliver." },
      },
      required: ["session", "text"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("send_chat_message", {
      title: "Send chat message",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "low",
      approval: {
        mode: "never",
        reason: "Sending a local chat note is reversible and does not execute work.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/chat-mailbox" },
      repeatPolicy: "reuse-until-mutation",
    }),
    async execute(input) {
      const session = typeof input.session === "string" ? input.session : "";
      const text = typeof input.text === "string" ? input.text : "";
      const sent = await mailbox.send(session, text);
      return { ok: true, deliveryId: sent.id, from: sent.from, to: sent.to };
    },
  });
}
