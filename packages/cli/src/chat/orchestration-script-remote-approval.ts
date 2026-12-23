/**
 * A chat script approval on the Studio approvals surface. When a session records orchestration-script runs to an Omega
 * server (OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE), a script that waits on its terminal card is also registered
 * there (`POST /studio/v1/script-approvals`) so the Console can show and decide it. The first decision settles it:
 * the terminal card and the server race, and the server keeps one winner through its compare-and-set.
 *
 * What the server receives: the session id, a per-approval nonce, the sha256 of the text registered, a time to live,
 * and a subject (a head line, byte and line counts, and that text when it can be shown masked). The chat gate registers
 * the terminal card's whole body (the script with its args, limits and run target), so a Console approver decides on
 * what the terminal shows and the decision is bound to all of it. Environment values and the token never travel in a
 * body; the token is only the bearer header. The server records decisions; this process runs the script.
 *
 * The CLI package does not depend on @omega/studio-protocol, so the route names and field names are mirrored here.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { serverUrl } from "../runs-remote.js";
import { safeTuiText } from "./tui/error-safety.js";
import { isPathSegment } from "../path-segment.js";

export const SCRIPT_APPROVAL_TEXT_LIMIT = 16384;
export const SCRIPT_APPROVAL_DEFAULT_TTL_MS = 600_000;
const REGISTER_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;
const WAIT_MS = 25_000;
const TTL_MIN_MS = 1_000;
const TTL_MAX_MS = 86_400_000;
const IGNORED_ANSWER_PAUSE_MS = 1_000;
const DENIED_IN_TERMINAL = "Denied in the terminal";
const DISPLAY_MAX = 200;

/** OMEGA_TUI_APPROVAL_TIMEOUT_MS when a positive integer, else SCRIPT_APPROVAL_DEFAULT_TTL_MS. */
export function scriptApprovalTtlMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.OMEGA_TUI_APPROVAL_TIMEOUT_MS;
  if (typeof raw === "string" && /^[0-9]+$/u.test(raw.trim())) {
    const value = Number(raw.trim());
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return SCRIPT_APPROVAL_DEFAULT_TTL_MS;
}

/** The record subject: the card's head line, the counts, and the masked text or why it is withheld. */
export function scriptApprovalSubject(script: string, name?: string): {
  label: string; bytes: number; lines: number; text?: string; textWithheld?: "too_large" | "unmaskable"; name?: string;
} {
  const bytes = Buffer.byteLength(script, "utf8");
  const lines = script.split("\n").length;
  const label = `Orchestration script · ${bytes} bytes · ${lines} ${lines === 1 ? "line" : "lines"}`;
  let shown: { text: string } | { textWithheld: "too_large" | "unmaskable" };
  if (bytes > SCRIPT_APPROVAL_TEXT_LIMIT) shown = { textWithheld: "too_large" };
  else {
    let masked: string | undefined;
    try { masked = safeTuiText(script); } catch { masked = undefined; }
    shown = masked === script ? { text: script } : { textWithheld: "unmaskable" };
  }
  return { label, bytes, lines, ...shown, ...(name !== undefined && name.length > 0 ? { name } : {}) };
}

export interface RemoteScriptDecision {
  readonly approvalId: string;
  readonly subjectSha256: string;
  readonly decision: "approve" | "deny";
  readonly surface: "console" | "terminal";
  /** The decider's display, from the server's record. */
  readonly display: string;
  readonly reason?: string;
}

export interface RemoteScriptApproval {
  readonly id: string;
  readonly ttlMs: number;
  readonly subjectSha256: string;
  /**
   * Long-polls /wait. Resolves with the server decision only when the answer names this id, this session nonce and
   * `expectedSha256` (the sha of the exact bytes about to run); a mismatching answer is ignored (keeps waiting).
   * Resolves undefined when withdrawn or expired, when the signal aborts, or after two failed requests in a row.
   */
  waitForDecision(expectedSha256: string, signal: AbortSignal): Promise<RemoteScriptDecision | undefined>;
  /**
   * The terminal's answer through the server's compare-and-set. Returns the winning decision (the Console's when it
   * was first), or `{ disconnected: true }` when the server did not answer.
   */
  decideFromTerminal(decision: "approve" | "deny", reason?: string): Promise<RemoteScriptDecision | { readonly disconnected: true }>;
  /** Best effort; does not throw. */
  withdraw(reason: "chat_ended" | "cancelled" | "disconnected"): Promise<RemoteScriptDecision | void>;
}

export interface OrchestrationScriptRemoteApprovals {
  /** Registers the waiting script. Undefined when the server did not take it (the terminal works alone). */
  register(input: {
    readonly sessionId: string;
    readonly script: string;
    readonly name?: string;
    readonly threadId?: string;
    readonly ttlMs?: number;
  }): Promise<RemoteScriptApproval | undefined>;
  /** Withdraws every still-pending approval this session registered (chat end). */
  close(): Promise<void>;
}

export interface CreateOrchestrationScriptRemoteApprovalsInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly notice: (line: string) => void;
  readonly now?: () => number;
  readonly readFile?: (path: string) => string | Promise<string>;
  readonly randomBytes?: (size: number) => Uint8Array;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function own(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}
function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
/** A display name from the server, made printable and short before the terminal shows it. */
function printable(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  const plain = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "").replace(/\u001b[@-_]/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, " ")
    .replace(/\s+/gu, " ").trim();
  const points = Array.from(plain);
  const clipped = points.length > DISPLAY_MAX ? `${points.slice(0, DISPLAY_MAX - 1).join("")}…` : plain;
  return clipped.length > 0 ? clipped : "unknown";
}
/** A reason from the server: control, ANSI, OSC and bidi characters removed, one line, at most 500 characters. */
export function safeRemoteReason(value: unknown): string {
  let text = typeof value === "string" ? value : "";
  text = text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/gu, "").replace(/\u009d[^\u0007\u009c]*(?:\u0007|\u009c)?/gu, "");
  const plain = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "").replace(/\u001b[@-_]/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, " ")
    .replace(/\s+/gu, " ").trim();
  const points = Array.from(plain);
  return points.length > 500 ? `${points.slice(0, 499).join("")}…` : plain;
}
function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

interface Answer { readonly status: number; readonly body: unknown }

/** Null when OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE are both unset or invalid (the recorder's rules). */
export function createOrchestrationScriptRemoteApprovals(input: CreateOrchestrationScriptRemoteApprovalsInput): OrchestrationScriptRemoteApprovals | null {
  const { env } = input;
  const rawServer = nonEmpty(env.OMEGA_RUNS_SERVER);
  const tokenFile = nonEmpty(env.OMEGA_RUNS_TOKEN_FILE);
  if (rawServer === undefined || tokenFile === undefined) return null;
  let server: string;
  try {
    const url = serverUrl(rawServer);
    server = `${url.origin}${url.pathname.replace(/\/+$/u, "").replace(/\/studio\/v1$/u, "")}`;
  } catch {
    return null;
  }
  const read = input.readFile ?? ((file: string) => readFile(file, "utf8"));
  const random = input.randomBytes ?? ((size: number) => new Uint8Array(globalThis.crypto.getRandomValues(new Uint8Array(size))));
  const notice = (line: string): void => { try { input.notice(line); } catch { /* a notice sink that fails changes nothing */ } };
  let token: Promise<string | undefined> | undefined;
  let told = false;
  const readToken = (): Promise<string | undefined> => {
    token ??= (async () => {
      try {
        const text = (await read(tokenFile)).trim();
        if (text.length > 0 && !/\s/u.test(text)) return text;
      } catch { /* reported by the recorder without the path's content */ }
      return undefined;
    })();
    return token;
  };
  const pending = new Set<RemoteScriptApproval>();

  /** One POST; undefined when the server did not answer in time or the token is unusable. */
  const post = async (path: string, body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Answer | undefined> => {
    const bearer = await readToken();
    if (bearer === undefined) return undefined;
    const timeout = AbortSignal.timeout(timeoutMs);
    const abort = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), timeoutMs + 250);
      timer.unref?.();
      onAbort = () => reject(new Error("aborted"));
      abort.addEventListener("abort", onAbort, { once: true });
    });
    guard.catch(() => undefined);
    try {
      const response = await Promise.race([
        input.fetch(`${server}/studio/v1/script-approvals${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(body),
          redirect: "manual",
          signal: abort
        }),
        guard
      ]);
      let parsed: unknown;
      try { parsed = await Promise.race([response.json(), guard]); } catch { parsed = undefined; }
      return { status: response.status, body: parsed };
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) abort.removeEventListener("abort", onAbort);
    }
  };

  const decisionFrom = (id: string, sha: string, resolution: unknown): RemoteScriptDecision | undefined => {
    const decision = own(resolution, "decision");
    if (decision !== "approve" && decision !== "deny") return undefined;
    const surface = own(resolution, "surface") === "terminal" ? "terminal" : "console";
    const reason = safeRemoteReason(own(resolution, "reason"));
    return {
      approvalId: id, subjectSha256: sha, decision, surface,
      display: printable(own(own(resolution, "actor"), "display")),
      ...(reason.length > 0 ? { reason } : {})
    };
  };

  return {
    async register(request) {
      if (request.sessionId.length === 0 || request.sessionId.length > 200) return undefined;
      const ttlMs = Math.min(TTL_MAX_MS, Math.max(TTL_MIN_MS, Math.trunc(request.ttlMs ?? scriptApprovalTtlMs(env))));
      const sessionNonce = base64url(random(32));
      const subjectSha256 = sha256Hex(request.script);
      const answer = await post("", {
        sessionId: request.sessionId, sessionNonce, subjectSha256, ttlMs,
        subject: scriptApprovalSubject(request.script, request.name),
        ...(request.threadId !== undefined ? { threadId: request.threadId } : {})
      }, REGISTER_TIMEOUT_MS);
      const id = answer !== undefined && answer.status === 201 ? own(own(answer.body, "approval"), "id") : undefined;
      if (typeof id !== "string" || !isPathSegment(id)) {
        if (!told) {
          told = true;
          notice(`Studio at ${server} did not take the script approval${answer === undefined ? "" : ` (HTTP ${answer.status})`}; the terminal card decides alone.`);
        }
        return undefined;
      }
      const path = `/${encodeURIComponent(id)}`;
      let settled = false;
      const approval: RemoteScriptApproval = {
        id, ttlMs, subjectSha256,
        async waitForDecision(expectedSha256, signal) {
          let failures = 0;
          while (!signal.aborted) {
            const got = await post(`${path}/wait`, { sessionNonce, subjectSha256, waitMs: WAIT_MS }, WAIT_MS + REQUEST_TIMEOUT_MS, signal);
            if (signal.aborted) return undefined;
            if (got === undefined || got.status !== 200) {
              failures += 1;
              if (failures >= 2) return undefined;
              continue;
            }
            failures = 0;
            const body = got.body;
            const status = own(body, "status");
            const named = own(body, "approvalId") === id && own(body, "sessionNonce") === sessionNonce && own(body, "subjectSha256") === expectedSha256;
            if (named && status === "resolved") {
              const decided = decisionFrom(id, expectedSha256, own(body, "resolution"));
              if (decided !== undefined) { settled = true; return decided; }
            }
            if (named && status === "withdrawn") { settled = true; return undefined; }
            if (status !== undefined && status !== "pending") await pause(IGNORED_ANSWER_PAUSE_MS, signal);
          }
          return undefined;
        },
        async decideFromTerminal(decision, reason) {
          const given = decision === "deny" ? (reason !== undefined && reason.trim().length > 0 ? reason : DENIED_IN_TERMINAL) : reason;
          const got = await post(`${path}/decide`, {
            sessionNonce, subjectSha256, decision, ...(given !== undefined ? { reason: given } : {})
          }, REQUEST_TIMEOUT_MS);
          if (got !== undefined && got.status === 200) {
            const decided = decisionFrom(id, subjectSha256, own(own(got.body, "approval"), "resolution"));
            if (decided !== undefined) { settled = true; return decided; }
          }
          if (got !== undefined && got.status === 409) {
            // Another decision won; read it through the registrant's wait.
            const read = await post(`${path}/wait`, { sessionNonce, subjectSha256, waitMs: 0 }, REQUEST_TIMEOUT_MS);
            if (read !== undefined && read.status === 200 && own(read.body, "status") === "resolved") {
              const decided = decisionFrom(id, subjectSha256, own(read.body, "resolution"));
              if (decided !== undefined) { settled = true; return decided; }
            }
          }
          return { disconnected: true };
        },
        async withdraw(reason) {
          if (settled) return;
          settled = true;
          pending.delete(approval);
          const got = await post(`${path}/withdraw`, { sessionNonce, reason }, REQUEST_TIMEOUT_MS);
          // A record already resolved on the server answers with its resolution; that decision stands.
          if (got !== undefined && got.status === 200) {
            const record = own(got.body, "approval");
            if (own(record, "status") === "resolved" && own(record, "id") === id && own(record, "subjectSha256") === subjectSha256) {
              return decisionFrom(id, subjectSha256, own(record, "resolution"));
            }
          }
          return undefined;
        }
      };
      pending.add(approval);
      return approval;
    },
    async close() {
      const open = [...pending];
      pending.clear();
      await Promise.all(open.map((approval) => approval.withdraw("chat_ended").catch(() => undefined)));
    }
  };
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}

export interface ScriptApprovalRaceOutcome {
  readonly approved: boolean;
  readonly surface: "console" | "terminal";
  /** Who decided (the server's display; undefined for a local terminal decision after a disconnect). */
  readonly display?: string;
  readonly reason?: string;
  /** "timed_out" when the TTL passed with no decision; "interrupted"/"denied"/"no_interactive_channel" from the card. */
  readonly cause?: "denied" | "interrupted" | "timed_out" | "no_interactive_channel";
}

type TerminalAnswer = { readonly approved: boolean; readonly cause?: "denied" | "interrupted" | "timed_out" | "no_interactive_channel" };

/**
 * First decision wins: runs the terminal card against the server's wait. A server decision first aborts the card and
 * writes "Decided in Console by <display>" (a deny adds ": denied: <reason>"). A terminal answer first goes through
 * the server's compare-and-set; when the Console won it, that decision is used. A dropped connection withdraws the
 * record and the terminal answer stands. The TTL closes the card and withdraws the record. Before an approval is
 * returned, the decided sha256 is checked against the exact script about to run.
 */
export async function raceOrchestrationScriptApproval(input: {
  readonly approval: RemoteScriptApproval;
  readonly currentScript: () => string;
  readonly terminal: (signal: AbortSignal) => Promise<TerminalAnswer>;
  readonly write: (line: string) => void;
  readonly setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}): Promise<ScriptApprovalRaceOutcome> {
  const { approval } = input;
  const card = new AbortController();
  const wait = new AbortController();
  const setTimer = input.setTimer ?? ((fn: () => void, ms: number) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return { cancel: () => clearTimeout(handle) };
  });
  const sha = (): string => sha256Hex(input.currentScript());
  let detached = false;
  let detachedWithdraw: Promise<RemoteScriptDecision | void> | undefined;
  type First =
    | { readonly from: "server"; readonly decision: RemoteScriptDecision | undefined }
    | { readonly from: "terminal"; readonly answer: TerminalAnswer }
    | { readonly from: "ttl" };
  const serverSide = approval.waitForDecision(sha(), wait.signal).then((decision): First => ({ from: "server", decision }));
  const terminalSide = input.terminal(card.signal).then((answer): First => ({ from: "terminal", answer }), (): First => ({ from: "terminal", answer: { approved: false, cause: "interrupted" } }));
  let expire: (() => void) | undefined;
  const ttlSide = new Promise<First>((resolve) => { expire = () => resolve({ from: "ttl" }); });
  const timer = setTimer(() => expire?.(), approval.ttlMs);
  const stop = (): void => { timer.cancel(); wait.abort(); };
  const closed = async (decision: RemoteScriptDecision): Promise<ScriptApprovalRaceOutcome> => {
    stop();
    const where = decision.surface === "console" ? "Console" : "terminal";
    input.write(decision.decision === "approve"
      ? `Decided in ${where} by ${decision.display}`
      : `Decided in ${where} by ${decision.display}: denied: ${decision.reason !== undefined && safeRemoteReason(decision.reason).length > 0 ? safeRemoteReason(decision.reason) : "no reason given"}`);
    return verified({
      approved: decision.decision === "approve", surface: decision.surface, display: decision.display,
      ...(decision.reason !== undefined ? { reason: safeRemoteReason(decision.reason) } : {}),
      ...(decision.decision === "deny" ? { cause: "denied" as const } : {})
    }, decision.subjectSha256);
  };
  const verified = (outcome: ScriptApprovalRaceOutcome, decidedSha: string): ScriptApprovalRaceOutcome => {
    if (!outcome.approved) return outcome;
    if (decidedSha === sha()) return outcome;
    return { approved: false, surface: outcome.surface, reason: "script changed after the approval", cause: "denied" };
  };

  // The server side may resolve with no decision (withdrawn, or the connection dropped); then the terminal decides alone.
  let serverDone: Promise<First> = serverSide;
  for (;;) {
    const first = await Promise.race([serverDone, terminalSide, ttlSide]);
    if (first.from === "server") {
      if (first.decision !== undefined) {
        card.abort();
        // The Console decision, bound to this approval, nonce and the bytes about to run (the wait checked them).
        return await closed(first.decision);
      }
      if (!detached) {
        detached = true;
        detachedWithdraw = Promise.resolve(approval.withdraw("disconnected")).catch(() => undefined);
      }
      // A record the server already resolved answers the withdraw with its decision; that decision wins.
      serverDone = (detachedWithdraw ?? Promise.resolve()).then((got) => got ?? undefined).then((got) =>
        got === undefined ? new Promise<First>(() => undefined) : ({ from: "server", decision: got }) as First);
      continue;
    }
    if (first.from === "ttl") {
      card.abort();
      stop();
      await approval.withdraw("cancelled");
      return { approved: false, surface: "terminal", cause: "timed_out" };
    }
    // The terminal answered first.
    const { answer } = first;
    if (answer.cause === "interrupted" || answer.cause === "no_interactive_channel" || answer.cause === "timed_out") {
      stop();
      await approval.withdraw("cancelled");
      return { approved: false, surface: "terminal", cause: answer.cause };
    }
    if (detached) {
      const late = await detachedWithdraw;
      if (late !== undefined && late !== null && typeof late === "object") {
        card.abort();
        return await closed(late);
      }
      stop();
      return verified({
        approved: answer.approved, surface: "terminal",
        ...(answer.approved ? {} : { reason: DENIED_IN_TERMINAL, cause: "denied" as const })
      }, sha());
    }
    const winner = await approval.decideFromTerminal(answer.approved ? "approve" : "deny", answer.approved ? undefined : DENIED_IN_TERMINAL);
    if ("disconnected" in winner) {
      const late = await approval.withdraw("disconnected");
      if (late !== undefined && late !== null && typeof late === "object") return await closed(late);
      stop();
      return verified({
        approved: answer.approved, surface: "terminal",
        ...(answer.approved ? {} : { reason: DENIED_IN_TERMINAL, cause: "denied" as const })
      }, sha());
    }
    if (winner.surface === "terminal" && (winner.decision === "approve") === answer.approved) {
      stop();
      return verified({
        approved: answer.approved, surface: "terminal", display: winner.display,
        ...(answer.approved ? {} : { reason: winner.reason ?? DENIED_IN_TERMINAL, cause: "denied" as const })
      }, winner.subjectSha256);
    }
    // The Console won the compare-and-set.
    return await closed(winner);
  }
}
