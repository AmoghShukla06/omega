import { setPresetDecision } from "../preset-decision.js";
import { createHash } from "node:crypto";
import { registerKnownSecretValuesSource } from "@omega/core";
import { createGmailAdapter, createGmailWatch, decodeGmailPush, type GmailInboundMessage, type GmailPush } from "@omega/gateway";
import { findOperation } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import { decideServeRequest, serveActionOf, serveThreadScopeOf, serveThreadStampOf, type ServeAuthHandlers } from "../auth/actions.js";
import type { ServeUpstream } from "../proxy.js";
import type { ServeMount } from "./types.js";
import { ChannelInbox, type ChannelInboxItem } from "./channel-inbox.js";
import { createGmailApprovals } from "./channels-gmail-approvals.js";
import { recoverChannelRun } from "./channel-run-recovery.js";
import { createChannelStopHold } from "./channel-stop-hold.js";
import { createChannelRedrive } from "./channel-redrive.js";
import { isReservedCredentialEnvName } from "./channel-credential-env.js";
import { markChannelRunBody } from "./channel-run-body.js";
import { channelRunFailure, channelRunNotice, NO_ANSWER_EMPTY } from "./channel-send.js";
import { channelCancelledText, channelRunControl } from "./channel-run-control.js";

/** Trusted host configuration. OAuth credentials are startup environment references, never worker inputs. */
export interface GmailChannelConfig {
  readonly deploymentId: string; readonly entryId: string; readonly address: string;
  readonly pushAudience: string; readonly pushServiceAccount: string;
  /** Fully qualified Pub/Sub topic; when set, this mount owns watch registration and renewal. */
  readonly watchTopic?: string;
  /** Exact mailbox addresses or @domain; case-insensitive, without subdomain/suffix matching. */
  readonly allowedSenders: readonly string[];
  /**
   * Turns on email approvals, the one human-approval path besides Studio/Console. Exact mailbox addresses only (an
   * `@domain` entry is refused at startup), matched case-insensitively; each must be an individual mailbox, because a
   * group or alias delivers the code to every member, the requester included. When a run waits at an approval, each
   * address other than the one in the request's From gets a new message in a Gmail thread of its own with a one-time
   * code for that address; the requester's thread gets only a code-free waiting line. A requester who is not a listed
   * approver never receives a code. Excluding a listed approver's own address is best effort: it compares the
   * request's unverified From, so an approver who sends from another allowed address, or forges its From, is asked like
   * any other approver. Email approvals do not enforce separation of duties. A reply decides only in that approver's
   * thread, from that address, with that code. A From header can be spoofed and is not verified: unless
   * `requireAuthenticatedSender` is set, this mount does not read the Authentication-Results header, so SPF/DKIM/DMARC
   * results are not checked. The code is the authenticator, and anyone who can read an approver's thread holds it until it is
   * spent or expires; a forged approver From can trigger the five-attempt lock, which leaves the decision to Studio.
   * Absent or empty: off (the default); the run waits for a decision in Studio.
   */
  readonly allowedApprovers?: readonly string[];
  /**
   * Lifetime of one emailed approval code in milliseconds, an integer from 1000 to 86400000; default 900000 (15
   * minutes). A code never outlives its approval. An approver can reply `RESEND` for a fresh code.
   */
  readonly approvalCodeTtlMs?: number;
  /**
   * When true, an emailed approval decision (an APPROVE, REJECT or RESEND line in an approver thread) counts only if the
   * message's Authentication-Results, as stamped by Google (only the topmost Authentication-Results header, and only when its authserv-id is mx.google.com),
   * shows `dmarc=pass` with exactly one `header.from` equal to the From domain, or `spf=pass` / `dkim=pass` (one
   * `smtp.mailfrom` / `header.d`) for the From domain or a parent of it. It proves the domain, not the mailbox. Any other
   * reply gets the fixed refusal text and is not counted as a wrong attempt. "Topmost" is Gmail's header order. Default false: nothing is read and behaviour is unchanged.
   * It relies on Google's verdict for the mailbox this channel reads; it does not replace the code.
   */
  readonly requireAuthenticatedSender?: boolean;
  /**
   * How the agent's reply is sent. `"markdown"` (the default) sends a reply that holds Markdown formatting as
   * multipart/alternative: the reply text as text/plain plus an HTML part built from it, whose every tag is generated. A
   * reply with nothing to convert, approval mails and codes, and every reply with `"plain"`, go as one text/plain part.
   */
  readonly format?: "markdown" | "plain";
  /**
   * The agent's display name, as the agent signs its own replies (for example `"Lakeside Helper"`). A failed or cancelled
   * run's reply signs off with it, so it reads like the agent's other mail; without it that reply signs off `Best regards`.
   * One line of 1 to 64 characters with no control, format or line-separator character and no space at either end.
   */
  readonly displayName?: string;
  readonly clientIdRef: { readonly env: string }; readonly clientSecretRef: { readonly env: string }; readonly refreshTokenRef: { readonly env: string };
}
interface GmailChannelOptions {
  readonly upstream: ServeUpstream & { readonly token: string }; readonly auth?: ServeAuthHandlers; readonly draining: () => boolean;
  /**
   * Studio's reversible deployment stop. While it answers true, verified pushes for this mailbox get 503 `Deployment
   * stopped` before admission, which Pub/Sub treats as a negative acknowledgment and delivers again with backoff; a
   * push or message queued before the stop waits for the resume, and an approval reply decides nothing until then. The
   * mount stays open.
   */
  readonly stopped?: () => boolean;
  readonly inbox?: ChannelInbox;
  /** Trusted Google-only transport override for keyless fixtures; Studio still uses its private loopback transport. */
  readonly fetch?: typeof fetch;
}
const fault = () => new Error("Gmail channel operation failed");
const email = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
// Keep the manager's topic syntax and full-match check, including rejection of a final newline.
const watchTopic = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][A-Za-z0-9._~%+-]{2,254}$/;
// Hash inputs are string tuples; a prototype-free array preserves their JSON without inherited toJSON.
const ownJsonCopy = (parts: readonly string[]): readonly string[] => Object.setPrototypeOf([...parts], null);
// One line of 1 to 64 characters, no control, format, private-use or separator character other than a space, no space at either end.
const displayNameExec = RegExp.prototype.exec.bind(/^(?=[^\s])(?:[^\p{C}\p{Zl}\p{Zp}]){1,64}(?<=[^\s])$/u);
const hash = (parts: readonly string[]) => createHash("sha256").update(JSON.stringify(ownJsonCopy(parts))).digest("hex");
/** Resolve before starting the project worker; the factory holds credentials only in the serve process. */
export function resolveGmailChannel(config: GmailChannelConfig, env: NodeJS.ProcessEnv) {
  config = structuredClone(config);
  const names = [config.clientIdRef.env, config.clientSecretRef.env, config.refreshTokenRef.env];
  if (names.some(isReservedCredentialEnvName)) throw fault();
  if (!config.deploymentId || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(config.entryId) || !email.test(config.address) ||
    !config.pushAudience || !email.test(config.pushServiceAccount) || names.some(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) ||
    (config.watchTopic !== undefined && (typeof config.watchTopic !== "string" || watchTopic.exec(config.watchTopic)?.[0] !== config.watchTopic)) ||
    !Array.isArray(config.allowedSenders) || (config.allowedApprovers !== undefined && !Array.isArray(config.allowedApprovers)) ||
    config.allowedSenders.some(sender => typeof sender !== "string" || (!email.test(sender) && !/^@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(sender))) ||
    // Approvers receive codes, so each must be one exact mailbox: never an @domain.
    (config.allowedApprovers ?? []).some(approver => typeof approver !== "string" || !email.test(approver)) ||
    (config.requireAuthenticatedSender !== undefined && typeof config.requireAuthenticatedSender !== "boolean") ||
    (config.format !== undefined && config.format !== "markdown" && config.format !== "plain") ||
    (config.displayName !== undefined && (typeof config.displayName !== "string" || displayNameExec(config.displayName) === null)) ||
    (config.approvalCodeTtlMs !== undefined && (!Number.isSafeInteger(config.approvalCodeTtlMs) || config.approvalCodeTtlMs < 1_000 ||
      config.approvalCodeTtlMs > 86_400_000))) throw fault();
  const clientId = env[config.clientIdRef.env], clientSecret = env[config.clientSecretRef.env], refreshToken = env[config.refreshTokenRef.env];
  if (!clientId || !clientSecret || !refreshToken) throw fault();
  config = { ...config, address: config.address.toLowerCase(), allowedSenders: config.allowedSenders.map(sender => sender.toLowerCase()),
    ...(config.allowedApprovers === undefined ? {} : { allowedApprovers: config.allowedApprovers.map(approver => approver.toLowerCase()) }) };
  const held = new Set([clientId, clientSecret, refreshToken]);
  registerKnownSecretValuesSource(() => [...held]);
  return (options: GmailChannelOptions) => gmailMount(config, { clientId, clientSecret, refreshToken, hold: (value: string) => { held.add(value); } }, options);
}
/**
 * A failed or cancelled run's notice as an email body: "Hello," above it and, below it, the agent's display name when the
 * config sets one (the sign-off the agent's own replies use), else "Best regards".
 */
export const gmailRunNotice = (notice: string, displayName?: string): string => `Hello,\n\n${notice}\n\n${displayName ?? "Best regards"}`;

export function createGmailChannelMount(config: GmailChannelConfig, options: GmailChannelOptions & { readonly env?: NodeJS.ProcessEnv }) {
  return resolveGmailChannel(config, options.env ?? process.env)(options);
}
function gmailMount(config: GmailChannelConfig, credentials: { clientId: string; clientSecret: string; refreshToken: string; hold: (value: string) => void }, options: GmailChannelOptions) {
  type Payload = { kind: "push"; push: GmailPush } | { kind: "message"; message: GmailInboundMessage };
  const inbox = options.inbox ?? new ChannelInbox(), installation = hash([config.deploymentId, config.address, config.entryId]);
  const closing = new AbortController(), active = new Set<string>(), jobs = new Set<Promise<void>>();
  let queue = Promise.resolve();
  const adapter = createGmailAdapter({ address: config.address, pushAudience: config.pushAudience, pushServiceAccount: config.pushServiceAccount,
    clientId: credentials.clientId, clientSecret: credentials.clientSecret, refreshToken: credentials.refreshToken, onAccessToken: credentials.hold,
    signal: closing.signal, fetch: (url, init) => (options.fetch ?? fetch)(url, { ...init, redirect: "error" }) });
  let watchClosing = false, watchRetry: ReturnType<typeof setTimeout> | undefined;
  const onWatchError = (_code: "watch_failed" | "watch_refused") => {
    if (!watchClosing) process.stderr.write("omega serve: Gmail watch failed\n");
  };
  const watch = config.watchTopic === undefined ? undefined : createGmailWatch({
    topicName: config.watchTopic, labelIds: ["INBOX"], onError: onWatchError,
    accessToken: async () => {
      // Token refresh has the same independent budgets as watch registration and stop.
      const signal = AbortSignal.timeout(watchClosing ? 10_000 : 30_000);
      try { return await adapter.accessToken(signal); }
      catch {
        signal.throwIfAborted();
        if (!closing.signal.aborted) throw fault();
        // A coalesced delivery-owned refresh may have been aborted at delivery grace.
        return adapter.accessToken(signal);
      }
    },
    // Stop must still reach Google after delivery shutdown, so do not use the closing signal here.
    fetch: (url, init) => (options.fetch ?? fetch)(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(60_000) }),
    setTimer: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return { cancel: () => clearTimeout(timer) }; }
  });
  const startWatch = async () => {
    if (!watch || watchClosing) return;
    try { await watch.start(); }
    catch {
      if (watchClosing) return;
      onWatchError("watch_failed");
      // The manager renews successful watches; an initial failure needs an explicit start retry.
      watchRetry = setTimeout(() => { watchRetry = undefined; void startWatch(); }, 30 * 60_000); watchRetry.unref();
    }
  };
  if (watch) void startWatch();
  const sender = (value: string) => {
    const from = value.toLowerCase(), at = from.lastIndexOf("@");
    return at > 0 && (config.allowedSenders.includes(from) || config.allowedSenders.includes(from.slice(at)));
  };
  const clientFor = (from: string) => new StudioClient({
      baseUrl: `http://${options.upstream.host.includes(":") ? `[${options.upstream.host}]` : options.upstream.host}:${options.upstream.port}`, token: options.upstream.token,
      fetch: async (url, init) => {
        const method = init?.method ?? "GET", pathname = new URL(String(url)).pathname;
        const operation = findOperation(method.toLowerCase(), pathname), action = operation && serveActionOf(operation.operationId);
        if (!operation || !action) throw fault();
        const signal = operation.operationId === "joinRun" ? closing.signal : AbortSignal.any([closing.signal, AbortSignal.timeout(60_000)]);
        signal.throwIfAborted(); let onAbort!: () => void;
        try {
          const decision = await Promise.race([decideServeRequest(options.auth ?? {}, { ...action, operationId: operation.operationId, method, pathname,
            principal: { kind: "channel", id: `channel:gmail:${config.address}:${from}` } }),
            new Promise<never>((_resolve, reject) => { onAbort = () => reject(fault()); signal.addEventListener("abort", onAbort, { once: true }); })]);
          signal.throwIfAborted();
          if (!decision.allow || (method === "POST" && options.draining())) throw fault();
          // Same as the front: a create's stamp and a list's scope travel to Studio; a malformed one fails closed.
          const stamp = serveThreadStampOf(operation.operationId, decision), scope = serveThreadScopeOf(operation.operationId, decision);
          if (stamp === null || scope === null) throw fault();
          const headers = new Headers(init?.headers);
          if (stamp !== undefined) headers.set("x-omega-thread-stamp", JSON.stringify(stamp));
          if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
          markChannelRunBody(headers, operation.operationId);
          // A run this channel starts carries its actor's decision on the one assistant it uses (preset-decision.ts).
          const decide = options.upstream.presetDecision;
          await setPresetDecision(headers, decide === undefined ? undefined : (verb, path, sent) =>
            decide(options.auth, { kind: "channel", id: `channel:gmail:${config.address}:${from}` }, verb, path, sent), method, pathname, init?.body);
          return await fetch(url, { ...init, headers, redirect: "error", signal });
        } finally { signal.removeEventListener("abort", onAbort); }
      }
    });
  const enqueue = (task: () => Promise<void>) => {
    const work = queue.then(task).catch(() => { process.stderr.write("omega serve: Gmail delivery failed\n"); })
      .finally(() => { jobs.delete(work); });
    jobs.add(work); queue = work;
  };
  // The agent's replies follow `format`; approval mails stay one text/plain part.
  const replyFormat = { format: config.format === "plain" ? "plain" : "markdown" } as const, plain = { format: "plain" } as const;
  // Shared with approval continuations: commit the final text before sending it, then complete the admission.
  // The reply carries the files committed with it as attachments (see ChannelInbox.outputFiles). A reply with no text and no file says so.
  const sendReply = (message: GmailInboundMessage, item: ChannelInboxItem, text: string, files = inbox.outputFiles(item)) => adapter.reply(message, text === "" && files.length === 0 ? NO_ANSWER_EMPTY : text, { ...replyFormat, files });
  const deliver = async (item: ChannelInboxItem, message: GmailInboundMessage, output: unknown) => {
    const reply = inbox.recordOutput(item, output);
    await sendReply(message, item, reply);
    inbox.deliver(item); active.delete(item.eventId);
  };
  const deploymentStopped = () => options.stopped?.() === true;
  const approvals = createGmailApprovals(config, { clientFor, deliver, enqueue, draining: options.draining, stopped: deploymentStopped,
    unavailable: () => closing.signal.aborted, reply: (message, text) => adapter.reply(message, text, plain), send: message => adapter.send(message) });
  /**
   * True when the message's run waits at an approval: its admission stays pending until the continuation replies.
   * "held" when the deployment is stopped and the message has not started its run: it stays admitted for the resume.
   */
  const run = async (message: GmailInboundMessage, item: ChannelInboxItem<Payload>): Promise<boolean | "held"> => {
    closing.signal.throwIfAborted();
    if (!sender(message.from)) throw fault();
    if (item.output !== undefined) { await sendReply(message, item, item.output); return false; }
    if (stopHold.hold(inbox.get(item) ?? item)) return "held";
    const key = item.threadKey, client = clientFor(message.from);
    const metadata = { channelKey: key }, listed = await client.listThreads({ entry: config.entryId, metadata: JSON.stringify(metadata) });
    const thread = listed.threads[0] ?? await client.createThread({ entryId: config.entryId, metadata }, key);
    if (!thread.id || thread.entryId !== config.entryId || thread.metadata.channelKey !== key) throw fault();
    if (item.threadId !== undefined && item.threadId !== thread.id) throw fault();
    // A quoted approval mail must not hand its code to the agent, which could echo it.
    const run = await recoverChannelRun(client, inbox, item, { threadId: thread.id, entryId: config.entryId, input: approvals.redact(message.text),
      idempotencyKey: hash([key, message.id]) });
    if (!run.id || run.entryId !== config.entryId || run.threadId !== thread.id) throw fault();
    const joined = await client.join(run.id);
    if (joined.id !== run.id || joined.entryId !== config.entryId || joined.threadId !== thread.id) throw fault();
    if (await approvals.post(client, joined, message, item)) return true;
    // A failed or cancelled run that no approval handled gets one fixed reply and completes; Studio's error and output stay out of it.
    // A cancelled run whose view names who stopped it says so; without that it keeps the standard reply.
    const notice = channelCancelledText(joined.status, channelRunControl(joined)) ?? channelRunNotice(joined.status, { failure: channelRunFailure(joined), output: joined.output });
    if (notice === undefined && joined.status !== "succeeded") throw fault();
    // The notice reads as an email: a greeting and a sign-off around it, as a reply mail has. It is recorded wrapped, so a restart re-sends the same mail.
    const ended = notice === undefined ? undefined : gmailRunNotice(notice, config.displayName);
    const reply = inbox.recordOutput(item, ended ?? joined.output, ended === undefined ? undefined : { ending: true });
    await sendReply(message, item, reply);
    return false;
  };
  /** One admitted message: a reply in an approver thread, ordinary mail from an allowed sender, or nothing. */
  const handle = async (message: GmailInboundMessage, item: ChannelInboxItem<Payload>): Promise<boolean | "held"> => {
    closing.signal.throwIfAborted();
    // Only a message never started as a run can be an approval reply; a recovered run admission stays ordinary.
    if (item.output === undefined && item.runId === undefined && item.runAttempted !== true) {
      const taken = approvals.take(message);
      // Mail in an approver thread is owned by that approval: it never becomes run input.
      if (taken) { await taken(); return false; }
      // An approval reply from an approver outside any approver thread this process knows (an old thread after a
      // restart, or one closed over 24 hours ago) decides nothing and is not run input either.
      if (approvals.stale(message)) return false;
    }
    // An approver who is not an allowed sender can only answer in their approver thread; other mail is not input.
    if (!sender(message.from)) return false;
    return run(message, item);
  };
  /**
   * "held" when the deployment is stopped: the push stays admitted and the cursor stays where it was, so after the resume
   * the push reads the mailbox again with each message as received. An approval reply then still carries its code, which
   * the stored copy of a message has removed.
   */
  const sync = async (push: GmailPush, notification: ChannelInboxItem<Payload>): Promise<"held" | undefined> => {
    closing.signal.throwIfAborted();
    const historyId = inbox.getCursor("gmail", installation);
    if (historyId === undefined) { inbox.setCursor("gmail", installation, push.historyId); return undefined; }
    if (BigInt(push.historyId) <= BigInt(historyId)) return undefined;
    if (stopHold.hold(inbox.get(notification) ?? notification)) return "held";
    const history = await adapter.readHistory(historyId);
    for (const message of history.messages) {
      // An approver who is not an allowed sender is admitted only in an approver thread this process started.
      if (!sender(message.from) && !approvals.owns(message)) continue;
      // A stop that began while the history was read holds the rest of the push the same way, before anything is decided.
      if (stopHold.hold(inbox.get(notification) ?? notification)) return "held";
      // The stored copy has approval codes removed; this pass still reads the message as received.
      const item = inbox.admit<Payload>({ channel: "gmail", installation, eventId: `message:${message.id}`,
        threadKey: hash([config.deploymentId, "gmail", config.address, config.entryId, message.threadId]),
        payload: { kind: "message", message: { ...message, text: approvals.redact(message.text) } } }, notification);
      // A message whose run waits at an approval is owned by that approval until its continuation replies.
      if (item.state !== "admitted" || active.has(item.eventId)) continue;
      if (item.payload.kind !== "message" || item.payload.message.id !== message.id) throw fault();
      // A held message stays admitted, and not active, until the stop lifts.
      const outcome = await handle(message, item);
      if (outcome === true) active.add(item.eventId); else if (outcome === false) inbox.deliver(item);
    }
    inbox.setCursor("gmail", installation, history.historyId);
    return undefined;
  };
  const schedule = (item: ChannelInboxItem<Payload>) => {
    if (item.state !== "admitted" || active.has(item.eventId)) return;
    active.add(item.eventId);
    enqueue(async () => {
      // A waiting approval remains active in this process, but admitted in the inbox for restart recovery.
      let waiting = false;
      try {
        // A recovered push may have delivered this message earlier in the same mailbox queue.
        const current = inbox.get(item);
        if (!current || current.state !== "admitted") return;
        let outcome: boolean | "held" = false;
        if (current.payload.kind === "push") { if (await sync(current.payload.push, current) === "held") outcome = "held"; }
        else outcome = await handle(current.payload.message, current);
        waiting = outcome === true;
        if (outcome === false) inbox.deliver(current);
      } catch (error) { redrive.failed(item); throw error; }
      finally { if (!waiting) active.delete(item.eventId); }
    });
  };
  const stopHold = createChannelStopHold<Payload>(deploymentStopped, held => { const current = inbox.get(held); if (current) schedule(current); }, options.draining);
  const redrive = createChannelRedrive<Payload>(schedule, { inbox, draining: options.draining, stopped: deploymentStopped, hold: item => stopHold.hold(item) });
  for (const item of inbox.pending<Payload>("gmail", installation)) schedule(item);
  const mount = {
    name: "channels-gmail", matches: ({ method, pathname }) => method === "POST" && pathname === `/channels/gmail/${config.entryId}`,
    access: () => "open",
    async handle(c) {
      const reply = (status: number, body: unknown) => c.sendJson(status, body, false, { ...c.cors });
      const timer = setTimeout(() => c.req.destroy(), 2_500); timer.unref();
      try {
        if (!await adapter.verifyPush(c.req.headers.authorization)) { c.req.resume(); reply(401, { error: "Invalid push authentication" }); return; }
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of c.req.iterator({ destroyOnReturn: false })) {
          size += Buffer.byteLength(chunk);
          if (size > 200_000) { c.req.resume(); reply(413, { error: "Request too large" }); return; }
          chunks.push(Buffer.from(chunk));
        }
        const push = decodeGmailPush(Buffer.concat(chunks).toString("utf8"));
        if (!push) { reply(400, { error: "Invalid Gmail push" }); return; }
        if (push.emailAddress !== config.address) { reply(403, { error: "Mailbox not permitted" }); return; }
        if (options.draining() || closing.signal.aborted) { reply(503, { error: "Server draining" }); return; }
        if (deploymentStopped()) { reply(503, { error: "Deployment stopped" }); return; }
        let item: ChannelInboxItem<Payload>;
        try { item = inbox.admit<Payload>({ channel: "gmail", installation, eventId: `push:${push.historyId}`,
          threadKey: installation, payload: { kind: "push", push } }); }
        catch { reply(503, { error: "Channel inbox unavailable" }); return; }
        reply(200, { ok: true });
        schedule(item);
      } catch { c.req.resume(); if (!c.res.headersSent && !c.res.destroyed) reply(400, { error: "Invalid Gmail request" }); }
      finally { clearTimeout(timer); }
    }
  } satisfies ServeMount;
  // A job can queue an approval continuation; settle until no work remains.
  const settled = async () => { while (jobs.size > 0) await Promise.all([...jobs]); };
  return Object.assign(mount, { settled, close: async (graceMs: number) => {
    redrive.close(); watchClosing = true; clearTimeout(watchRetry); stopHold.close();
    const stopped = watch?.stop();
    const timer = setTimeout(() => closing.abort(), graceMs); timer.unref();
    try { await Promise.all([settled(), stopped]); } finally { clearTimeout(timer); closing.abort(); approvals.clear(); }
  } });
}
