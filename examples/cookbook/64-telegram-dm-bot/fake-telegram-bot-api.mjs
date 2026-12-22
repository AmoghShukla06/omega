/**
 * A fake Telegram Bot API for cookbook 64, loaded into the `omega gateway` process with
 * `node --import`. It replaces `fetch` in that process, so the CLI's real Telegram poller talks to
 * this file instead of api.telegram.org, and nothing leaves the machine.
 *
 *   FAKE_TELEGRAM_UPDATES   JSON array of { from, text, chat? } messages, served by the first getUpdates;
 *                           without `chat` a message is a DM, with `chat: { id, type }` it is from that chat
 *   FAKE_TELEGRAM_FIRST_MESSAGE_ID  the first message's id (default 10); the bot skips an id it already ran, so each run needs new ones
 *   FAKE_TELEGRAM_LOG       JSONL file: one line per Bot API call (method + body), and per blocked request
 *   FAKE_TELEGRAM_REJECT    "1" makes getMe answer 401 Unauthorized, the way a wrong token does
 *   FAKE_TELEGRAM_ALLOW     optional URL prefix passed to the real fetch (a local fake model server)
 *
 * Any other request is refused and logged as { blocked: url }.
 */
import { appendFileSync } from "node:fs";

const log = (entry) => appendFileSync(process.env.FAKE_TELEGRAM_LOG, `${JSON.stringify(entry)}\n`);
const updates = JSON.parse(process.env.FAKE_TELEGRAM_UPDATES ?? "[]");
const passThrough = process.env.FAKE_TELEGRAM_ALLOW;
const realFetch = globalThis.fetch;
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
let served = false;
let nextMessageId = 500;
const firstMessageId = Number(process.env.FAKE_TELEGRAM_FIRST_MESSAGE_ID ?? 10);

globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  if (passThrough && url.startsWith(passThrough)) return realFetch(input, init);
  const match = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)/.exec(url);
  if (match === null) {
    log({ blocked: url });
    throw new TypeError(`fake Telegram Bot API: blocked a request to ${url}`);
  }
  const method = match[1];
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  if (method === "getMe") {
    log({ method });
    return process.env.FAKE_TELEGRAM_REJECT === "1"
      ? json({ ok: false, error_code: 401, description: "Unauthorized" }, 401)
      : json({ ok: true, result: { id: 1, is_bot: true, username: "cookbook_64_bot" } });
  }
  if (method === "getUpdates") {
    if (!served) {
      served = true;
      const result = updates.map((update, i) => ({
        update_id: i + 1,
        message: { message_id: firstMessageId + i, from: { id: update.from, username: `user${update.from}` }, chat: update.chat ?? { id: update.from, type: "private" }, text: update.text }
      }));
      log({ method, served: result.length });
      return json({ ok: true, result });
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200)); // a long poll with nothing new
    return json({ ok: true, result: [] });
  }
  log({ method, body });
  if (method === "sendMessage") return json({ ok: true, result: { message_id: nextMessageId++ } });
  if (method === "sendChatAction" || method === "editMessageText") return json({ ok: true, result: true });
  return json({ ok: false, error_code: 404, description: `fake Bot API has no method ${method}` }, 404);
};
// Marked as a test's stand-in (the key markTestFetch from @omega/core/testing sets), so a model provider built
// with no `fetch` calls it too instead of Omega's own transport.
Object.defineProperty(globalThis.fetch, Symbol.for("omega.testing.fetch"), { value: true });
