/**
 * `@omega/gateway` — the native messaging-gateway contract + runtime, hosted by the server daemon (one
 * shared agent-run brain for web + messaging) or run locally by the CLI. Barrel export.
 */
export type {
  MessageSource,
  MessageEvent,
  InboundAttachment,
  SendResult,
  SendOptions,
  OutboundFile,
  PlatformAdapter,
  GatewayBrain,
  Authorize,
  Gate,
  GateDecision,
  TurnStatus,
  TurnResult,
  GatewayLogEvent
} from "./types.js";

export { buildSessionKey } from "./session-key.js";
export {
  createPairingStore,
  generatePairingCode,
  type PairingStore,
  type PairingStoreOptions,
  type PairingRecord,
  type PairingPersistence,
  type PairingClaim
} from "./pairing.js";
export {
  createGatewayIdentityStore,
  type GatewayIdentityStore,
  type GatewayIdentityStoreOptions,
  type IdentityLink,
  type IdentityPersistence
} from "./identity-store.js";
export { createPairingGate, defaultChallengeMessage, DEFAULT_MAX_PAIRING_CHALLENGES, type PairingGateOptions } from "./gate.js";
export {
  gatewayHomeDir,
  gatewayPairingSalt,
  listPendingGatewayPairings,
  createFsPairingPersistence,
  createFsIdentityPersistence,
  createFsPairingStore,
  createFsIdentityStore,
  createFsGatewayDedupeStore,
  loadGatewayConfig,
  saveGatewayPlatform,
  removeGatewayPlatform,
  type GatewayConfig,
  type GatewayPlatformConfig,
  type GatewayDedupeStoreOptions
} from "./fs-stores.js";
export {
  hmacSha256Hex,
  verifyHmacSignature,
  signHmacHeader,
  verifySecretToken,
  signTimestampedRequest,
  verifyTimestampedSignature,
  GATEWAY_TIMESTAMP_HEADER,
  GATEWAY_REPLAY_WINDOW_SEC,
  type TimestampedVerifyOptions
} from "./signature.js";
export { createGatewayRunner, ERROR_REPLY, type GatewayDedupeStore, type GatewayHandleOptions, type GatewayRunner, type GatewayRunnerOptions } from "./runner.js";
export {
  createGatewayWebhookRegistry,
  GATEWAY_SIGNATURE_HEADER,
  DEFAULT_MAX_IN_FLIGHT,
  MAX_REPLAY_WINDOW_SEC,
  type GatewayWebhookRegistry,
  type GatewayWebhookRegistryOptions,
  type GatewayWebhookRequest,
  type GatewayWebhookResult,
  type PlatformWebhookEntry,
  type HeaderAccessor
} from "./webhook-registry.js";
export { chunkMessage } from "./chunk.js";
export { dropAttachedClaim, fileNotSentLine, fileNotSentNotice, fileTypeLabel, formatFileSize, linkSafeName, withNotSentNotice, type FileNotSent, type FileNotSentReason } from "./files.js";
export { formatChunks, telegramPlainText, toEmailHtml, toSlackMrkdwn, toTelegramHtml, toWhatsAppText } from "./format/markdown.js";
export { sendWithRetry, SEND_RETRY_FINAL_MAX_ATTEMPTS, SEND_RETRY_MAX_ATTEMPTS, SEND_RETRY_MAX_WAIT_MS, type SendRetryOptions } from "./send-retry.js";
export {
  createMemoryReplayGuard,
  createMemoryWebhookDlq,
  replayWebhookDeadLetter,
  webhookDeliveryReplayKey,
  type MemoryReplayGuardOptions,
  type WebhookDeadLetterQueue,
  type WebhookDeadLetterRecord,
  type WebhookReplayGuard
} from "./webhook-dlq.js";
export { deliverStreaming, type DeliverStreamingOptions, type DeliveryResult } from "./delivery.js";
export { ECHO_PLATFORM, decodeEchoBody } from "./adapters/echo.js";
export {
  TELEGRAM_PLATFORM,
  TELEGRAM_SECRET_TOKEN_HEADER,
  parseTelegramUpdate,
  decodeTelegramUpdate,
  verifyTelegramSecretToken,
  buildSendMessageRequest,
  pollTelegramOnce,
  TELEGRAM_ALLOWED_UPDATES,
  createTelegramAdapter,
  createTelegramPoller,
  type TelegramUpdate,
  type TelegramAdapterOptions,
  type TelegramPoller,
  type TelegramPollerOptions,
  type TelegramPollerStatus
} from "./adapters/telegram.js";
export {
  SLACK_PLATFORM,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  SLACK_REPLAY_WINDOW_SEC,
  verifySlackSignature,
  slackUrlVerificationIntercept,
  decodeSlackEvent,
  createSlackAdapter,
  type SlackAdapterOptions,
  type SlackStartStreamArgs
} from "./adapters/slack.js";
export { createGmailAdapter, decodeGmailPush, type GmailAdapterOptions, type GmailPush, type GmailInboundMessage, type GmailHistory } from "./adapters/gmail.js";
export { createGmailWatch, isGmailWatchTopicName } from "./adapters/gmail-watch.js";
/** Options for {@link createGmailWatch}: the Pub/Sub topic to watch and the mailbox credentials and hooks it needs. */
export type GmailWatchOptions = Parameters<typeof import("./adapters/gmail-watch.js").createGmailWatch>[0];
export { TEAMS_PLATFORM, createTeamsTokenVerifier, decodeTeamsActivity, isTeamsServiceUrlAllowed, isTeamsAttachmentUrlAllowed, createTeamsAdapter, fileRefusal as teamsFileRefusal, type TeamsTokenVerifierOptions, type TeamsAdapterOptions } from "./adapters/teams.js";
export { slackAppManifest } from "./adapters/slack-manifest.js";
export { teamsAppManifest, teamsMessagingEndpoint } from "./adapters/teams-manifest.js";
export { whatsappWebhookManifest } from "./adapters/whatsapp-manifest.js";
export { gmailPushManifest } from "./adapters/gmail-manifest.js";
export {
  WHATSAPP_PLATFORM,
  WHATSAPP_SIGNATURE_HEADER,
  WHATSAPP_GRAPH_API_VERSION,
  WHATSAPP_WEBHOOK_FIELDS,
  verifyWhatsAppSignature,
  whatsAppChallenge,
  decodeWhatsAppMessage,
  decodeWhatsAppMessages,
  createWhatsAppAdapter,
  type WhatsAppAdapter,
  type WhatsAppAdapterOptions,
  type WhatsAppReplyButton
} from "./adapters/whatsapp.js";
/** The new-thread message `send` takes and where Gmail filed it; used by hosts that start their own Gmail threads. */
export type { GmailOutboundMessage, GmailSentMessage } from "./adapters/gmail.js";
