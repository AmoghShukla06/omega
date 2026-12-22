// Installed next to the deployed @omega/agent-harness dist and node_modules.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

// A path in front of the model relay can reset a reused idle connection before the response headers arrive
// (UND_ERR_SOCKET), however long a Keep-Alive timeout the server advertises. Anthropic calls therefore use their
// own pool that closes idle connections within 2 s. Only these calls use it: the process dispatcher, its proxy
// settings and all other traffic are unchanged, and a dispatcher that is not Node's plain Agent stays in charge.
// The entry expects Node's unconfigured default Agent; the pool is chosen once, when the provider is built.
function shortKeepAliveFetch(idleTimeoutMs) {
  try {
    void new Headers(); // Node creates its default dispatcher when its fetch implementation first loads.
    const legacy = globalThis[Symbol.for("undici.globalDispatcher.1")];
    const backing = globalThis[Symbol.for("undici.globalDispatcher.2")]; // undici 8 (Node 26) wraps it at the key above.
    const raw = backing ?? legacy;
    if (raw?.constructor?.name !== "Agent" || (backing && legacy?.constructor?.name !== "Dispatcher1Wrapper")) return undefined;
    const dispatcher = new raw.constructor({ keepAliveTimeout: 1_000, keepAliveMaxTimeout: 2_000,
      headersTimeout: idleTimeoutMs, bodyTimeout: idleTimeoutMs });
    const nodeFetch = globalThis.fetch;
    return (input, init) => nodeFetch(input, { ...init, dispatcher });
  } catch {
    return undefined; // An unknown runtime shape keeps the default transport.
  }
}

// Published route windows, not backend probes. Output caps vary by endpoint (see README);
// leave parallel_tool_calls absent so the route keeps its tool-concurrency policy.
const harborRoutes = new Map([
  // https://openrouter.ai/compare/deepseek/deepseek-v4.1-flash · https://api-docs.deepseek.com/guides/thinking_mode#tool-calls
  ["openai/deepseek/deepseek-v4.1-flash", { contextTokens: 1_048_576, replayReasoningContent: true }],
  // https://openrouter.ai/compare/z-ai/glm-5.3-flash · https://docs.z.ai/guides/capabilities/thinking-mode
  ["openai/z-ai/glm-5.3-flash", { contextTokens: 1_048_576, replayReasoningContent: true }],
]);

const ROUTE_SWITCHES = {
  window: {
    envNames: ["OMEGA_HARBOR_WINDOW"], acceptsCount: true,
    invalid: ["invalid_harbor_window", "Harbor window expects on, off or a positive safe integer."],
    conflict: ["conflicting_harbor_window", "Harbor window switches disagree."],
  },
  "replay-reasoning": {
    envNames: ["OMEGA_HARBOR_REPLAY_REASONING", "OMEGA_HARBOR_REPLAY_REASONING_CONTENT"],
    invalid: ["invalid_harbor_replay", "Harbor reasoning replay expects on or off."],
    conflict: ["conflicting_harbor_replay", "Harbor reasoning replay switches disagree."],
  },
};

class HarborSwitchError extends Error {
  constructor([errorClass, message]) {
    super(message);
    this.errorClass = errorClass;
  }
}

function routeSwitch(name, tokens, env) {
  const { envNames, acceptsCount, invalid, conflict } = ROUTE_SWITCHES[name];
  const flags = tokens.filter((token) => token.kind === "option" && token.name === name).map((token) => token.value);
  const supplied = [...flags, ...envNames.map((key) => env[key]).filter((value) => value !== undefined)];
  if (supplied.length === 0) return undefined;
  const normalized = supplied.map((value) => {
    if (value === "on" || value === "off") return value;
    if (acceptsCount && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
    throw new HarborSwitchError(invalid);
  });
  if (normalized.some((value) => value !== normalized[0])) throw new HarborSwitchError(conflict);
  return { source: flags.length === 0 ? "env" : "flag", value: normalized[0] };
}

function harborRouteSettings(model, tokens, env) {
  const table = harborRoutes.get(model);
  const window = routeSwitch("window", tokens, env);
  const replay = routeSwitch("replay-reasoning", tokens, env);
  const windowMax = !table || window?.value === "off" ? undefined
    : typeof window?.value === "number" ? window.value : table.contextTokens;
  const replayReasoningContent = !table ? undefined : replay ? replay.value === "on" : table.replayReasoningContent;
  return { table, window, replay, windowMax, replayReasoningContent };
}

// Match Core's isDirectOpenRouter: parsed or respelled URLs do not get the provider's direct-route behavior.
const isDirectOpenRouter = (vendor, baseUrl) => vendor === "openai" && baseUrl.replace(/\/$/, "") === "https://openrouter.ai/api/v1";

// Match Core's replaysReasoning, including the DeepSeek R1 exception.
function effectiveReplay(route, vendor, model, directOpenRouter) {
  if (vendor === "anthropic") return { enabled: true, source: "default" }; // Messages replays its own signed thinking blocks.
  if (route.replayReasoningContent === undefined) return { enabled: model !== "deepseek-reasoner", source: "default" };
  if (!route.replayReasoningContent && directOpenRouter) return { enabled: true, source: "provider" };
  return { enabled: route.replayReasoningContent, source: route.replay?.source ?? "table" };
}

function routeWarning(route, directOpenRouter, audit) {
  const reasons = [];
  if (!route.table && (route.window || route.replay)) {
    reasons.push("Harbor route switches are ignored for an unlisted model; use an exact route-table model ID.");
  }
  if (directOpenRouter && route.replay?.value === "off" && audit.replay.enabled) {
    reasons.push(audit.replay.source === "provider"
      ? "Direct OpenRouter forces reasoning replay on; the off switch is ignored."
      : "Reasoning replay is on by default for this direct OpenRouter route.");
  }
  if (route.windowMax !== undefined && audit.window.contextTokens === null) {
    reasons.push("The profile has no context manager, and Core's overflow guard needs at least 1,024 tokens; the window switch does not set an initial request limit.");
  }
  return reasons.length > 0 ? `omega: warning: ${reasons.join(" ")}` : undefined;
}

// Match Core's ContextOverflowGuard initial window: input limit first, then context, each at least 1,024 tokens.
function overflowWindow(provider) {
  return [provider.limits?.inputTokens?.value, provider.limits?.contextTokens?.value]
    .find((tokens) => Number.isSafeInteger(tokens) && tokens >= 1_024);
}

function effectiveWindow(route, manager, provider, modelContextWindow) {
  const guard = manager ? undefined : overflowWindow(provider);
  const recorded = (tokens) => manager ? { contextTokens: tokens } : guard === undefined
    ? { contextTokens: null, configuredContextTokens: tokens } : { contextTokens: guard };
  if (route.windowMax !== undefined) return { ...recorded(route.windowMax), source: route.window?.source ?? "table" };
  const fallback = manager?.windowMax === undefined ? modelContextWindow(provider) : { tokens: manager.windowMax, source: "profile" };
  return { ...recorded(fallback.tokens), source: "default", basis: guard === undefined ? fallback.source : "route",
    ...(route.table && route.window?.value === "off" ? { override: route.window } : {}) };
}

const withFetch = (fetch) => fetch === undefined ? {} : { fetch };
// Set once @omega/core loads; until then (and if masking throws) no message text is published.
let redactText = () => "error details withheld";
function maskedMessage(text) {
  try { return redactText(text).slice(0, 1000); } catch { return "error details withheld"; }
}
const counter = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const VERDICTS = Object.freeze(["verified", "refuted", "unverified"]);

// Team flags, for a profile that runs a flat society (`--profile society`): the integrating step's mode, the caller's parts, the
// width and the seats. See readSocietyParts and societyResultFields.
const SOCIETY_OPTIONS = Object.freeze(["society-integrator", "society-parts-file", "society-parts-sha256", "society-width", "society-seats"]);
const SOCIETY_MAX_WIDTH = 32; // the harness's cap on maxConcurrentSubtasks (core's OMEGA_FAN_OUT_MAX_CONCURRENCY)
const SOCIETY_MAX_PARTS = 20; // the harness's cap on SocietyConfig.parts (core's default maxSubtaskRuns)
const SOCIETY_MAX_SEATS = 20; // the harness's cap on SocietyConfig.seats (HARNESS_SOCIETY_MAX_SEATS)
const SOCIETY_PARTS_FILE_MAX_BYTES = 1024 * 1024;
class SocietyUsageError extends Error {}
const own = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.value;
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isFlatSociety = (profile) => isRecord(profile) && isRecord(own(profile, "society"))
  && (own(own(profile, "society"), "mode") ?? "flat") === "flat";

// `--society-parts-file`: the bytes are read once; their sha256 is checked against `expectedSha256` (when given) and reported,
// and the same bytes are parsed. The file is exactly a UTF-8 JSON object `{"parts": [{"goal": "...", "owner": "..."}]}` (`owner`
// optional, no other key), checked by SocietyConfig.parts's own rules before any model call: 1 to 20 parts, a goal that is not
// blank, no two goals the same once case and punctuation are ignored, an owner who is one of the team's members
// (`memberIdsFor(number of parts)`). Each goal is passed trimmed. A file that fails throws SocietyUsageError with a fixed
// sentence that holds no path or text from the file.
function readSocietyParts(path, expectedSha256, memberIdsFor) {
  // Only a regular file of at most 1 MiB is read, so a pipe or a device can neither hang the entry nor fill its memory.
  let bytes;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new SocietyUsageError("--society-parts-file is not a regular file");
    if (stat.size > SOCIETY_PARTS_FILE_MAX_BYTES) throw new SocietyUsageError("--society-parts-file is larger than 1 MiB");
    bytes = readFileSync(path);
  } catch (bad) {
    if (bad instanceof SocietyUsageError) throw bad;
    throw new SocietyUsageError("--society-parts-file could not be read");
  }
  if (bytes.length > SOCIETY_PARTS_FILE_MAX_BYTES) throw new SocietyUsageError("--society-parts-file is larger than 1 MiB");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
    throw new SocietyUsageError("--society-parts-sha256 does not match the parts file");
  }
  let data;
  // A byte order mark is kept, so JSON.parse refuses it, as the Python adapter's json.loads does.
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)); } catch {
    throw new SocietyUsageError("--society-parts-file is not UTF-8 JSON");
  }
  if (!isRecord(data) || Object.keys(data).some((key) => key !== "parts")) {
    throw new SocietyUsageError("--society-parts-file must be an object with parts and nothing else");
  }
  const list = own(data, "parts");
  if (!Array.isArray(list) || list.length === 0) throw new SocietyUsageError("--society-parts-file must list at least one part");
  if (list.length > SOCIETY_MAX_PARTS) throw new SocietyUsageError(`--society-parts-file lists more than ${SOCIETY_MAX_PARTS} parts`);
  const memberIds = memberIdsFor(list.length);
  const goals = new Set();
  const parts = list.map((part) => {
    if (!isRecord(part) || Object.keys(part).some((key) => key !== "goal" && key !== "owner")) {
      throw new SocietyUsageError("--society-parts-file has a part that is not an object with a goal and an optional owner");
    }
    const rawGoal = own(part, "goal");
    const goal = typeof rawGoal === "string" ? rawGoal.trim() : "";
    if (goal.length === 0) throw new SocietyUsageError("--society-parts-file has a part with no goal");
    // Compared as the harness compares them: core runs only the first of two equal goals.
    const key = goal.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (goals.has(key)) throw new SocietyUsageError("--society-parts-file has two parts with the same goal");
    goals.add(key);
    const owner = own(part, "owner");
    if (owner !== undefined && (typeof owner !== "string" || !memberIds.includes(owner))) {
      throw new SocietyUsageError("--society-parts-file has a part whose owner is not one of the team's seats");
    }
    return owner === undefined ? { goal } : { goal, owner };
  });
  return { parts, sha256 };
}

const whole = (value) => Number.isSafeInteger(value) && value >= 0;
const figure = (value) => value === "unknown" || (typeof value === "number" && Number.isFinite(value) && value >= 0);

// A team run's own result fields: numbers, booleans and fixed words only, each kept only when it has the harness's shape.
//   societyWidth       { asked, ran, reason? } from the result's societyWidth (reason only as "sharedWorkdir");
//   societyIntegrator  the integrating step from societyTelemetry.integrator: the verifier-only path's wiring (integratorMode,
//                      integratorRan, integratorVerifyCalls, integratorRewriteCalls, integratorVerified, integratorChecksRun, memberConflict,
//                      memberConflictPaths, a count) when it ran, and its spend (runs, tokens, costUsd, costSource);
//   seatedMembers      how many distinct members ran the team's member runs (societyMemberRuns), a count;
//   societySeats       the seats the entry gave the team (SocietyConfig.seats), when it gave any;
//   partsSha256        the sha256 of the parts file's bytes, when one was given.
function societyResultFields(result, society) {
  const fields = {};
  const width = own(result, "societyWidth");
  if (isRecord(width) && whole(own(width, "asked")) && whole(own(width, "ran"))) {
    fields.societyWidth = { asked: own(width, "asked"), ran: own(width, "ran"),
      ...(own(width, "reason") === "sharedWorkdir" ? { reason: "sharedWorkdir" } : {}) };
  }
  const memberRuns = own(result, "societyMemberRuns");
  if (Array.isArray(memberRuns)) {
    const members = new Set(memberRuns.filter(isRecord).map((row) => own(row, "memberId")).filter((id) => typeof id === "string"));
    fields.seatedMembers = members.size;
  }
  const telemetry = own(result, "societyTelemetry");
  const integrator = isRecord(telemetry) ? own(telemetry, "integrator") : undefined;
  if (isRecord(integrator)) {
    const entry = {};
    const mode = own(integrator, "integratorMode");
    if (mode === "rewrite" || mode === "verifier-only") entry.integratorMode = mode;
    for (const key of ["integratorRan", "integratorVerified", "memberConflict"]) {
      if (typeof own(integrator, key) === "boolean") entry[key] = own(integrator, key);
    }
    for (const key of ["integratorVerifyCalls", "integratorRewriteCalls", "integratorChecksRun", "memberConflictPaths", "runs"]) {
      if (whole(own(integrator, key))) entry[key] = own(integrator, key);
    }
    const tokens = own(integrator, "tokens");
    if (isRecord(tokens) && ["input", "output", "total"].every((key) => figure(own(tokens, key)))) {
      entry.tokens = { input: own(tokens, "input"), output: own(tokens, "output"), total: own(tokens, "total") };
    }
    if (figure(own(integrator, "costUsd"))) entry.costUsd = own(integrator, "costUsd");
    const source = own(integrator, "costSource");
    if (source === "reported" || source === "ledger" || source === "estimated") entry.costSource = source;
    fields.societyIntegrator = entry;
  }
  if (Number.isSafeInteger(society?.settings.seats)) fields.societySeats = society.settings.seats;
  if (typeof society?.partsSha256 === "string") fields.partsSha256 = society.partsSha256;
  return fields;
}

// ---- The run receipt (written only with --arm): value-free facts a reader needs, as numbers, booleans, fixed words,
// "unknown" and model ids that fit MODEL_ID. Nothing is copied from a model reply, a path or an id of the run.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/;
const EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
const CRITIC_OPTIONS = Object.freeze(["critic", "critic-model", "critic-effort", "critic-budget-sec", "critic-max-tokens"]);
const positiveInteger = (text, max) => /^[1-9][0-9]*$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) <= max;

// Re-project at the persistence boundary. Neither unknown keys nor arbitrary text may enter the review receipt.
function criticResultFields(review) {
  if (!isRecord(review)) return {};
  const block = {};
  for (const [key, allowed] of Object.entries({
    verdict: ["pass", "fail", "skipped", "inconclusive"], revision: ["none", "ran", "threw", "not_repairable"],
    executionMode: ["isolated", "readonly-fallback"],
    skipReason: ["no_time", "empty_answer", "grader_path_present", "budget_stop", "timeout", "not_judged", "no_evidence", "critic_error", "review_error"],
  })) {
    const value = own(review, key);
    if (allowed.includes(value)) block[key] = value;
  }
  for (const key of ["findings", "findingsDropped", "criticTurns", "criticTokens", "criticMs", "probeResidue"]) {
    if (whole(own(review, key))) block[key] = own(review, key);
  }
  return { criticReview: block };
}

function publicUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") {
      const origin = `${url.protocol}//${url.host}`;
      if (redactText(origin) === origin) return origin;
    }
  } catch { /* Invalid URLs have no public host. */ }
}

function publicModelId(value) {
  if (typeof value !== "string") return undefined;
  // WHATWG accepts HTTP(S) URLs even without `//`; do not mistake URL userinfo for model text.
  const url = /(?:^|\/)((?:https?:|[A-Za-z][A-Za-z0-9+.-]*:\/\/).*)$/is.exec(value);
  return url ? publicUrl(url[1]) : MODEL_ID.test(value) && redactText(value) === value ? value : undefined;
}
const MAX_SERVED_MODELS = 4;
const INTEGRATING_RUN = "(integrate)"; // the subtaskId of the integrating run's rows (society.ts INTEGRATING_RUN)

/**
 * A layer over `provider` that reads every vendor reply once (generate, and the completed event of a stream): the served
 * model id from `raw.model` when it fits MODEL_ID, and the usage counts. `pendingCalls()` counts started calls with
 * neither a reply nor a terminal error. Other properties read through to `provider`, so retry and recovery see the same provider.
 */
function meterModelReplies(provider, keepInternalCallsOnGenerate, chargedFailure) {
  const sum = { replies: 0, input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0,
    repliesWithoutUsage: 0, repliesWithoutCacheFields: 0 };
  // Calls that ended without a reply (failed or cut) and that `chargedFailure` says the spend ledger charges: the tokens
  // their error reports as `usage`, else a call with unknown tokens. Kept apart from `sum`; only a copy run passes it.
  const failed = { input: 0, output: 0, unknown: 0 };
  let pending = 0;
  const served = new Set();
  let unreadable = 0, costUsd;
  const count = (usage, key) => (whole(own(usage, key)) ? own(usage, key) : undefined);
  const note = (response) => {
    sum.replies += 1;
    const raw = isRecord(response) ? own(response, "raw") : undefined;
    const model = publicModelId(isRecord(raw) ? own(raw, "model") : undefined);
    if (model !== undefined) { if (served.size <= MAX_SERVED_MODELS) served.add(model); } else unreadable += 1;
    const usage = isRecord(response) ? own(response, "usage") : undefined;
    const cost = isRecord(usage) ? own(usage, "costUsd") : undefined;
    if (Number.isFinite(cost) && cost >= 0) costUsd = (costUsd ?? 0) + cost;
    // A reply whose usage lacks input or output counts is a reply without usage, never a known zero.
    if (!isRecord(usage) || count(usage, "inputTokens") === undefined || count(usage, "outputTokens") === undefined) { sum.repliesWithoutUsage += 1; return; }
    const input = count(usage, "inputTokens") ?? 0;
    const output = (count(usage, "outputTokens") ?? 0) + (count(usage, "reasoningTokens") ?? 0); // reasoning is output, as society.ts counts it
    sum.input += input;
    sum.output += output;
    sum.total += count(usage, "totalTokens") ?? input + output;
    const cache = ["cacheReadInputTokens", "cacheWriteInputTokens", "cacheWrite1hInputTokens"].map((key) => count(usage, key));
    sum.cacheRead += cache[0] ?? 0;
    sum.cacheWrite += cache[1] ?? 0;
    sum.cacheWrite1h += cache[2] ?? 0;
    if (cache.some((value) => value === undefined)) sum.repliesWithoutCacheFields += 1;
  };
  const noteFailed = (error, streamStarted) => {
    if (typeof chargedFailure !== "function" || !chargedFailure(error, streamStarted)) return;
    const usage = isRecord(error) ? own(error, "usage") : undefined;
    if (!isRecord(usage) || count(usage, "inputTokens") === undefined || count(usage, "outputTokens") === undefined) { failed.unknown += 1; return; }
    failed.input += count(usage, "inputTokens");
    failed.output += count(usage, "outputTokens") + (count(usage, "reasoningTokens") ?? 0); // reasoning is output, as in note()
  };
  async function* tallied(request) {
    // As the spend ledger's stream: a stream that throws, ends or is left without a completed event is a failed call.
    let completed = false, started = false, thrown = false;
    pending += 1;
    try {
      for await (const event of provider.stream(request)) {
        const metadata = isRecord(event) ? own(event, "metadata") : undefined;
        const headersOnly = isRecord(event) && own(event, "kind") === "model.stream.started" && own(event, "gatewayEvidence") !== undefined
          && isRecord(metadata) && own(metadata, "phase") === "headers"; // gateway headers alone are not model output
        if (!headersOnly) started = true;
        if (!completed && isRecord(event) && own(event, "kind") === "model.stream.completed") {
          completed = true;
          pending -= 1;
          note(own(event, "response"));
        }
        yield event;
      }
    } catch (error) {
      thrown = true;
      if (!completed) noteFailed(error, started);
      throw error;
    } finally {
      if (!completed) {
        pending -= 1;
        if (!thrown) noteFailed(undefined, true);
      }
    }
  }
  const layered = Object.create(provider, {
    generate: { value: async (request) => {
      let response;
      pending += 1;
      try { response = await provider.generate(request); } catch (error) { noteFailed(error, false); throw error; }
      finally { pending -= 1; }
      note(response); return response; } },
    ...(typeof provider.stream === "function" ? { stream: { value: tallied } } : {})
  });
  const metered = typeof keepInternalCallsOnGenerate === "function" ? keepInternalCallsOnGenerate(provider, layered) : layered;
  return { provider: metered, usage: () => ({ inputTokens: sum.input, outputTokens: sum.output, totalTokens: sum.total,
    ...(costUsd === undefined ? {} : { costUsd }) }), read: () => ({ sum: { ...sum },
    servedModels: served.size > MAX_SERVED_MODELS ? ["mixed"] : [...served].sort(), servedModelUnreadable: unreadable }),
    failedCalls: () => ({ ...failed }), pendingCalls: () => pending };
}

const tokenFigures = (usage) => isRecord(usage) && whole(own(usage, "inputTokens")) && whole(own(usage, "outputTokens")) && whole(own(usage, "totalTokens"));
const tokenFigure = (value) => value === "unknown" || whole(value);
const spendTokens = (tokens) => isRecord(tokens) && ["input", "output", "total"].every((key) => tokenFigure(own(tokens, key)))
  ? { input: own(tokens, "input"), output: own(tokens, "output"), total: own(tokens, "total") } : undefined;

// The integrator mode the run used, from the harness result alone: "verifier-only" when the integrator entry says so; "rewrite"
// when an integrator entry has no mode and its runs are 1 or more; "none" for anything else.
function integratorModeUsed(result) {
  const telemetry = own(result, "societyTelemetry");
  const integrator = isRecord(telemetry) ? own(telemetry, "integrator") : undefined;
  if (!isRecord(integrator)) return "none";
  const mode = own(integrator, "integratorMode");
  if (mode === "verifier-only") return "verifier-only";
  return mode === undefined && whole(own(integrator, "runs")) && own(integrator, "runs") >= 1 ? "rewrite" : "none";
}

// Conflict counts, counts only: paths live in a Set for counting and are never written.
function conflictCounts(result) {
  const work = own(result, "societyWork");
  const report = isRecord(work) ? own(work, "workDirectory") : undefined;
  const conflicts = isRecord(report) ? own(report, "conflicts") : undefined;
  if (!Array.isArray(conflicts)) return undefined;
  const open = new Set();
  let resolved = 0;
  for (const record of conflicts) {
    const done = isRecord(record) && own(record, "resolved") === true;
    if (done) resolved += 1;
    else if (isRecord(record) && typeof own(record, "path") === "string") open.add(own(record, "path"));
  }
  const settled = own(work, "conflictsSettledWithoutCheck");
  return { recorded: conflicts.length, resolved, openPaths: open.size, ...(whole(settled) ? { settledWithoutCheck: settled } : {}) };
}

// Per-member token counts from the member-run rows: seats (rows grouped by member, members in sorted order, numbered from 1)
// and the integrating rows. A group with a row that has no well-formed usage is "unknown", never 0. Ids are never written.
function tokenCounts(result) {
  const rows = own(result, "societyMemberRuns");
  const tally = (list) => {
    const known = list.every((row) => tokenFigures(own(row, "usage")));
    const add = (key) => known ? list.reduce((total, row) => total + own(own(row, "usage"), key), 0) : "unknown";
    return { runs: list.length, input: add("inputTokens"), output: add("outputTokens"), total: add("totalTokens") };
  };
  const records = Array.isArray(rows) ? rows.filter(isRecord) : [];
  const groups = new Map();
  for (const row of records.filter((entry) => own(entry, "subtaskId") !== INTEGRATING_RUN)) {
    const id = typeof own(row, "memberId") === "string" ? own(row, "memberId") : "";
    groups.set(id, [...(groups.get(id) ?? []), row]);
  }
  const seatTokens = [...groups.keys()].sort().map((id, index) => ({ seat: index + 1, ...tally(groups.get(id)), cacheRead: "unknown", cacheWrite: "unknown" }));
  const integrating = records.filter((entry) => own(entry, "subtaskId") === INTEGRATING_RUN);
  const telemetry = own(result, "societyTelemetry");
  const own_ = own(result, "societyOwnUsage");
  const coordination = (isRecord(telemetry) && isRecord(own(telemetry, "coordination")) ? spendTokens(own(own(telemetry, "coordination"), "tokens")) : undefined)
    ?? (tokenFigures(own_) ? { input: own(own_, "inputTokens"), output: own(own_, "outputTokens"), total: own(own_, "totalTokens") } : undefined);
  const verifier = isRecord(telemetry) && isRecord(own(telemetry, "verifier")) ? spendTokens(own(own(telemetry, "verifier"), "tokens")) : undefined;
  return { seatTokens, ...(integrating.length === 0 ? {} : { integratorTokens: tally(integrating) }),
    coordinationTokens: coordination ?? "unknown", ...(verifier === undefined ? {} : { verifierTokens: verifier }) };
}

function runReceipt({ arm, handed, model, effort, result, teamRoute, meter, critic, criticMeter, routeAudit }) {
  const { sum, servedModels, servedModelUnreadable } = meter.read();
  const teamResult = teamRoute && isRecord(result);
  const conflicts = teamResult ? conflictCounts(result) : undefined;
  return { arm, integratorModeHanded: handed ?? "default", integratorModeUsed: teamResult ? integratorModeUsed(result) : "none",
    handedModel: publicModelId(model) ?? "unknown", effort: effort ?? "default", servedModels, servedModelUnreadable,
    meteredTokens: sum, critic, ...(criticMeter ? { criticMeteredTokens: criticMeter.read().sum } : {}),
    writeGuard: result?.writeGuard === undefined || result?.writeGuard === null ? "off" : "on",
    routeAudit,
    ...(conflicts === undefined ? {} : { conflicts }), ...(teamResult ? tokenCounts(result) : {}) };
}

// The --result path in raw argv (`--result <path>` or `--result=<path>`), read before parsing so that an argv the parser
// refuses can still be reported in the result file. Undefined when there is no usable path.
function resultPathFromArgv(argv) {
  let result;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") break;
    if (arg === "--result") {
      const next = argv[index + 1];
      result = next && (next === "-" || !next.startsWith("-")) ? next : undefined;
    } else if (arg.startsWith("--result=")) {
      result = arg.slice("--result=".length) || undefined;
    }
  }
  return result;
}

// The registered --arm keys use a separate dispatch contract.
const ARMS = Object.freeze(["S1", "T", "T-int"]);
const ARM_TEAM_MODE = Object.freeze({ T: "rewrite", "T-int": "verifier-only" });
const ATTEMPTS_HINT = "use attempts separately from registered arms, with a valid count and budgets";

// Keep the fixed usage refusal for malformed attempt flags, without importing the deployment.
const ATTEMPT_OPTIONS = ["attempts", "attempts-budget-usd", "attempts-budget-sec", "swarm-critic"];
const ATTEMPTS_REFUSAL = `--attempts is refused: ${ATTEMPTS_HINT}`;
function hasAttemptsOption(argv) {
  for (const arg of argv) {
    if (arg === "--") break;
    if (/^--(?:attempts|swarm)(?:[-=]|$)/.test(arg)) return true;
  }
  return false;
}

// null denotes invalid input. An explicit, unbudgeted single stays on the ordinary path.
function attemptOptions(values, deadlineMs) {
  const swarm = values.swarm === true;
  const critic = values["swarm-critic"];
  if (critic !== undefined && (!swarm || !["own-check", "review"].includes(critic))) return null;
  const raw = values.attempts ?? (swarm ? "4" : undefined);
  const usd = values["attempts-budget-usd"], sec = values["attempts-budget-sec"];
  if (!/^[1-8]$/.test(raw) || values.arm !== undefined || values.profile?.split("~")[0] === "society"
    || SOCIETY_OPTIONS.some((key) => values[key] !== undefined)) return null;
  const attempts = Number(raw);
  const copies = attempts > 1 || swarm;
  if (copies && (values["mcp-config"] !== undefined || !values.workdir)) return null;
  if (usd === undefined) return !copies && sec === undefined ? {} : null;
  if (!/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(usd) || !Number.isFinite(Number(usd)) || Number(usd) <= 0) return null;
  const budgetMs = sec === undefined ? deadlineMs : Number(sec) * 1000;
  if (sec !== undefined && !/^[1-9][0-9]*$/.test(sec)) return null;
  if (copies && budgetMs === undefined) return null;
  if (budgetMs !== undefined && (!Number.isSafeInteger(budgetMs) || (deadlineMs !== undefined && budgetMs > deadlineMs))) return null;
  return { attempts, budgetUsd: Number(usd), ...(budgetMs === undefined ? {} : { budgetMs }),
    ...(deadlineMs === undefined ? {} : { hardStopCeilingMs: deadlineMs }), ...(swarm ? { swarm: critic === undefined ? true : { critic } } : {}) };
}

// The value-free events of runAttempts, as counts by name. Unknown names and malformed counts are dropped.
const ATTEMPT_EVENTS = Object.freeze(["grader_path_present", "workdir_touched", "apply_skipped", "cost_unsettled",
  "critic_size_limit", "critic_entry_limit", "pristine_changed"]);
function attemptEventCounts() {
  const counts = Object.fromEntries(ATTEMPT_EVENTS.map((name) => [name, 0]));
  const onEvent = (event) => {
    const name = isRecord(event) && typeof own(event, "kind") === "string" ? own(event, "kind").replace(/^attempts\./, "") : undefined;
    if (ATTEMPT_EVENTS.includes(name) && whole(own(event, "count"))) counts[name] += own(event, "count");
  };
  return { counts, onEvent };
}

// Copy only documented metrics across the result-file boundary, including nested rows.
function attemptsReceipt(block, swarmCritic, eventCounts) {
  const reviewFields = (row) => {
    const fields = {};
    if (swarmCritic !== "review") return fields;
    if (["isolated", "readonly-fallback"].includes(row?.criticMode)) fields.criticMode = row.criticMode;
    for (const key of ["criticTurns", "criticTokens", "criticMs"]) {
      if (whole(row?.[key])) fields[key] = row[key];
    }
    return fields;
  };
  const index = (v) => Number.isSafeInteger(v) && v >= -1 ? v : -1;
  const metric = (v) => Number.isFinite(v) && v >= 0 ? v : null;
  const rows = (items, fn) => Array.isArray(items) ? items.slice(0, 8).map(fn) : [];
  const costTime = (row) => ({ costUsd: metric(row?.costUsd), ms: counter(row?.ms) });
  const receipt = { attemptsRun: counter(block.attemptsRun), attemptsPassedOwnCheck: counter(block.attemptsPassedOwnCheck),
    selectedIndex: index(block.selectedIndex), selectorRanTests: block.selectorRanTests === true,
    selectorHiddenTestsAbsent: block.selectorHiddenTestsAbsent === true, budgetStops: counter(block.budgetStops),
    perAttempt: rows(block.perAttempt, costTime), ...(block.pristineChanged === true ? { pristineChanged: true } : {}) };
  const swarm = block.swarm;
  if (swarm?.mode === "swarm") {
    const kinds = ["environment_fact", "failed_approach", "partial_result"];
    const statuses = ["running", "passed-critic", "tie-lost", "changed-after-critic", "stopped", "failed"];
    receipt.swarm = { mode: "swarm", promotedIndex: index(swarm.promotedIndex), promotedAtMs: metric(swarm.promotedAtMs),
      stoppedByPromotion: counter(swarm.stoppedByPromotion), criticChecksRun: counter(swarm.criticChecksRun),
      boardTotals: Object.fromEntries(kinds.map((kind) => [kind, counter(swarm.boardTotals?.[kind])])),
      perAttempt: rows(swarm.perAttempt, (row) => ({ ...costTime(row), posts: counter(row?.posts), stoppedByPromotion: row?.stoppedByPromotion === true,
        status: statuses.includes(row?.status) ? row.status : "failed", ...reviewFields(row),
        ...(["size_limit", "entry_limit"].includes(row?.criticDisabled) ? { criticDisabled: row.criticDisabled } : {}) })) };
  }
  // Only a run that sent an event gets the counts; an unsettled call also marks the summed cost as a lower bound.
  if (ATTEMPT_EVENTS.some((name) => counter(eventCounts?.[name]) > 0)) {
    receipt.events = Object.fromEntries(ATTEMPT_EVENTS.map((name) => [name, counter(eventCounts[name])]));
  }
  if (counter(eventCounts?.cost_unsettled) > 0) receipt.costUnsettled = true;
  return receipt;
}

// Drain route diagnostics before the entry forces process exit, but do not fail the run if stderr is unavailable.
function writeRouteDiagnostic(line) {
  return new Promise((done) => {
    try {
      const stderr = process.stderr;
      // A failed write can call back before emitting 'error'. Leave the listener in place on failure.
      stderr.once("error", done);
      stderr.write(`${line}\n`, (error) => {
        if (!error) stderr.off("error", done);
        done();
      });
    } catch {
      done();
    }
  });
}

async function main() {
  let resultPath;
  let routeAudit;
  let receipt;
  const warnings = [];
  const write = (result) => writeFileSync(resultPath, JSON.stringify({ ...result,
    ...(routeAudit ? { routeAudit, warnings } : {}) }) + "\n");
  // A refusal: one fixed `omega: <line>` on stderr, the usage_error result when there is a path for it, exit 2.
  const refuse = (line) => {
    process.stderr.write(`omega: ${line}\n`);
    if (resultPath) write({ status: "failed", errorClass: "usage_error" });
    return 2;
  };
  const refuseRouteSwitch = async ({ errorClass, message }) => {
    if (resultPath) {
      // A destination failure must not replace the switch error or expose the path in a stack trace.
      try { write({ status: "failed", errorClass, errorMessage: message }); } catch { /* stderr still reports the error */ }
    }
    await writeRouteDiagnostic(`omega: ${message}`);
    return 2;
  };
  try {
    const attemptFlags = hasAttemptsOption(process.argv.slice(2));
    const cliOptions = Object.fromEntries(
      ["instruction-file", "workdir", "model", "profile", "effort", "arm", "mcp-config", "skills-dir", "result", "deadline-sec", "deadline-margin-sec",
        ...ATTEMPT_OPTIONS, ...CRITIC_OPTIONS, ...SOCIETY_OPTIONS, ...Object.keys(ROUTE_SWITCHES)].map((name) => [name, { type: "string" }])
        .concat(["no-deadline-finish-nudge", "swarm", "write-guard", "no-write-guard"].map((name) => [name, { type: "boolean" }])));
    let parsed;
    try {
      parsed = parseArgs({ tokens: true, options: cliOptions });
    } catch (usage) {
      const early = resultPathFromArgv(process.argv.slice(2));
      if (attemptFlags) {
        resultPath = early;
        return refuse(ATTEMPTS_REFUSAL);
      }
      if (process.argv.slice(2).some(arg => CRITIC_OPTIONS.some(name => arg === `--${name}` || arg.startsWith(`--${name}=`)))) {
        resultPath = early;
        return refuse("invalid critic arguments");
      }
      // Strict parsing stops before returning tokens for missing/ambiguous string values; recover the option structurally.
      if (usage.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
        const { tokens } = parseArgs({ tokens: true, options: cliOptions, strict: false });
        const bad = tokens.find(({ kind, name, value, inlineValue }) => kind === "option" && Object.hasOwn(cliOptions, name)
          && (cliOptions[name].type === "boolean" ? value !== undefined : value === undefined || (!inlineValue && /^-./s.test(value))));
        if (bad && Object.hasOwn(ROUTE_SWITCHES, bad.name)) {
          resultPath = early;
          return refuseRouteSwitch(new HarborSwitchError(ROUTE_SWITCHES[bad.name].invalid));
        }
      }
      // Other argv errors keep the generic usage class, without the parser's message.
      if (early === undefined) throw usage;
      try { writeFileSync(early, JSON.stringify({ status: "failed", errorClass: "usage_error" }) + "\n"); } catch { throw usage; }
      // A --deadline-sec or --deadline-margin-sec whose value looks like an option (a negative number) is a bad deadline: exit 2, as any other bad one.
      const argv = process.argv.slice(2);
      return argv.some((arg, index) => (arg === "--deadline-sec" || arg === "--deadline-margin-sec") && /^-/.test(argv[index + 1] ?? "")) ? 2 : 1;
    }
    const { values, tokens } = parsed;
    resultPath = values.result;
    if (attemptFlags) {
      const names = parsed.tokens.filter((token) => token.kind === "option").map((token) => token.name);
      if (new Set(names).size !== names.length) return refuse(ATTEMPTS_REFUSAL);
    }
    const arm = values.arm;
    if (arm === "SK") return refuse(`--arm SK is refused: ${ATTEMPTS_HINT}`);
    const critic = values.critic ?? "off";
    const criticOn = critic === "on";
    const criticEffort = values["critic-effort"] ?? "low";
    const criticModel = values["critic-model"];
    const budgetArg = values["critic-budget-sec"];
    const tokensArg = values["critic-max-tokens"];
    if (critic !== "on" && critic !== "off") return refuse("--critic expects on or off");
    if (!EFFORTS.includes(criticEffort)) return refuse("invalid --critic-effort");
    if (criticModel !== undefined) {
      const match = /^(openai|anthropic|google|gemini)\/(.+)$/.exec(criticModel);
      if (!match || !MODEL_ID.test(match[2]) || !values.model?.startsWith(`${match[1]}/`)) {
        return refuse("--critic-model needs a model from the agent vendor");
      }
    }
    if (budgetArg !== undefined && !positiveInteger(budgetArg, Math.floor((2**31 - 1 - 15_000) / 1000))) {
      return refuse("--critic-budget-sec expects a positive whole number within timer range");
    }
    if (tokensArg !== undefined && !positiveInteger(tokensArg, Number.MAX_SAFE_INTEGER)) {
      return refuse("--critic-max-tokens expects a positive safe integer");
    }
    if (criticOn && values["deadline-sec"] === undefined) return refuse("--critic on needs --deadline-sec");
    if (criticOn && (arm === "T" || arm === "T-int" || values.profile?.split("~")[0] === "society")) {
      return refuse("--critic on needs a single-agent run");
    }
    // Harbor's measurement arm names the v1 long-horizon base without its version suffix.
    const profileName = values.profile === "long-horizon~no-adversarialVerify"
      ? "long-horizon-v1~no-adversarialVerify" : values.profile ?? "full";
    if (arm !== undefined && !ARMS.includes(arm)) return refuse("--arm expects S1, T or T-int");
    const route = harborRouteSettings(values.model, tokens, process.env);
    // The run deadline, as `agent-harness run` takes it: whole seconds, 1 or more; a switch means nothing without it.
    // `--deadline-sec` is the host's timeout. The run's own deadline sits under it by a margin (the larger of 60 s and 5% of
    // the timeout, or `--deadline-margin-sec`, 0 for none), so the wrap-up and the result write finish before the host kills the process.
    const nudgeOff = values["no-deadline-finish-nudge"] === true;
    const deadlineSec = values["deadline-sec"];
    const marginArg = values["deadline-margin-sec"];
    const wholeSeconds = (text) => /^[0-9]+$/.test(text) && Number.isSafeInteger(Number(text));
    // The write guard arm: `--write-guard` and `--no-write-guard` are opposites, so both together is a usage error.
    const writeGuardOn = values["write-guard"] === true;
    const writeGuardOff = values["no-write-guard"] === true;
    if (writeGuardOn && writeGuardOff) return refuse("--write-guard and --no-write-guard cannot be combined");
    if (deadlineSec === undefined ? nudgeOff || marginArg !== undefined
      : !/^[1-9][0-9]*$/.test(deadlineSec) || !Number.isSafeInteger(Number(deadlineSec) * 1000)
        || (marginArg !== undefined && !wholeSeconds(marginArg))) {
      if (attemptFlags) return refuse(ATTEMPTS_REFUSAL);
      return refuse("invalid deadline arguments");
    }
    const deadlineMs = deadlineSec === undefined ? undefined
      : Math.max(1, Number(deadlineSec) - (marginArg === undefined ? Math.max(60, Math.ceil(Number(deadlineSec) * 0.05)) : Number(marginArg))) * 1000;
    const attempts = attemptFlags ? attemptOptions(values, deadlineMs) : undefined;
    if (attempts === null) return refuse(ATTEMPTS_REFUSAL);
    if (criticOn && attempts?.budgetUsd !== undefined) return refuse("--critic on needs a single-agent run without attempt budgets");
    // `--arm` names the arm of the run and ties it to its flags: S1 is a single agent (no team flag, no flat society), T is a
    // team with `--society-integrator rewrite` and T-int one with `--society-integrator verifier-only`, the mode given
    // explicitly (the default does not count). A mismatch is refused (exit 2) before any model call; the profile is resolved
    // only when the flags alone do not settle it.
    if (arm !== undefined) {
      const mismatch = arm === "S1" ? "--arm S1 takes no team flag and no society profile"
        : `--arm ${arm} needs a society profile and --society-integrator ${ARM_TEAM_MODE[arm]}`;
      if (arm === "S1" ? SOCIETY_OPTIONS.some((name) => values[name] !== undefined) : values["society-integrator"] !== ARM_TEAM_MODE[arm]) {
        return refuse(mismatch);
      }
      const { resolveProfile } = await import("./dist/index.js");
      if (isFlatSociety(resolveProfile(profileName)) !== (arm !== "S1")) return refuse(mismatch);
    }
    // Team flags need a flat society profile and do not combine with attempts. A bad value, a parts file that fails readSocietyParts, or a
    // `--society-parts-sha256` that is not the file's, writes the usage_error result, prints one fixed line and exits 2,
    // before any model call. `--society-width K` (1 to 32) lets K members work at the same time, and `--society-seats N` (1 to 20)
    // gives the team N all-work seats (SocietyConfig.seats; the harness build must have societySeatRoster). With a parts file
    // both default to the number of parts; without one the profile's own width and the default roster run.
    let society; // { settings, partsSha256 } when a team flag is given
    if (SOCIETY_OPTIONS.some((name) => values[name] !== undefined)) {
      const integrator = values["society-integrator"];
      const widthArg = values["society-width"];
      const partsFile = values["society-parts-file"];
      const shaArg = values["society-parts-sha256"];
      const seatsArg = values["society-seats"];
      if (integrator !== undefined && integrator !== "rewrite" && integrator !== "verifier-only") {
        return refuse("--society-integrator expects rewrite or verifier-only");
      }
      if (widthArg !== undefined && !(/^[1-9][0-9]?$/.test(widthArg) && Number(widthArg) <= SOCIETY_MAX_WIDTH)) {
        return refuse(`--society-width expects a whole number from 1 to ${SOCIETY_MAX_WIDTH}`);
      }
      if (seatsArg !== undefined && !(/^[1-9][0-9]?$/.test(seatsArg) && Number(seatsArg) <= SOCIETY_MAX_SEATS)) {
        return refuse(`--society-seats expects a whole number from 1 to ${SOCIETY_MAX_SEATS}`);
      }
      if (shaArg !== undefined && !/^[0-9a-fA-F]{64}$/.test(shaArg)) return refuse("--society-parts-sha256 expects 64 hex digits");
      if (shaArg !== undefined && partsFile === undefined) return refuse("--society-parts-sha256 needs --society-parts-file");
      const { resolveProfile, societySeatRoster } = await import("./dist/index.js");
      if (!isFlatSociety(resolveProfile(profileName))) return refuse("team flags need --profile society");
      // Seats come with a parts file (one per part by default) or --society-seats, and need a harness build that has them.
      if ((seatsArg !== undefined || partsFile !== undefined) && typeof societySeatRoster !== "function") {
        return refuse("this Omega build has no team seats (SocietyConfig.seats)");
      }
      const seatIds = (count) => societySeatRoster(seatsArg !== undefined ? Number(seatsArg) : count).map((seat) => own(seat, "id"));
      let given;
      if (partsFile !== undefined) {
        try { given = readSocietyParts(partsFile, shaArg?.toLowerCase(), seatIds); } catch (bad) {
          if (bad instanceof SocietyUsageError) return refuse(bad.message);
          throw bad;
        }
      }
      const width = widthArg !== undefined ? Number(widthArg) : given?.parts.length;
      const seats = seatsArg !== undefined ? Number(seatsArg) : given?.parts.length;
      society = { partsSha256: given?.sha256, settings: { ...(width === undefined ? {} : { maxConcurrentSubtasks: width }),
        ...(seats === undefined ? {} : { seats }), ...(given === undefined ? {} : { parts: given.parts }),
        ...(integrator === undefined ? {} : { integratorMode: integrator }) } };
    }
    if (![values["instruction-file"], values.workdir, values.model, resultPath].every(Boolean)) {
      throw new Error("instruction-file, workdir, model and result are required");
    }
    if (values.effort !== undefined && !EFFORTS.includes(values.effort)) {
      throw new Error("Unknown effort");
    }
    const match = /^(openai|anthropic|google|gemini)\/(.+)$/.exec(values.model);
    if (!match) throw new Error("Expected openai/<model>, anthropic/<model>, google/<model> or gemini/<model>");
    const [, vendor, model] = match;
    const isGoogle = vendor === "google" || vendor === "gemini";
    const prefix = vendor.toUpperCase();
    const apiKey = isGoogle
      ? (vendor === "google" ? process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY : process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
      : process.env[`${prefix}_API_KEY`];
    const baseUrl = isGoogle
      ? (vendor === "google" ? process.env.GOOGLE_BASE_URL || process.env.GEMINI_BASE_URL : process.env.GEMINI_BASE_URL || process.env.GOOGLE_BASE_URL)
        || "https://generativelanguage.googleapis.com/v1beta/openai"
      : process.env[`${prefix}_BASE_URL`] ||
        (vendor === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1");
    if (!apiKey) throw new Error("Provider API key is required");
    const redactValues = isGoogle
      ? [...new Set([apiKey, process.env.GOOGLE_API_KEY, process.env.GEMINI_API_KEY].filter(Boolean))]
      : [apiKey];
    if (isGoogle) {
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
    } else {
      delete process.env[`${prefix}_API_KEY`];
    }
    const { createHarnessAgent, criticProfile, resolveProfile, runAttempts } = await import("./dist/index.js");
    const { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, DEFAULT_MODEL_HTTP_IDLE_TIMEOUT_MS,
      LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS, connectOmegaMcpServers, redactSecretsInText, createRetryingModelProvider, modelRetryEnabled, withRefusedRetry,
      withVendorToolChoiceNoneRecovery, keepInternalCallsOnGenerate, modelListPrice, modelRequestDispatchState,
      isRefusedModelRequest, modelContextWindow } = await import("@omega/core");
    // Model-call idle limit: 900 s of vendor silence (LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS, the transport's own
    // 15 minutes), not the core 300 s default, so a long thinking turn behind a header-holding proxy is not cut.
    redactText = (text) => redactSecretsInText(text, { values: redactValues }); // also mask the exact credential this route uses
    const windowMax = route?.windowMax;
    // Route settings are per model. Read a separate critic model's settings here, so a bad switch fails before MCP connects.
    const routes = new Map([[model, route]]);
    if (criticOn && criticModel !== undefined) routes.set(criticModel.slice(vendor.length + 1), harborRouteSettings(criticModel, tokens, process.env));
    const envTimeoutSet = (name) => {
      const raw = process.env[name]?.trim();
      return raw !== undefined && raw !== "" && Number.isFinite(Number(raw));
    };
    const streamStallDefaultMs = LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS ?? 600_000;
    function buildDirect(model, effort) {
      const options = { id: `${vendor}:${model}`, model, baseUrl,
        timeoutMs: LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS ?? 900_000,
        ...(envTimeoutSet("OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS") ? {} : { streamIdleTimeoutMs: streamStallDefaultMs }),
        ...(envTimeoutSet("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS") ? {} : { firstByteTimeoutMs: streamStallDefaultMs }),
        ...(effort === undefined ? {} : { [vendor === "anthropic" ? "thinkingEffort" : "reasoningEffort"]: effort }) };
      const modelRoute = routes.get(model);
      const modelWindowMax = modelRoute?.windowMax;
      return vendor === "anthropic"
        ? new AnthropicMessagesProvider({ ...options, authMode: "apiKey", token: () => apiKey,
          ...withFetch(shortKeepAliveFetch(DEFAULT_MODEL_HTTP_IDLE_TIMEOUT_MS ?? 900_000)) })
        : new ChatCompletionsCompatibleProvider({ ...options, apiKey,
          ...(isGoogle ? { toolChoiceNoneAsText: true } : {}),
          ...(modelRoute?.replayReasoningContent !== undefined && { replayReasoningContent: modelRoute.replayReasoningContent }),
          ...(modelWindowMax !== undefined && { limits: { contextTokens: { value: modelWindowMax, source: "builtin" } } }) });
    }
    const copyMode = attempts?.budgetUsd !== undefined && (attempts.attempts > 1 || attempts.swarm !== undefined);
    // Match the spend ledger's failedAttemptOutcome: charge calls that started streaming output or
    // lack evidence that they were refused or not dispatched.
    const chargedFailure = (error, streamStarted) => {
      if (streamStarted) return true;
      const dispatched = modelRequestDispatchState?.(error);
      return dispatched !== undefined ? dispatched !== false : isRefusedModelRequest?.(error) !== true;
    };
    /** Meter vendor calls beneath recovery and retry, leaving their physical mapping visible to the spend ledger. */
    function providerFor(model, effort, measure, meterFailure) {
      const direct = buildDirect(model, effort);
      const meter = measure ? meterModelReplies(direct, keepInternalCallsOnGenerate, meterFailure) : undefined;
      const recovered = withVendorToolChoiceNoneRecovery(vendor, meter?.provider ?? direct);
      const provider = modelRetryEnabled(process.env.OMEGA_MODEL_RETRY, true)
        ? createRetryingModelProvider(recovered, withRefusedRetry({ totalRetryBudgetMs: 600_000, jitter: "full" }))
        : recovered;
      return { provider, meter, direct };
    }
    const { provider, meter, direct } = providerFor(model, values.effort, arm !== undefined || copyMode, copyMode ? chargedFailure : undefined);
    const copiesMeter = copyMode ? meter : undefined;
    const resolved = resolveProfile(profileName);
    const manager = resolved.organs?.contextManager || undefined;
    const directOpenRouter = isDirectOpenRouter(vendor, baseUrl);
    routeAudit = {
      model: { given: publicModelId(values.model) ?? "unknown", matched: route.table ? values.model : "unlisted" },
      baseUrl: publicUrl(baseUrl) ?? "unknown",
      window: effectiveWindow(route, manager, direct, modelContextWindow),
      replay: effectiveReplay(route, vendor, model, directOpenRouter),
    };
    const warning = routeWarning(route, directOpenRouter, routeAudit);
    if (warning) {
      warnings.push(warning);
      await writeRouteDiagnostic(warning);
    }
    let mcp;
    if (values["mcp-config"] !== undefined) {
      const servers = JSON.parse(readFileSync(values["mcp-config"], "utf8"));
      if (!Array.isArray(servers)) throw new Error("MCP config must be a list");
      mcp = await connectOmegaMcpServers(servers);
    }
    try {
      if (mcp?.servers.some(({ status }) => status !== "connected" && status !== "disabled")) {
        throw new Error("MCP server connection failed");
      }
      const routed = windowMax !== undefined && manager ? { ...resolved,
        organs: { ...resolved.organs, contextManager: { ...manager, windowMax } } } : resolved;
      const profile = society === undefined ? routed : { ...routed, society: { ...routed.society, ...society.settings } };
      const teamRoute = isFlatSociety(profile); // the result's team fields are written for a team run only
      // Neither write guard flag: the profile above is passed as it is. A flag sets only `writeGuard`, on a copy.
      const agentProfile = writeGuardOn || writeGuardOff ? { ...profile, writeGuard: writeGuardOn } : profile;
      const task = { taskId: "harbor-task", goal: readFileSync(values["instruction-file"], "utf8"), workdir: values.workdir,
        ...(deadlineSec === undefined ? {} : { deadline: { inMs: deadlineMs }, ...(nudgeOff ? { deadlineFinishNudge: false } : {}) }) };
      // Price the worker's physical route for each budgeted mode and reuse it for swarm review.
      const attemptPrice = attempts?.budgetUsd !== undefined ? modelListPrice?.(provider.id) : undefined;
      const attemptPriceTable = attemptPrice === undefined ? undefined : { [provider.id]: attemptPrice };
      let skillsDir;
      if (values["skills-dir"]) {
        try {
          const candidate = resolve(values.workdir, values["skills-dir"]);
          if (existsSync(candidate) && statSync(candidate).isDirectory()) {
            skillsDir = lstatSync(candidate).isSymbolicLink() ? realpathSync(candidate) : candidate;
          }
        } catch { /* missing or unreadable skills directory does not crash startup */ }
      }
      const makeAgent = (ctx) => {
        // An older deployment can accept the options object but omit the board. Fail before its agent runs.
        if (attempts?.swarm && !ctx?.swarm?.tools?.length) throw new Error("Swarm tools are unavailable");
        const attemptProvider = ctx ? ctx.wrapProvider(provider) : provider;
        const worker = createHarnessAgent({ profile: agentProfile, provider: attemptProvider, sandboxKind: "local",
          ...(ctx ? { traceSinks: ctx.traceSinks } : {}),
          ...(ctx?.swarm ? { extraTools: ctx.swarm.tools } : mcp ? { extraTools: mcp.tools } : {}),
          ...(skillsDir !== undefined ? { skills: { directories: [skillsDir] } } : {}) });
        if (attempts?.swarm?.critic !== "review") return worker;
        return { ...worker, createCriticAgent({ sandboxFor, traceSinks, maxTokens, maxTurns }) {
          if (typeof sandboxFor !== "function") throw new Error("Missing isolated critic sandbox");
          return createHarnessAgent({ profile: criticProfile(resolveProfile("lean"), { maxTokens, maxTurns }),
            instructions: "You are an independent reviewer. Probe the proposed changes and return a JSON verdict.",
            provider: attemptProvider, sandboxFor, traceSinks, env: {},
            ...(attemptPriceTable === undefined ? {} : { modelPriceTable: attemptPriceTable }) });
        } };
      };
      let run;
      let result;
      let criticMeter;
      const attemptEvents = attemptEventCounts();
      try {
        if (attempts?.budgetUsd !== undefined) {
          run = await runAttempts(makeAgent, task, { ...attempts, ...(attemptPriceTable === undefined ? {} : { priceTable: attemptPriceTable }),
            onEvent: attemptEvents.onEvent });
        } else if (criticOn) {
          const { withCriticReview, criticProfile } = await import("./omega-critic.mjs");
          const reviewer = providerFor(criticModel?.slice(vendor.length + 1) ?? model, criticEffort, true);
          criticMeter = reviewer.meter;
          // A hard token budget also requires a price for a paid physical attempt. Core's implicit hard-budget
          // table covers Vertex, not these direct vendors. Use the exact physical id in core's vendor list;
          // leave an unknown paid model unpriced so the ledger can safely decline the call.
          const price = modelListPrice(reviewer.provider.id);
          const runTask = withCriticReview(makeAgent().runTask, {
            readCriticUsage: criticMeter.usage,
            ...(budgetArg === undefined ? {} : { budgetMs: Number(budgetArg) * 1000 }),
            ...(tokensArg === undefined ? {} : { maxTokens: Number(tokensArg) }),
            createCriticAgent: ({ sandboxFor, traceSinks, maxTokens, maxTurns }) => {
              // Without this callback the harness silently creates a local filesystem/shell sandbox.
              if (typeof sandboxFor !== "function") throw new Error("Missing isolated critic sandbox");
              return createHarnessAgent({ profile: criticProfile(resolveProfile("lean"), { maxTokens, maxTurns }),
                instructions: "You are an independent reviewer. Probe the proposed changes and return a JSON verdict.",
                provider: reviewer.provider, sandboxFor, traceSinks, env: {},
                ...(price === undefined ? {} : { modelPriceTable: { [reviewer.provider.id]: price } }),
              });
            },
          });
          run = { result: await runTask(task) };
        } else {
          run = { result: await makeAgent().runTask(task) };
        }
        result = run.result;
      } finally {
        // Keep the replies already observed even if the task throws without returning metrics.
        if (arm !== undefined && meter !== undefined) receipt = runReceipt({ arm, handed: society?.settings.integratorMode, model,
          effort: values.effort, result, teamRoute, meter, critic, criticMeter, routeAudit });
      }
      const costUsdLowerBound = attemptEvents.counts.cost_unsettled > 0;
      // A copy run's token counts are omitted if a reply lacks usage. In-flight calls and charged failures without
      // usage mark the available sum as a lower bound; cost_unsettled counts attempts, not individual calls.
      const copyTokens = copiesMeter?.read().sum;
      const failedCalls = copiesMeter?.failedCalls();
      const callsWithUnknownTokens = copiesMeter === undefined ? 0 : failedCalls.unknown + copiesMeter.pendingCalls();
      const tokens = copyTokens === undefined ? { inputTokens: result.usage?.inputTokens, outputTokens: result.usage?.outputTokens }
        : copyTokens.repliesWithoutUsage > 0 ? {} : { inputTokens: copyTokens.input + failedCalls.input,
          outputTokens: copyTokens.output + failedCalls.output,
          ...(callsWithUnknownTokens > 0 ? { tokensLowerBound: true, callsWithUnknownTokens } : {}) };
      // Publish only task metrics, never provider diagnostics or run transcripts.
      write({ status: result.status, turns: result.turns, toolCalls: result.toolCalls,
        toolFailures: result.toolFailures,
        ...(run.attempts ? { attempts: attemptsReceipt(run.attempts, attempts?.swarm?.critic, attemptEvents.counts) } : {}),
        usage: result.usage === undefined ? undefined : {
          ...tokens,
          costUsd: result.usage.costUsd, ...(costUsdLowerBound ? { costUsdLowerBound: true } : {})
        },
        startedAtMs: result.startedAtMs, endedAtMs: result.endedAtMs,
        // The deadline's counters, integers, only when a deadline was set.
        ...(deadlineSec === undefined ? {} : { deadlineNudgeFired: counter(result.deadlineNudgeFired) }),
        // A team run's width, integrating step and parts file hash (societyResultFields), only on the team route.
        ...(criticOn ? criticResultFields(own(result, "criticReview")) : {}),
        ...(teamRoute ? societyResultFields(result, society) : {}),
        // The run receipt, only with --arm (runReceipt).
        ...(receipt === undefined ? {} : { runReceipt: receipt }),
        // The write guard's counters, integers, only when the run reports a guard, and not its events or any value.
        ...(result.writeGuard === undefined || result.writeGuard === null ? {} : {
          writeGuardEvaluations: counter(result.writeGuard.writeGuardEvaluations), provenanceRefusals: counter(result.writeGuard.provenanceRefusals),
          confirmRefusals: counter(result.writeGuard.confirmRefusals), repeatedReadBreaks: counter(result.writeGuard.repeatedReadBreaks) }),
        // The verifier's one-word verdict only; the receipt's claim and refutation text stay private.
        ...(VERDICTS.includes(result.verificationVerdict) ? { verificationVerdict: result.verificationVerdict } : {}),
        ...(result.status === "failed" || result.status === "canceled"
          ? { error: "Check Omega installation, arguments and provider configuration.",
              // errorClass is value-free (the harness's own code); errorMessage is masked with core's free-text rules, then cut to 1,000 characters.
              errorClass: typeof result.failureCode === "string" ? result.failureCode : "unclassified",
              ...(typeof result.error === "string" ? { errorMessage: maskedMessage(result.error) } : {}) } : {}),
        // A run that ran out of turns still exits 0; it only names its class (no error text).
        ...(result.status === "budget_exhausted"
          ? { errorClass: typeof result.failureCode === "string" ? result.failureCode : "unclassified" } : {}) });
      return result.status === "completed" || result.status === "budget_exhausted" ? 0 : 1;
    } finally {
      await mcp?.close();
    }
  } catch (thrown) {
    if (thrown instanceof HarborSwitchError) return refuseRouteSwitch(thrown);
    const name = thrown instanceof Error ? thrown.constructor?.name : undefined;
    const errorClass = `runtime_error:${typeof name === "string" && /^[A-Za-z0-9_$]{1,80}$/.test(name) ? name : "unknown"}`;
    const errorMessage = maskedMessage(thrown instanceof Error ? thrown.message : String(thrown));
    const summary = errorMessage.replace(/[\r\n]+/g, " ").trim();
    const diagnostic = summary ? `omega: ${errorClass}: ${summary}` : `omega: ${errorClass}`;
    if (resultPath) {
      try {
        write({ status: "failed", error: "Check Omega installation, arguments and provider configuration.",
          errorClass, errorMessage,
          ...(receipt === undefined ? {} : { runReceipt: receipt }) });
      } catch { /* stderr still reports the crash */ }
      await writeRouteDiagnostic(diagnostic);
    } else {
      process.stderr.write("Omega requires --instruction-file, --workdir, --model and --result.\n");
    }
    return 1;
  }
}

process.exit(await main());
