import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { citedTextSignature, createTree, pageCitations, readCitationLock, runAllChecks, scanMarkdown } from "../check-public-docs.mjs";

/*
 * These assertions pin the Gateway channel pages' citations and prose to the code they describe.
 *
 * Every cite on gateway-bot.md and the Telegram DM bot recipe has one CITES row per occurrence. On gateway.md the
 * rows cover the cites that were repointed together with the PlatformAdapter prose. The citation lock catches code
 * that moves under any cite, pinned or not, but not a wrong repoint that was then re-recorded: only a row here
 * catches that. A row holds line numbers, so when a cited file moves, repoint the page, update its row here and
 * re-record the lock with `node scripts/check-public-docs.mjs --update-lock --paths <page>`.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const PAGES = {
  bot: "docs/public-docs/deploy/gateway-bot.md",
  cookbook: "examples/cookbook/64-telegram-dm-bot/README.md",
  gateway: "docs/public-docs/integrations/channels/gateway.md",
};
const FULLY_PINNED = ["bot", "cookbook"];
const read = (file) => readFileSync(join(root, file), "utf8");
const linesOf = (file) => read(file).replace(/\r\n?/g, "\n").split("\n");

/**
 * A cited range opens on the symbol or statement itself: not a blank, closing, comment or continuation line
 * (`} else`, `} catch`, `.then(`, `? a`, `&& b`, `=> x` and the like). A spread (`...`) opens a property.
 */
const NOT_A_START = /^(?:$|[})\]]+[;,)]*$|\}\s*(?:else|catch|finally)\b|\}\)\(|\/\*\*?|\*(?:\s|\/|$)|\/\/|\.(?!\.\.)|\?(?!\?)|:\s|&&|\|\||\+\s|=>)/;

/**
 * Page, a fragment of the clause that holds the citation ("" when the citation opens the line), the citation,
 * and the text its first cited lines open with (one prefix per line, separated by "\n").
 */
const CITES = [
  ["bot", "The working directory", "packages/cli/src/gateway/gateway-command.ts:110", "const workspaceRoot = "],
  ["bot", "The saved sessions and the two flags", "packages/cli/src/gateway/gateway-command.ts:116", "const operator = allowed.length === 1"],
  ["bot", "The saved sessions and the two flags", "packages/cli/src/gateway/gateway-command.ts:126", "keepExplicitSession: operator !== undefined"],
  ["bot", "The saved sessions and the two flags", "packages/cli/src/gateway/gateway-sessions.ts:34-39", "export function gatewaySenderSessionId("],
  ["bot", "The saved sessions and the two flags", "packages/cli/src/gateway/gateway-turn-policy.ts:25-41", "export function gatewaySessionId("],
  ["bot", "Long polling, with no server of its own", "packages/gateway/src/adapters/telegram.ts:384", "export function createTelegramPoller("],
  ["bot", "Long polling, with no server of its own", "packages/gateway/src/adapters/telegram.ts:529-530", "const url = `https://api.telegram.org/bot${deps.botToken}/getUpdates"],
  ["bot", "The backend chosen when none is named", "packages/cli/src/chat/backend-resolution.ts:380-393", "const houseFallback = "],
  ["bot", "Credential resolution and the separate project override", "packages/core/src/vertex-credentials.ts:3-18", "export const VERTEX_CREDENTIAL_ENV_KEYS = ["],
  ["bot", "Credential resolution and the separate project override", "packages/cli/src/chat/vertex-backend.ts:92-107", "const raw = resolveVertexCredentialsPath("],
  ["bot", "The stop:", "packages/cli/src/gateway/gateway-command.ts:191-198", "await new Promise<void>((resolve) => {"],
  ["bot", "The poller's reported retry", "packages/gateway/src/adapters/telegram.ts:387", "const backoffMs = Math.max(0, options.errorBackoffMs ?? 1000"],
  ["bot", "The poller's reported retry", "packages/gateway/src/adapters/telegram.ts:532-534", "if (json.ok !== true) {"],
  ["bot", "The poller's reported retry", "packages/gateway/src/adapters/telegram.ts:432-452", "const loop = async (): Promise<void> => {"],
  ["bot", "The allowlist and the console lines", "packages/cli/src/gateway/gateway-config.ts:63-68", "export function gatewayIsAllowed("],
  ["bot", "The allowlist and the console lines", "packages/cli/src/gateway/gateway-command.ts:152-167", "const runner = createGatewayRunner({"],
  ["bot", "One session per sender, one turn at a time", "packages/cli/src/gateway/gateway-sessions.ts:34-39", "export function gatewaySenderSessionId("],
  ["bot", "One session per sender, one turn at a time", "packages/cli/src/gateway/gateway-sessions.ts:42-52", "export const GATEWAY_TURN_TIMEOUT_MS"],
  ["bot", "One session per sender, one turn at a time", "packages/cli/src/gateway/gateway-sessions.ts:209-245", "const sender = source.userId;"],
  ["bot", "Cold runner defaults", "packages/cli/src/gateway/gateway-sessions.ts:46-48", "export const GATEWAY_SESSION_IDLE_TIMEOUT_MS"],
  ["bot", "Cold runner defaults", "packages/cli/src/gateway/gateway-sessions.ts:100-101", "const idleTimeoutMs = opts.idleTimeoutMs"],
  ["bot", "Approvals denied:", "packages/cli/src/gateway/chat-turn.ts:72", "onApproval: (req) => { controller.resolveApproval(req.id, \"deny\")"],
  ["bot", "The failure line and the terminal copy", "packages/cli/src/gateway/gateway-turn-policy.ts:156-163", "export function chatReplyForFailedTurn("],
  ["bot", "The failure line and the terminal copy", "packages/cli/src/gateway/chat-turn.ts:87-89", "const { chat, log } = chatReplyForFailedTurn(reply);"],
  ["bot", "Repeats:", "packages/gateway/src/runner.ts:21", "const DEFAULT_DEDUPE_CAP = 4096;"],
  ["bot", "", "packages/cli/src/gateway/gateway-config.ts:34-60", "export function parseGatewayConfig("],
  ["bot", "the `--allow-all`, `--session`, store-flag and Omega-home checks at", "packages/cli/src/gateway/gateway-command.ts:55-60", "if (config.allowAll) {"],
  ["bot", "the `--allow-all`, `--session`, store-flag and Omega-home checks at", "packages/cli/src/gateway/gateway-command.ts:61-66", "if (config.allowed.size > 1) {\nconst ignored = "],
  ["bot", "the `--allow-all`, `--session`, store-flag and Omega-home checks at", "packages/cli/src/gateway/gateway-command.ts:78-83", "if (config.allowed.size > 1) {\nconst inside = "],
  ["bot", "each user's project, stores and the slash refusal", "packages/cli/src/gateway/gateway-command.ts:128-131", "...(operator === undefined ? { user: {"],
  ["bot", "each user's project, stores and the slash refusal", "packages/cli/src/gateway/gateway-command.ts:140", "...(operator === undefined ? { slashCommandReply: GATEWAY_SLASH_REFUSAL }"],
  ["bot", "the args per user", "packages/cli/src/gateway/gateway-turn-policy.ts:67-82", "export function gatewaySenderArgs("],
  ["bot", "the project and directory names", "packages/cli/src/gateway/gateway-turn-policy.ts:92-107", "export function gatewaySenderProjectId("],
  ["bot", "the refusal text at", "packages/cli/src/gateway/gateway-turn-policy.ts:147-148", "export const GATEWAY_SLASH_REFUSAL"],
  ["bot", "the refusal text at", "packages/cli/src/gateway/gateway-sessions.ts:206-208", "if (opts.slashCommandReply !== undefined"],
  ["bot", "the default project", "packages/cli/src/chat/agent-runtime.ts:1047-1063", "export function resolveProjectId("],
  ["bot", "the refused slash command is asserted", "examples/cookbook/64-telegram-dm-bot/index.test.mjs:83-85", "const refusal = "],
  ["bot", "memory kept in each user's own directory", "examples/cookbook/64-telegram-dm-bot/index.test.mjs:107-116", "const dirs = Object.keys(restarted.userMemory)"],
  ["bot", "The failed connection", "packages/cli/src/gateway/gateway-command.ts:183-188", "const connected = await poller.start();"],
  ["cookbook", "The memory file's path", "packages/cli/src/chat/agent-runtime.ts:1044", "return path.join(resolveChatStateDirectory(workspaceRoot, env), \"chat-memory.json\");"],
  ["cookbook", "with its notice", "packages/cli/src/chat/backend-resolution.ts:380-393", "const houseFallback = "],
  ["cookbook", "merged into `--allow`", "packages/cli/src/gateway/gateway-config.ts:38", "const allowed = new Set<string>("],
  ["cookbook", "`getMe`, then the poll loop", "packages/gateway/src/adapters/telegram.ts:455-483", "async start(): Promise<boolean> {"],
  ["cookbook", "`getMe`, then the poll loop", "packages/gateway/src/adapters/telegram.ts:432-452", "const loop = async (): Promise<void> => {"],
  ["cookbook", "the stop handlers", "packages/cli/src/gateway/gateway-command.ts:191-198", "await new Promise<void>((resolve) => {"],
  ["cookbook", "a queued message's chat", "examples/cookbook/64-telegram-dm-bot/fake-telegram-bot-api.mjs:47", "message: { message_id: firstMessageId + i"],
  ["cookbook", "The allowlist check", "packages/cli/src/gateway/gateway-config.ts:63-68", "export function gatewayIsAllowed("],
  ["cookbook", "the event lines", "packages/cli/src/gateway/gateway-command.ts:161-166", "onEvent: (e) =>"],
  ["cookbook", "typing starts once the runner admits the sender", "packages/gateway/src/delivery.ts:76", "const startTyping = "],
  ["cookbook", "typing starts once the runner admits the sender", "packages/gateway/src/runner.ts:225", "try { opts?.onAdmitted?.(); }"],
  ["cookbook", "The test checks the memory file and every Bot API call", "examples/cookbook/64-telegram-dm-bot/index.test.mjs:15-41", "test(\"the operator is answered, the stranger is ignored"],
  ["cookbook", "One runner per chat session", "packages/cli/src/gateway/gateway-sessions.ts:174-193", "const open = (sessionId: string"],
  ["cookbook", "One runner per chat session", "packages/cli/src/gateway/chat-turn.ts:79-90", "const runTurn: RunTurn = async ({ text }) => {"],
  ["cookbook", "a DM's session id", "packages/cli/src/gateway/gateway-sessions.ts:35", "if (isDirectMessage(source)) return gatewaySessionId("],
  ["cookbook", "a DM's session id", "packages/cli/src/gateway/gateway-turn-policy.ts:25-27", "export function gatewaySessionId("],
  ["cookbook", "the full completion audit", "packages/cli/src/gateway/chat-turn.ts:52-57", "const controller = createLiveTuiController({"],
  ["cookbook", "the tools the model was offered", "examples/cookbook/64-telegram-dm-bot/index.test.mjs:43-68", "test(\"on a model endpoint the bot runs the chat agent"],
  ["cookbook", "The session ids", "packages/cli/src/gateway/gateway-sessions.ts:34-39", "export function gatewaySenderSessionId("],
  ["cookbook", "one runner per session, turns one at a time", "packages/cli/src/gateway/gateway-sessions.ts:174-247", "const open = (sessionId: string"],
  ["cookbook", "each user's directory, stores and project", "packages/cli/src/gateway/gateway-command.ts:128-131", "...(operator === undefined ? { user: {"],
  ["cookbook", "each user's directory, stores and project", "packages/cli/src/gateway/gateway-turn-policy.ts:67-107", "export function gatewaySenderArgs("],
  ["cookbook", "each user's directory, stores and project", "packages/cli/src/chat/agent-runtime.ts:1047-1063", "export function resolveProjectId("],
  ["cookbook", "the store-flag and Omega-home refusals (", "packages/cli/src/gateway/gateway-command.ts:61-66", "if (config.allowed.size > 1) {\nconst ignored = "],
  ["cookbook", "the store-flag and Omega-home refusals (", "packages/cli/src/gateway/gateway-command.ts:78-83", "if (config.allowed.size > 1) {\nconst inside = "],
  ["cookbook", "the slash command refusal", "packages/cli/src/gateway/gateway-sessions.ts:206-208", "if (opts.slashCommandReply !== undefined"],
  ["cookbook", "the slash command refusal", "packages/cli/src/gateway/gateway-command.ts:140", "...(operator === undefined ? { slashCommandReply: GATEWAY_SLASH_REFUSAL }"],
  ["cookbook", "the slash command refusal", "packages/cli/src/gateway/gateway-turn-policy.ts:147-148", "export const GATEWAY_SLASH_REFUSAL"],
  ["cookbook", "`--new-session` (", "packages/cli/src/gateway/gateway-turn-policy.ts:34-41", "export function gatewayControllerArgs("],
  ["cookbook", "The test checks each reply, the refusal, the requests", "examples/cookbook/64-telegram-dm-bot/index.test.mjs:70-118", "test(\"two members of one group get separate conversations"],
  ["cookbook", "The refusals (", "packages/cli/src/gateway/gateway-command.ts:55-60", "if (config.allowAll) {"],
  ["cookbook", "The refusals (", "packages/cli/src/gateway/gateway-command.ts:102-108", "const errors = [...config.errors"],
  ["cookbook", "`--session` kept for the one user's DM", "packages/cli/src/gateway/gateway-command.ts:126", "keepExplicitSession: operator !== undefined"],
  ["cookbook", "the rejected token (", "packages/cli/src/gateway/gateway-command.ts:183-188", "const connected = await poller.start();"],
  ["cookbook", "The test checks `--allow-all` and the rejected token", "examples/cookbook/64-telegram-dm-bot/index.test.mjs:134-151", "test(\"it refuses --allow-all"],
  ["cookbook", "Approvals denied in a DM", "packages/cli/src/gateway/chat-turn.ts:72", "onApproval: (req) => { controller.resolveApproval(req.id, \"deny\")"],
  ["cookbook", "`--platform` and the token", "packages/cli/src/gateway/gateway-config.ts:35-46", "const platform = (valueAfter(args, \"--platform\")"],
  ["cookbook", "turns one at a time in one process", "packages/cli/src/gateway/gateway-sessions.ts:217-245", "const turn = tail.then("],
  ["cookbook", "a failed poll is reported, then retried after a pause", "packages/gateway/src/adapters/telegram.ts:387", "const backoffMs = Math.max(0, options.errorBackoffMs ?? 1000"],
  ["cookbook", "a failed poll is reported, then retried after a pause", "packages/gateway/src/adapters/telegram.ts:432-452", "const loop = async (): Promise<void> => {"],
  ["gateway", "the gate and `authorize` branches (", "packages/gateway/src/runner.ts:200-217", "if (options.gate !== undefined) {"],
  ["gateway", "the per-session queue (", "packages/gateway/src/runner.ts:228-235", "const prior = tails.get(sessionKey)"],
  ["gateway", "The `\"session\"` preset recalls", "packages/core/src/framework.ts:7707-7709", "if (preset === \"session\") {"],
  ["gateway", "share the persisted salt (", "packages/gateway/src/fs-stores.ts:187-200", "export function gatewayPairingSalt("],
  ["gateway", "share the persisted salt (", "packages/gateway/src/fs-stores.ts:216-218", "export function createFsPairingStore("],
  ["gateway", "The files are", "packages/gateway/src/fs-stores.ts:69", "return jsonArrayPersistence<PairingRecord>(path.join(gatewayHomeDir(env), \"gateway-pairing.json\"))"],
  ["gateway", "The files are", "packages/gateway/src/fs-stores.ts:111", "const file = path.join(gatewayHomeDir(env), \"gateway-identity.json\");"],
  ["gateway", "The files are", "packages/gateway/src/fs-stores.ts:188", "const file = path.join(gatewayHomeDir(env), \"gateway-salt\");"],
  ["gateway", "The files are", "packages/gateway/src/fs-stores.ts:246", "return path.join(gatewayHomeDir(env), \"gateway.json\");"],
  ["gateway", "the temporary-file-and-rename write", "packages/gateway/src/fs-stores.ts:47-53", "function writeJson("],
  ["gateway", "for the salt", "packages/gateway/src/fs-stores.ts:194-198", "ensureDir(path.dirname(file));\nconst tmp = "],
  ["gateway", "its modes", "packages/gateway/src/fs-stores.ts:21-22", "const DIR_MODE = 0o700;\nconst FILE_MODE = 0o600;"],
  ["gateway", "its modes", "packages/gateway/src/fs-stores.ts:30-33", "function ensureDir("],
  ["gateway", "The fields are", "packages/gateway/src/types.ts:10-40", "export interface MessageSource {"],
  ["gateway", "The runner builds the brain's input", "packages/gateway/src/runner.ts:152-160", "if (queuesTurns || onStart()) reply = await options.brain.runTurn({"],
  ["gateway", "A pairing code keeps the name at", "packages/gateway/src/pairing.ts:122", "...(source.userName !== undefined ? { userName: source.userName }"],
  ["gateway", "`approve` prints it at", "packages/cli/src/gateway/gateway-manage.ts:174-175", "const who = claim.record.userName"],
  ["gateway", "which needs no salt (", "packages/gateway/src/fs-stores.ts:207-209", "export function listPendingGatewayPairings("],
  ["gateway", "the replaced code (", "packages/gateway/src/pairing.ts:127-130", "const kept = live(persistence.load(), at).filter("],
  ["gateway", "The alphabet is", "packages/gateway/src/pairing.ts:42", "const CODE_ALPHABET = "],
  ["gateway", "typing once the runner admits the sender", "packages/gateway/src/delivery.ts:76", "const startTyping = "],
  ["gateway", "The final reply is cut by `formatChunks` at", "packages/gateway/src/delivery.ts:121", "const chunks = formatChunks(reply, max, format);"],
  ["gateway", "`formatChunks` is", "packages/gateway/src/format/markdown.ts:473-488", "export function formatChunks(\nif (format === undefined) return chunkMessage(text, max);"],
  ["gateway", "`runner.handle` takes `onProgress`", "packages/gateway/src/runner.ts:174", "async handle(event: MessageEvent, opts?: GatewayHandleOptions)"],
  ["gateway", "`runner.handle` takes `onProgress`", "packages/gateway/src/runner.ts:177", "const onProgress = opts?.onProgress;"],
  ["gateway", "`runner.handle` takes `onProgress`", "packages/gateway/src/runner.ts:152-160", "if (queuesTurns || onStart()) reply = await options.brain.runTurn({"],
  ["gateway", "cuts the final reply with `formatChunks` at", "packages/gateway/src/delivery.ts:121", "const chunks = formatChunks(reply, max, format);"],
  ["gateway", "`formatChunks` (", "packages/gateway/src/format/markdown.ts:473-488", "export function formatChunks("],
  ["gateway", "A send's missing `messageId` keeps the pump sending", "packages/gateway/src/delivery.ts:91-93", "const sent = await send(next);"],
  ["gateway", "the no-streamed-message branch", "packages/gateway/src/delivery.ts:148-150", "for (let index = 0; index < chunks.length; index += 1) {"],
  ["gateway", "The Slack, Telegram, WhatsApp and Teams channels of `omega serve` send a reply's files with `sendReplyChunks`", "packages/agent-server/src/serve/mounts/channel-send.ts:397", "export async function sendReplyChunks("],
  ["gateway", "which gives a missing `sendFile` or a refusal that is not `retryable` a not-sent notice", "packages/agent-server/src/serve/mounts/channel-send.ts:449-502", "const attempt = async (file: OutboundFile"],
  ["gateway", "passes the Slack adapter's `sendFile` at", "packages/agent-server/src/channels/slack-handler.ts:929-931", "await sendReplyChunks({"],
  ["gateway", "`@omega/agent-server` exports it at", "packages/agent-server/src/index.ts:46-57", "export {\ncreateSlackChannelHandler,"],
  ["gateway", "the `omega serve` Slack channel is built on it", "packages/agent-server/src/serve/mounts/channels-slack.ts:203-205", "handler = createSlackChannelHandler({"],
  ["gateway", "The Teams adapter's `sendFile` calls `fileRefusal` at", "packages/gateway/src/adapters/teams.ts:288-291", "const refused = fileRefusal(file);"],
  ["gateway", "the Teams channel applies `teamsFileRefusal` at", "packages/agent-server/src/serve/mounts/channels-teams.ts:199", "const reply = notice ? inbox.recordNotice(item"],
  ["gateway", "The dedupe ring and the per-session queue are in-memory, per runner", "packages/gateway/src/runner.ts:122-132", "const seen = new Set<string>();"],
  ["gateway", "A `dedupeStore` is claimed as the turn starts", "packages/gateway/src/runner.ts:142-150", "const onStart = (): boolean => {"],
  ["gateway", "`omega gateway` passes the file store", "packages/cli/src/gateway/gateway-command.ts:156", "dedupeStore: createFsGatewayDedupeStore("],
];

/** Ranges these pages cited before the code moved, or that opened or ended partway through a statement. */
const STALE = {
  bot: "gateway-command.ts:76 gateway-command.ts:84-97 gateway-sessions.ts:27-37 gateway-turn-policy.ts:19-32 telegram.ts:269-274 gateway-command.ts:125-130 gateway-config.ts:62-68 gateway-command.ts:133-141 gateway-sessions.ts:4-14 gateway-sessions.ts:40-47 gateway-sessions.ts:96-122 gateway-turn-policy.ts:122-129 chat-turn.ts:84-87 runner.ts:20-21 gateway-config.ts:34-50 gateway-command.ts:47-75 gateway-command.ts:82-103 gateway-turn-policy.ts:52-74 gateway-turn-policy.ts:78-91 gateway-turn-policy.ts:93-95 gateway-sessions.ts:77-79 agent-runtime.ts:893-908 index.test.mjs:77-80 index.test.mjs:94-107 gateway-command.ts:123-128 backend-resolution.ts:278-290 vertex-backend.ts:69-99 gateway-command.ts:115-123 telegram.ts:384-386 gateway-command.ts:53-59".split(" "),
  cookbook: "gateway-command.ts:125-131 fake-telegram-bot-api.mjs:6-7 gateway-command.ts:89-97 chat-turn.ts:10-12 gateway-sessions.ts:32-33 gateway-turn-policy.ts:19-22 chat-turn.ts:47-55 gateway-sessions.ts:27-37 gateway-sessions.ts:65-88 gateway-command.ts:82-95 gateway-turn-policy.ts:52-91 agent-runtime.ts:893-908 gateway-sessions.ts:76-79 gateway-command.ts:101-102 gateway-turn-policy.ts:93-95 gateway-turn-policy.ts:30-34 gateway-command.ts:46-58 gateway-command.ts:67-74 gateway-command.ts:87-88 gateway-command.ts:117-122 index.test.mjs:99-116 gateway-sessions.ts:12-13 telegram.ts:277 backend-resolution.ts:278-290 telegram.ts:432-483 gateway-sessions.ts:33-34 gateway-command.ts:53-59".split(" "),
  gateway: "delivery.ts:121-151 delivery.ts:75-76 delivery.ts:146-151 runner.ts:192-200 types.ts:9-40 pairing.ts:126-130 pairing.ts:41-52 runner.ts:105-117 gateway-manage.ts:153 runner.ts:163-182 framework.ts:7464-7467 fs-stores.ts:114-145 fs-stores.ts:6-10 runner.ts:119-129 pairing.ts:118-124 pairing.ts:42-52 runner.ts:139-142 delivery.ts:90-93 channel-send.ts:325-336 teams.ts:287-291 slack-handler.ts:912-914".split(" "),
};

/** The text of the sentence that `at` falls in: up to the first full stop followed by a new sentence. */
const sentenceFrom = (line, at) => {
  const end = line.slice(at).search(/\.\s+(?=[A-Z`])/);
  return end < 0 ? line.slice(at) : line.slice(at, at + end + 1);
};

/**
 * The clause a row's fragment opens: from the fragment to the end of its sentence, or to the next fragment that
 * another row on the same page gives, whichever comes first.
 */
const clauseFrom = (page, fragment, line, at) => {
  const sentence = sentenceFrom(line, at);
  let end = sentence.length;
  for (const [other, otherFragment] of CITES) {
    if (other !== page || otherFragment === "" || otherFragment === fragment) continue;
    const next = sentence.indexOf(otherFragment, fragment.length);
    if (next > 0 && next < end) end = next;
  }
  return sentence.slice(0, end);
};

const parseCite = (cite) => {
  const [file, range] = cite.split(/:(?=\d)/);
  const [start, end = start] = range.split("-").map(Number);
  return { file, start, end };
};

for (const [page, fragment, cite, first] of CITES) {
  test(`${PAGES[page]} cites ${cite} in the clause "${fragment}" and opens on ${first.split("\n")[0]}`, () => {
    const line = linesOf(PAGES[page]).find((candidate) => {
      const at = fragment === "" ? 0 : candidate.indexOf(fragment);
      if (at < 0 || (fragment === "" && !candidate.startsWith(`\`${cite}\``))) return false;
      return clauseFrom(page, fragment, candidate, at).includes(`\`${cite}\``);
    });
    assert.ok(line, `${PAGES[page]}: the clause "${fragment}" must cite ${cite}`);
    const { file, start } = parseCite(cite);
    const lines = linesOf(file);
    first.split("\n").forEach((prefix, offset) => {
      const opened = lines[start - 1 + offset]?.trim() ?? "";
      assert.ok(opened.startsWith(prefix), `${cite} line ${start + offset} reads "${opened}", not "${prefix}"`);
    });
  });
}

for (const [page, cites] of Object.entries(STALE)) {
  for (const cite of cites) {
    test(`${PAGES[page]} drops the stale range ${cite}`, () => {
      assert.equal(read(PAGES[page]).includes(`/${cite}\``), false);
    });
  }
}

const citationsOf = (page) => pageCitations(createTree(root), scanMarkdown(read(page)));

for (const key of FULLY_PINNED) {
  test(`every cite on ${PAGES[key]} has one CITES row per occurrence`, () => {
    const pinned = CITES.filter(([page]) => page === key).map(([, , cite]) => cite).sort();
    assert.deepEqual(citationsOf(PAGES[key]).map((citation) => citation.raw).sort(), pinned);
  });
}

test("no citation on the three channel pages opens on a blank, brace, comment or continuation line", () => {
  for (const page of Object.values(PAGES)) {
    for (const citation of citationsOf(page)) {
      assert.equal(citation.state, "ok", `${page}: ${citation.raw} is ${citation.state}`);
      const opened = citation.fileLines[citation.start - 1].trim();
      assert.doesNotMatch(opened, NOT_A_START, `${page}: ${citation.raw} opens on "${opened}"`);
    }
  }
});

/** Bracket depth over code lines, with strings, template literals and line comments blanked. */
const bracketWalk = (lines) => {
  let depth = 0;
  let lowest = 0;
  for (const line of lines) {
    const code = line.replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""').replace(/\/\/.*$|\/\*.*?\*\//g, "");
    for (const ch of code) {
      if ("{([".includes(ch)) depth += 1;
      else if ("})]".includes(ch)) lowest = Math.min(lowest, (depth -= 1));
    }
  }
  return { depth, lowest };
};

test("every multi-line citation on the three channel pages closes each bracket it opens and opens each it closes", () => {
  const open = [];
  for (const page of Object.values(PAGES)) {
    for (const citation of citationsOf(page)) {
      if (citation.end === citation.start) continue;
      const { depth, lowest } = bracketWalk(citation.fileLines.slice(citation.start - 1, citation.end));
      if (depth !== 0 || lowest < 0) open.push(`${page}: ${citation.raw} (depth ${depth}, lowest ${lowest})`);
    }
  }
  assert.deepEqual(open, []);
});

test("the three channel pages have no citation-lock or options-coverage record, and the lock was read", async () => {
  const result = await runAllChecks({ root, paths: Object.values(PAGES), only: ["citation", "citation-lock", "options-coverage"] });
  assert.deepEqual(result.violations.map((violation) => `${violation.file}:${violation.line} ${violation.code}`), []);
  assert.equal(result.citationLock?.skipped, false, "the citation lock was not read");
  assert.ok(result.citationLock.matched > 0, "the citation lock matched no citation");
  assert.deepEqual(result.citationLock.renumbered, [], "a citation is matched only by a renumbered lock entry");
  assert.equal(result.citationLock.stale ?? 0, 0, "the lock keeps entries that match no citation on these pages");
});

const gateway = () => read(PAGES.gateway);
const bullet = (name) => gateway().split("\n").find((line) => line.startsWith(`- \`${name}(`)) ?? "";
const BULLETS = ["delete", "draft", "sendFile", "fileRefusal"];

test("gateway.md says the final reply is cut by formatChunks, which calls chunkMessage", () => {
  assert.match(read("packages/gateway/src/delivery.ts"), /const chunks = formatChunks\(reply, max, format\);/);
  assert.match(read("packages/gateway/src/format/markdown.ts"), /export function formatChunks\([^]*?return chunkMessage\(text, max\)/);
  const text = gateway();
  assert.doesNotMatch(text, /split with `chunkMessage`|cuts the final reply with `chunkMessage`/);
  assert.match(text, /The final reply is split with `formatChunks`, which calls `chunkMessage`/);
  assert.match(text, /cuts the final reply with `formatChunks` at/);
});

test("gateway.md explains PlatformAdapter delete and draft under the fields table", () => {
  const remove = bullet("delete");
  assert.match(remove, /removes a message the adapter sent/);
  assert.match(remove, /optional/);
  assert.match(remove, /without it, that message stays/);
  assert.doesNotMatch(remove, /draft/, "a draft is not edited or deleted, so the delete bullet does not call its message one");
  const draft = bullet("draft");
  assert.match(draft, /`draftId` is a stable positive integer for one reply/);
  assert.match(draft, /the message sent at the end replaces it/);
  assert.match(draft, /`retryable` and `retryAfterMs`/);
});

test("gateway.md names createSlackChannelHandler as a sendFile caller and its export", () => {
  assert.match(read("packages/agent-server/src/index.ts"), /export \{\s*createSlackChannelHandler,/);
  assert.match(read("packages/agent-server/src/channels/slack-handler.ts"), /sendFile: file => checkpointReplacement\(adapter\.sendFile!\(/);
  const sendFile = bullet("sendFile");
  assert.match(sendFile, /The webhook registry, the Telegram poller and `deliverStreaming` send text only/);
  assert.match(sendFile, /`createSlackChannelHandler`/);
  assert.match(sendFile, /the unpublished workspace package `@omega\/agent-server` also exports/);
  assert.match(sendFile, /The Slack, Telegram, WhatsApp and Teams channels of `omega serve` call it for each file of a reply/);
  assert.doesNotMatch(sendFile, /The `omega serve` channels call it/, "the omega serve Gmail channel sends files as email attachments, not through sendFile");
  assert.doesNotMatch(sendFile, /the `omega serve` channels call it for each file of a reply\. There,/);
  assert.doesNotMatch(gateway(), /The \`omega serve\` channels and \`createSlackChannelHandler\` send/, "the serve Slack channel is createSlackChannelHandler, not a second caller");
});

test("gateway.md says onProgress is a field of runner.handle's second argument", () => {
  assert.match(read("packages/gateway/src/runner.ts"), /async handle\(event: MessageEvent, opts\?: GatewayHandleOptions\)/);
  const text = gateway();
  assert.doesNotMatch(text, /takes `onProgress` as its second argument/);
  assert.match(text, /`runner\.handle` takes `onProgress` as a field of its second argument, the `GatewayHandleOptions` object, and hands it to the brain/);
});

test("gateway.md says which sendFile refusals get a not-sent notice, and where", () => {
  const sendFile = bullet("sendFile");
  assert.match(sendFile, /In each, a refusal that is not `retryable` \(such as a missing scope\) gets a not-sent notice for that file\./);
  assert.doesNotMatch(sendFile, /a missing `sendFile`/, "each of the four channels passes the built-in adapter's sendFile, so none of them lacks it");
  assert.match(gateway(), /`sendReplyChunks` \([^)]*\), which gives a missing `sendFile` or a refusal that is not `retryable` a not-sent notice/);
});

test("gateway.md says fileRefusal is applied by the Teams adapter and the Teams channel, not read from an adapter", () => {
  assert.match(read("packages/gateway/src/adapters/teams.ts"), /const refused = fileRefusal\(file\);/);
  const refusal = bullet("fileRefusal");
  assert.doesNotMatch(refusal, /Nothing in the gateway calls it/);
  assert.match(refusal, /Nothing in the gateway reads it from an adapter\./);
  assert.match(refusal, /The Teams adapter's `sendFile` calls the same rule itself and refuses such a file with `retryable: false` before any request/);
  assert.match(refusal, /the Teams channel applies that rule \(`teamsFileRefusal`\) before it sends/);
});

test("the PlatformAdapter bullets stay within the prose length limits", async () => {
  const at = new Set(BULLETS.map((name) => linesOf(PAGES.gateway).indexOf(bullet(name)) + 1));
  const result = await runAllChecks({ root, paths: [PAGES.gateway], only: ["prose"], release: true });
  assert.deepEqual(result.violations.filter((violation) => at.has(violation.line)).map((violation) => `${violation.line} ${violation.code}`), []);
});

test("the PlatformAdapter bullets and every pinned cite's line avoid the banned words", () => {
  const BANNED = /\b(?:never|until|yet|always|still|now)\b|no longer|https?:\/\//i;
  for (const name of BULLETS) {
    assert.ok(bullet(name), `gateway.md has no \`${name}(\` bullet`);
    assert.doesNotMatch(bullet(name), BANNED, name);
  }
  for (const [page, , cite] of CITES) {
    for (const line of linesOf(PAGES[page]).filter((candidate) => candidate.includes(`\`${cite}\``))) assert.doesNotMatch(line, BANNED, `${PAGES[page]}: ${cite}`);
  }
});

describe("round 4 RED", () => {
  const changeset = ".changeset/files-out-reply-polish.md";
  test("Gmail and WhatsApp release note quotes the non-streamed failure reply", { skip: !existsSync(join(root, changeset)) }, () => {
    const paragraph = linesOf(changeset).find((line) => line.startsWith("Changed: the Gmail and WhatsApp reply"));
    assert.ok(paragraph, "the release note has a Gmail and WhatsApp paragraph");
    const reply = "I could not finish this request because something failed partway through. Send your message again to retry.";
    assert.ok(paragraph.includes(`\`${reply}\``), "the paragraph quotes the non-streamed failure reply");
    assert.doesNotMatch(paragraph, /again the same way|try rewording it/);
  });

  test("upgrading guide cites and locks the Telegram conversation key", () => {
    const page = "docs/public-docs/help/upgrading.md";
    const source = "packages/agent-server/src/serve/mounts/channels-telegram.ts";
    const clause = "The serve channel's thread key:";
    const line = linesOf(page).find((candidate) => candidate.includes(clause));
    assert.ok(line, "the upgrading guide has a serve-channel thread-key clause");
    const cites = [...line.slice(line.indexOf(clause)).matchAll(/`([^`]+)`/g)]
      .map(([, raw]) => raw).filter((raw) => raw.startsWith(`${source}:`));
    assert.equal(cites.length, 1, "the thread-key clause cites the Telegram mount once");
    const [cite] = cites;
    const { start, end } = parseCite(cite);
    const sourceLines = linesOf(source);
    assert.deepEqual(sourceLines.slice(start - 1, end).map((line) => line.trim()), [
      "// One conversation per DM chat (and topic), and per member in a group or channel. A DM keeps its pre-member key.",
      'const conversation = [config.deploymentId, "telegram", config.entryId, event.source.chatId, ownField(event.source, "threadId") ?? null];',
      'if (event.source.chatType !== "dm") conversation.push(event.source.userId);',
      'const key = createHash("sha256").update(JSON.stringify(conversation)).digest("hex");',
    ], "the citation opens on the Telegram conversation key, not transport setup");
    assert.deepEqual(readCitationLock(root, "docs/citations.lock").docs[page]?.[cite], [citedTextSignature(sourceLines, start, end)]);
  });
});
