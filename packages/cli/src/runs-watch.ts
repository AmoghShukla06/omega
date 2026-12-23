import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ProfileTokenFileError, readProfileTokenFile, type ProfileTokenHome } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import type { ProfileConnection } from "./chat/profiles.js";
import type { RunsCommandIo } from "./runs-command.js";
import {
  RemoteError, RemoteStatusError, UsageError, activeProfileConnection, bearerSource, boundedJson, hasRunConnectionFlag, jsonLine, request, runFailureOf,
  selectPair, serverUrl
} from "./runs-remote.js";
import { isPathSegment } from "./path-segment.js";

/**
 * `omega runs watch`: a live view of every run on a Studio server, one line per change. It only reads
 * GET /studio/v1/runs (status, limit and offset are the only filters the server has) and, for a run that finished while
 * watched, GET /studio/v1/runs/<id>/totals once (and GET /studio/v1/runs/<id> once more for a failed run's error, which the
 * server keeps on the run's last failed step). A followed run missing from a whole list is read on its own, at most
 * SETTLE_PER_POLL a poll: one that answers 404 is gone (counted as cancelled), one still unfinished there or unreadable
 * SETTLE_TRIES times running is named once and no longer read, until the list shows it again.
 * Exit codes: 0 ok, 1 an outage past --timeout, a refused request, or a --fail-on match, 2 a usage error, 130 Ctrl-C.
 */
export const RUNS_WATCH_USAGE = "omega runs watch [--status <s>…] [--agent <entry id>] [--interval <s>] [--until <s> | --once] [--json] [--fail-on <failed|cancelled|stalled>…] [--stall-after <s>] [--timeout <s>] [--server <url> --token-file <path>]";

/** Test seams: a clock, a sleep that ends early on abort, and the view bound. */
export interface RunsWatchDeps {
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly maxRuns?: number;
}

const MAX_VIEW = 10000, PAGE = 1000, BACKOFF_CAP_MS = 30000, SETTLE_PER_POLL = 20, SETTLE_TRIES = 3;
const STATUSES = ["queued", "running", "paused", "waiting", "interrupted", "succeeded", "failed", "cancelled"]; const READ_STATUSES = [...STATUSES, "refused"]; // plus `refused`, a run a refusal stopped (Studio's run status follows the workflow run's)
/** Finished for good. `interrupted` is not: Continue resumes it from its last checkpoint. A refused run is finished, and not a failure. */
const TERMINAL = ["succeeded", "failed", "refused", "cancelled"];
const FAIL_ON = ["failed", "cancelled", "stalled"];
const VALUE_FLAGS = ["--status", "--agent", "--project", "--interval", "--until", "--fail-on", "--stall-after", "--timeout", "--server", "--token-file"];
const REPEATABLE = ["--status", "--fail-on"];

interface Options {
  statuses: string[]; agent: string | undefined; interval: number; until: number | undefined; once: boolean; json: boolean;
  failOn: string[]; stallAfter: number | undefined; timeout: number;
}
interface Row { id: string; entry: string; workflow: string; status: string; createdAt: number; updatedAt: string }
interface Tracked {
  id: string; entry: string; status: string; createdAt: number; updatedAt: string; progressAt: number; stalled: boolean; costUsd: number;
  /** The poll it was last read on its own (-1: never), its failed reads in a row, whether it is no longer read, and whether that was named. */
  settledAt: number; failures: number; unfollowed: boolean; named: boolean;
}
interface Totals { durationMs: number; tokens: number; costUsd: number | null }

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function whole(value: string | undefined, flag: string, min: number, max: number, fallback: number | undefined): number | undefined {
  if (value === undefined) return fallback;
  requireValue(regExpTest(/^\d{1,7}(?![\s\S])/, value) && Number(value) >= min && Number(value) <= max, `${flag} must be a whole number of seconds from ${min} to ${max}.`);
  return Number(value);
}

function parse(args: readonly string[]): { options: Options; flags: Map<string, string[]> } {
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    requireValue(arg === "--once" || arg === "--json" || VALUE_FLAGS.includes(arg), `Unknown option ${printable(arg)} for omega runs watch.`);
    if (arg === "--once" || arg === "--json") { requireValue(!flags.has(arg), `${arg} must not be repeated.`); flags.set(arg, []); continue; }
    const value = args[i + 1];
    requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `${arg} needs a value.`);
    requireValue(REPEATABLE.includes(arg) || !flags.has(arg), `${arg} must not be repeated.`);
    flags.set(arg, [...(flags.get(arg) ?? []), value]); i++;
  }
  const list = (flag: string): string[] => (flags.get(flag) ?? []).flatMap((value) => value.split(",")).filter((value) => value.length > 0);
  const statuses = list("--status").map((status) => status === "waiting_for_input" ? "waiting" : status);
  requireValue(statuses.every((status) => STATUSES.includes(status)), `--status must be one of ${STATUSES.join(", ")} (or waiting_for_input).`);
  const failOn = list("--fail-on");
  requireValue(failOn.every((state) => FAIL_ON.includes(state)), `--fail-on must name ${FAIL_ON.join(", ")}.`);
  requireValue(!flags.has("--project"), "--project is not supported: the server's run list has no project filter. Use --agent to match an entry.");
  const once = flags.has("--once");
  requireValue(!(once && flags.has("--until")), "Choose one: --once or --until.");
  requireValue(!(once && failOn.includes("stalled")), "--fail-on stalled cannot be used with --once: a stall needs a watch that lasts (use --until).");
  const agent = flags.get("--agent")?.[0];
  const first = (flag: string) => flags.get(flag)?.[0];
  return { flags, options: { statuses: [...new Set(statuses)], agent, once, json: flags.has("--json"), failOn: [...new Set(failOn)],
    interval: whole(first("--interval"), "--interval", 1, 60, 2)!, until: whole(first("--until"), "--until", 1, 604800, undefined),
    stallAfter: whole(first("--stall-after"), "--stall-after", 1, 86400, undefined), timeout: whole(first("--timeout"), "--timeout", 1, 86400, 120)! } };
}

function validRow(value: unknown): Row | undefined {
  const id = field(value, "id"), status = field(value, "status"), created = field(value, "createdAt"), updated = field(value, "updatedAt");
  const entry = field(value, "entryId"), workflow = field(value, "workflowId");
  if (typeof id !== "string" || !isPathSegment(id) || id.length > 4096 || typeof status !== "string" || !READ_STATUSES.includes(status)) return undefined;
  if (typeof created !== "string" || !Number.isFinite(Date.parse(created)) || typeof updated !== "string" || !Number.isFinite(Date.parse(updated))) return undefined;
  if ((entry !== null && typeof entry !== "string") || typeof workflow !== "string") return undefined;
  return { id, entry: typeof entry === "string" && entry.length > 0 ? entry : workflow, workflow, status, createdAt: Date.parse(created), updatedAt: updated };
}

function totalsOf(answer: unknown): Totals | undefined {
  const wall = field(answer, "wallMs"), tokens = field(field(answer, "tokens"), "total"), usd = field(field(answer, "cost"), "usd");
  if (!boundedJson(answer) || typeof wall !== "number" || !Number.isFinite(wall) || wall < 0 || typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return undefined;
  if (usd !== null && !(typeof usd === "number" && Number.isFinite(usd) && usd >= 0)) return undefined;
  return { durationMs: wall, tokens, costUsd: usd };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done(); else signal.addEventListener("abort", done, { once: true });
  });
}

/** Whether a failed poll is worth retrying: a dropped or timed-out connection, or a server-side error. */
function retryable(error: unknown): boolean {
  if (error instanceof RemoteStatusError) return error.status >= 500 || error.status === 429;
  if (error instanceof UsageError || error instanceof RemoteError) return false;
  return error instanceof TypeError || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
}

const money = (usd: number): string => `$${usd.toFixed(4)}`;
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

export async function runsWatchCommand(args: readonly string[], io: RunsCommandIo, deps: RunsWatchDeps = {}): Promise<number> {
  const out = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((text: string) => void process.stdout.write(text));
  const err = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((text: string) => void process.stderr.write(text));
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const maxRuns = deps.maxRuns ?? MAX_VIEW;
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined, tokenText = "";
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  const human = (s: string, width = 400) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const guard = (text: string): string => {
    if (bearer && regExpTest(bearer, text)) throw new RemoteError("Run output withheld: it would contain the bearer token.");
    return text;
  };
  let controller: AbortController | undefined, stop: (() => void) | undefined;
  let signal = Object.hasOwn(io, "signal") ? io.signal : undefined;
  if (signal === undefined) {
    controller = new AbortController(); signal = controller.signal;
    stop = () => { controller!.abort(); };
    process.on("SIGINT", stop);
  }
  const view = new Map<string, Tracked>();
  const evicted = new Map<string, number>();
  let evictedCost = 0, boundNamed = false, capNamed = false, fatal = false, unreachableEnd = false;
  const hits = new Set<string>();
  let options: Options | undefined;
  try {
    const { options: parsed } = parse(args);
    options = parsed;
    const flagged = hasRunConnectionFlag(args), envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    let connection: ProfileConnection | undefined, profileHomes: ProfileTokenHome[] = [];
    if (!flagged && envServer === undefined) ({ connection, profileHomes } = activeProfileConnection(envFile === undefined));
    const flagValue = (flag: string): string | undefined => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
    const profileServer = connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined;
    const { raw, tokenFile, source } = selectPair(flagged ? [{ source: "flags", server: flagValue("--server"), file: flagValue("--token-file") }]
      : envServer !== undefined ? [{ source: "environment", server: envServer, file: envFile }]
        : [{ source: "environment", server: envServer, file: envFile },
          { source: "profile", server: profileServer, file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined }]);
    const url = serverUrl(raw);
    let token: string;
    try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    tokenText = token;
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    let base = regExpReplace(url.pathname, /\/+$/, "");
    base = regExpReplace(base, /\/studio\/v1(?![\s\S])/, "");

    const line = (text: string): void => out(`${guard(human(text))}\n`);
    const note = (text: string): void => err(`${guard(human(text))}\n`);
    const event = (value: Record<string, unknown>): void => out(guard(jsonLine(value, tokenText, redact)));
    const clock = (): string => new Date(now()).toISOString().slice(11, 19);
    const at = (): string => new Date(now()).toISOString();
    const get = (path: string, params?: URLSearchParams): Promise<unknown> => {
      const target = new URL(url.href); target.search = ""; target.pathname = `${base}/studio/v1/runs${path}`;
      if (params !== undefined) target.search = params.toString();
      return request(target, token, { signal: signal!, timeoutMs: 30000 });
    };

    /** Every row the server lists, newest first, and whether that is the whole list (false when cut at MAX_VIEW). */
    async function readList(): Promise<{ rows: Row[]; complete: boolean }> {
      const rows: Row[] = [];
      for (let offset = 0; rows.length < MAX_VIEW; ) {
        const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
        if (options!.statuses.length > 0) params.set("status", options!.statuses.join(","));
        const answer = await get("", params), page = field(answer, "runs"), next = field(answer, "nextOffset");
        if (!boundedJson(answer) || !Array.isArray(page) || page.length > PAGE) throw new RemoteError("Invalid run response.");
        for (const item of page) {
          const row = validRow(item);
          if (row === undefined) throw new RemoteError("Invalid run response.");
          rows.push(row);
        }
        if (next === null || next === undefined) return { rows, complete: true };
        if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= offset) throw new RemoteError("Invalid run response.");
        offset = next;
      }
      if (!capNamed) { capNamed = true; note(`the server lists more than ${MAX_VIEW} runs; only the newest ${MAX_VIEW} are watched.`); }
      return { rows, complete: false };
    }
    async function totalsFor(id: string): Promise<Totals | undefined> {
      try { return totalsOf(await get(`/${encodeURIComponent(id)}/totals`)); } catch (error) { if (signal!.aborted) throw error; return undefined; }
    }
    async function errorFor(id: string): Promise<string | undefined> {
      try { return runFailureOf(await get(`/${encodeURIComponent(id)}`)); }
      catch (error) { if (signal!.aborted) throw error; return undefined; }
    }
    const suffix = (totals: Totals | undefined): string => totals === undefined ? ""
      : ` (${(totals.durationMs / 1000).toFixed(1)} s, ${totals.tokens.toLocaleString("en-US")} tok${totals.costUsd === null ? ", unpriced" : `, ${money(totals.costUsd)}`})`;
    const measured = (totals: Totals | undefined): Record<string, unknown> => totals === undefined ? {}
      : { durationMs: totals.durationMs, tokens: totals.tokens, ...(totals.costUsd === null ? {} : { costUsd: totals.costUsd }) };

    /** A run dropped from the view is never announced or counted again; its id is kept, up to ten times the bound. */
    const dropped = new Set<string>();
    /** Successful list reads so far: runs already finished on the first one are the starting set. */
    let polls = 0;
    /**
     * A run that finished while watched: its totals (read once), its --fail-on hit, and its line. `before` is its last
     * status, or undefined for a run first seen already finished after the first list (announced here with its totals).
     */
    async function finish(run: Tracked, before: string | undefined, time: string): Promise<void> {
      const totals = await totalsFor(run.id);
      if (totals?.costUsd !== undefined && totals.costUsd !== null) run.costUsd = totals.costUsd;
      if (options!.failOn.includes(run.status)) hits.add(run.status);
      if (before === undefined) {
        // A failed run's totals ride on its failed event alone, so a sum over events counts them once.
        const shown = run.status === "failed" ? undefined : totals;
        if (options!.json) event({ event: "new", runId: run.id, entry: run.entry, status: run.status, at: at(), ...measured(shown) });
        else line(`+ ${time} ${run.id} ${run.entry} ${run.status}${suffix(shown)}`);
      }
      if (run.status === "failed") {
        const message = await errorFor(run.id);
        if (options!.json) event({ event: "failed", runId: run.id, entry: run.entry, status: run.status, at: at(), ...measured(totals), ...(message === undefined ? {} : { error: message }) });
        else line(`! ${time} ${run.id} ${run.entry} failed${message === undefined ? "" : `: ${cutForDisplay(redact(message), 200, "…")}`}`);
      } else if (before === undefined) return;
      else if (options!.json) event({ event: "status", runId: run.id, entry: run.entry, status: run.status, at: at(), ...measured(totals) });
      else line(`~ ${time} ${run.id} ${run.entry} ${before} → ${run.status}${suffix(totals)}`);
    }
    async function apply(row: Row): Promise<void> {
      {
        if (dropped.has(row.id)) return;
        if (options!.agent !== undefined && row.entry !== options!.agent && row.workflow !== options!.agent) return;
        const prev = view.get(row.id), time = clock();
        if (prev === undefined) {
          const run: Tracked = { id: row.id, entry: row.entry, status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt, progressAt: now(), stalled: false,
            costUsd: 0, settledAt: -1, failures: 0, unfollowed: false, named: false };
          view.set(row.id, run);
          // Finished between two polls: a status change like any other.
          if (polls > 0 && TERMINAL.includes(row.status)) { await finish(run, undefined, time); return; }
          if (options!.json) event({ event: "new", runId: row.id, entry: row.entry, status: row.status, at: at() });
          else line(`+ ${time} ${row.id} ${row.entry} ${row.status}`);
          // A run already finished on the first list is listed but not costed, and only --once counts it for --fail-on.
          if (options!.once && TERMINAL.includes(row.status) && options!.failOn.includes(row.status)) hits.add(row.status);
          return;
        }
        if (row.updatedAt !== prev.updatedAt) { prev.updatedAt = row.updatedAt; prev.progressAt = now(); prev.stalled = false; }
        if (row.status !== prev.status) {
          const before = prev.status; prev.status = row.status; prev.stalled = false;
          if (TERMINAL.includes(row.status)) await finish(prev, before, time);
          else if (options!.json) event({ event: "status", runId: row.id, entry: prev.entry, status: row.status, at: at() });
          else line(`~ ${time} ${row.id} ${prev.entry} ${before} → ${row.status}`);
        }
        if (options!.stallAfter !== undefined && prev.status === "running" && !prev.stalled && now() - prev.progressAt >= options!.stallAfter * 1000) {
          prev.stalled = true;
          if (options!.json) event({ event: "stalled", runId: row.id, entry: prev.entry, status: prev.status, at: at() });
          else line(`? ${time} ${row.id} ${prev.entry} stalled: running for ${Math.floor((now() - prev.progressAt) / 1000)} s with no progress`);
        }
      }
    }
    /** Stops reading a run on its own, naming it once. */
    function unfollow(run: Tracked, why: string): void {
      run.unfollowed = true;
      if (!run.named) { run.named = true; note(`${run.id} ${why}; no longer followed.`); }
    }
    /** A run that answers 404 was rolled back or deleted: it stays in the counts as cancelled. */
    function gone(run: Tracked): void {
      run.status = "cancelled"; run.stalled = false;
      if (options!.failOn.includes("cancelled")) hits.add("cancelled");
      if (options!.json) event({ event: "status", runId: run.id, entry: run.entry, status: run.status, gone: true, at: at() });
      else line(`! ${clock()} ${run.id} gone from the server (rolled back or deleted)`);
    }
    /** A followed run missing from a whole list (it left the --status filter, or was deleted) is read on its own. */
    async function settle(run: Tracked): Promise<void> {
      run.settledAt = polls;
      let answer: unknown = undefined;
      try { answer = await get(`/${encodeURIComponent(run.id)}`); }
      catch (error) {
        if (signal!.aborted) throw error;
        if (error instanceof RemoteStatusError && error.status === 404) { gone(run); return; }
      }
      const row = answer === undefined ? undefined : validRow(answer);
      if (row === undefined || row.id !== run.id) {
        run.failures += 1;
        if (run.failures >= SETTLE_TRIES) unfollow(run, `could not be read ${SETTLE_TRIES} times in a row`);
        return;
      }
      run.failures = 0;
      await apply(row);
      if (!TERMINAL.includes(run.status)) unfollow(run, `is ${run.status} but no longer in the list`);
    }
    async function observe(listed: { rows: readonly Row[]; complete: boolean }): Promise<void> {
      for (const row of listed.rows) {
        const known = view.get(row.id);
        if (known !== undefined) { known.unfollowed = false; known.failures = 0; }
        await apply(row);
      }
      if (listed.complete) {
        const present = new Set(listed.rows.map((row) => row.id));
        const missing = [...view.values()].filter((run) => !present.has(run.id) && !run.unfollowed && !TERMINAL.includes(run.status))
          .sort((a, b) => a.settledAt - b.settledAt);
        for (const run of missing.filter((_, index) => index < SETTLE_PER_POLL)) await settle(run);
      }
      polls += 1;
      if (view.size > maxRuns) {
        const old = [...view.values()].filter((run) => TERMINAL.includes(run.status)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
        const excess = view.size - maxRuns;
        for (const run of old.filter((_, index) => index < excess)) {
          view.delete(run.id); dropped.add(run.id); evicted.set(run.status, (evicted.get(run.status) ?? 0) + 1); evictedCost += run.costUsd;
        }
        while (dropped.size > maxRuns * 10) dropped.delete(dropped.values().next().value!);
        if (!boundNamed) { boundNamed = true; note(`the view holds at most ${maxRuns} runs; dropping the oldest finished runs from it.`); }
      }
    }

    // The watch: poll, then wait --interval; a failed poll waits 2, 4, 8 s (at most 30) and names the outage once.
    const started = now(), deadline = options.until === undefined ? Infinity : started + options.until * 1000;
    let outageStart: number | undefined, backoff = 0;
    while (!signal.aborted) {
      let failure: unknown, listed: { rows: Row[]; complete: boolean } | undefined;
      try { listed = await readList(); }
      catch (error) {
        if (signal.aborted) break;
        if (!retryable(error)) throw error;
        failure = error;
      }
      if (listed !== undefined) {
        // Ctrl-C during a totals, error or settle read still ends with the summary, as during the list read.
        try { await observe(listed); }
        catch (error) { if (signal.aborted) break; throw error; }
        if (outageStart !== undefined) { note(`server reachable again after ${Math.round((now() - outageStart) / 1000)} s.`); outageStart = undefined; backoff = 0; }
      }
      if (options.once && failure === undefined) break;
      if (failure !== undefined) {
        if (options.once) { fatal = true; note("server unreachable."); break; }
        if (outageStart === undefined) { outageStart = now(); note("outage: server unreachable; retrying every 2 s, doubling to at most 30 s."); }
        const unreachable = now() - outageStart;
        if (unreachable >= options.timeout * 1000) { fatal = true; note(`error: server unreachable for ${Math.round(unreachable / 1000)} s (--timeout ${options.timeout}).`); break; }
        const remaining = deadline - now();
        if (remaining <= 0) { fatal = true; unreachableEnd = true; break; }
        const delay = Math.min(BACKOFF_CAP_MS, backoff === 0 ? 2000 : backoff * 2); backoff = delay;
        await sleep(Math.min(delay, remaining), signal);
        continue;
      }
      const remaining = deadline - now();
      if (remaining <= 0) break;
      await sleep(Math.min(options.interval * 1000, remaining), signal);
    }
    if (unreachableEnd) note("error: server unreachable when the watch ended.");

    for (const run of view.values()) if (run.stalled && options.failOn.includes("stalled")) hits.add("stalled");
    const counts = new Map(evicted);
    for (const run of view.values()) counts.set(run.status, (counts.get(run.status) ?? 0) + 1);
    const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
    const cost = evictedCost + [...view.values()].reduce((sum, run) => sum + run.costUsd, 0);
    const names = [...counts.keys()].sort();
    if (options.json) event({ event: "summary", runs: total, counts: Object.fromEntries(names.map((name) => [name, counts.get(name)])), costUsd: Number(cost.toFixed(10)) });
    else line(`summary: ${plural(total, "run")}${names.length === 0 ? "" : `: ${names.map((name) => `${counts.get(name)} ${name}`).join(", ")}`}; total cost ${money(cost)}`);
    if (signal.aborted) return 130;
    return fatal || hits.size > 0 ? 1 : 0;
  } catch (error) {
    if (signal.aborted) return 130;
    const usage = error instanceof UsageError;
    const message = usage || error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    err(`error: ${bearerAll === undefined ? printable(message) : human(message)}\n`);
    return usage ? 2 : 1;
  } finally {
    if (stop !== undefined) process.off("SIGINT", stop);
  }
}
