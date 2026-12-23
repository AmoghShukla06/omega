// Pure helpers for bench/lightspeed/society-scale.mjs: argument parsing, loading runScaleTier from a
// bench/society-1000-scale/run-bench.mjs that does not export it, and the measure() summary. No
// workspace package is imported here, so `node --test bench/lightspeed/*.test.mjs` runs these without
// a build.

export const NAME = "society-scale";
export const LABEL = "deterministic fixture, not a live provider";
// Rounds per tier: enough that a tier's median and min are not one noisy run.
export const DEFAULT_ROUNDS = 25;
export const DEFAULT_WARMUPS = 3;

/** The four tiers of bench/society-1000-scale/run-bench.mjs main(), with the same configs. */
export const TIERS = Object.freeze([
  { label: "100-agents", teams: 4, squadsPerTeam: 5, agentsPerSquad: 5, tasksPerStage: 200 },
  { label: "500-agents", teams: 5, squadsPerTeam: 4, agentsPerSquad: 25, tasksPerStage: 1000 },
  { label: "1000-agents", teams: 8, squadsPerTeam: 5, agentsPerSquad: 25, tasksPerStage: 2000 },
  {
    label: "2000-agents-peak",
    teams: 16,
    squadsPerTeam: 5,
    agentsPerSquad: 25,
    tasksPerStage: 4000,
  },
]);

/** Notes every summary starts with. */
export const BASE_NOTES = Object.freeze([
  LABEL,
  "Each tier runs bench/society-1000-scale/run-bench.mjs runScaleTier in this process: warm-up runs are discarded, then the measured rounds run one after another. Only section 2 of that bench runs here, not the sandbox, SSE or SIGKILL sections.",
  "Counters come from the first measured round of each tier: published, delivered and unrouted publishes, rejected and dropped messages, and completed tasks. countMismatches counts later rounds whose counts differ from it. delivered and unrouted exist only where run-bench.mjs reports them; a tree without them has no such counter.",
  "info values (publishes per second, workflow ms, publish latency) are noisy and reported only: median, min and max over the measured rounds of one run.",
]);

const COUNT_FIELDS = [
  ["published", (row) => row.messagesPublished],
  ["delivered", (row) => row.messagesDelivered],
  ["unrouted", (row) => row.messagesUnrouted],
  ["rejected", (row) => row.invariants?.rejectedMessages],
  ["dropped", (row) => row.invariants?.droppedMessages],
  ["tasksCompleted", (row) => row.tasksCompleted],
];

const USAGE = `Usage: [--json] [--rounds ${DEFAULT_ROUNDS}] [--warmups ${DEFAULT_WARMUPS}]`;

/** `--json`, `--rounds N` (at least 1) and `--warmups N` (0 or more). */
export function parseCliArgs(argv) {
  const options = { json: false, rounds: DEFAULT_ROUNDS, warmups: DEFAULT_WARMUPS };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--json") {
      options.json = true;
    } else if (flag === "--rounds" || flag === "--warmups") {
      const value = Number(argv[index + 1]);
      const least = flag === "--rounds" ? 1 : 0;
      if (!Number.isInteger(value) || value < least)
        throw new Error(`${flag} needs an integer of at least ${least}. ${USAGE}`);
      options[flag.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument ${flag}. ${USAGE}`);
    }
  }
  return options;
}

const EXPORTED = /^export async function runScaleTier\(/m;
const PRIVATE = "\nasync function runScaleTier(";
const MAIN_CALL = "main().catch((error) => {\n  console.error(error);\n  process.exit(1);\n});";

/**
 * How to load runScaleTier from the text of a run-bench.mjs. A file that exports it is imported as it
 * is: { patched: false }. An older file keeps it private and calls main() when imported, which runs
 * all five sections; for that one this returns { patched: true, source } with the function exported
 * and the trailing main() call removed, to be imported from a copy in the same directory. Throws when
 * the text matches neither shape. Pure.
 */
export function exposeRunScaleTier(source) {
  const text = String(source);
  if (EXPORTED.test(text)) return { patched: false };
  const trimmed = text.trimEnd();
  if (text.split(PRIVATE).length !== 2 || !trimmed.endsWith(MAIN_CALL)) {
    throw new Error(
      "run-bench.mjs neither exports runScaleTier nor has one private runScaleTier and a trailing main() call.",
    );
  }
  const body = trimmed.slice(0, -MAIN_CALL.length).replace(PRIVATE, `\nexport ${PRIVATE.slice(1)}`);
  return { patched: true, source: `${body}\n` };
}

/** Rounds to `digits` decimals. Pure. */
export function roundTo(value, digits = 2) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/** The median of a non-empty list of numbers. Pure. */
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function countsOf(row) {
  const counts = {};
  for (const [key, read] of COUNT_FIELDS) {
    const value = read(row);
    if (Number.isFinite(value)) counts[key] = value;
  }
  return counts;
}

function sameCounts(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

/** Sets `<prefix>.median`, `.min` and `.max` of the finite values; sets nothing when there is none. */
function spread(info, prefix, values, digits) {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return;
  info[`${prefix}.median`] = roundTo(median(finite), digits);
  info[`${prefix}.min`] = roundTo(Math.min(...finite), digits);
  info[`${prefix}.max`] = roundTo(Math.max(...finite), digits);
}

/**
 * The shared bench/lightspeed result `{ name, counters, info, notes }` from
 * [{ label, rows }] (each row a runScaleTier result of a measured round). Pure.
 */
export function summarizeSociety(tiers, { node = "", harness = "", warmups = 0 } = {}) {
  const counters = { tiersMeasured: 0, roundsMeasured: 0 };
  const info = { node, harness, warmups };
  for (const { label, rows } of tiers) {
    if (!Array.isArray(rows) || rows.length === 0) continue;
    counters.tiersMeasured += 1;
    counters.roundsMeasured += rows.length;
    const first = countsOf(rows[0]);
    for (const [key, value] of Object.entries(first)) counters[`${label}.${key}`] = value;
    counters[`${label}.countMismatches`] = rows.filter(
      (row) => !sameCounts(countsOf(row), first),
    ).length;
    spread(
      info,
      `${label}.pubPerSec`,
      rows.map((row) => row.messagesPerSec),
      1,
    );
    spread(
      info,
      `${label}.workflowMs`,
      rows.map((row) => row.workflowMs),
      3,
    );
    spread(
      info,
      `${label}.msgP50Us`,
      rows.map((row) => row.msgLatencyUs?.p50),
      1,
    );
  }
  return { name: NAME, counters, info, notes: [...BASE_NOTES] };
}

/** A short plain-text table of a summary, one line per tier. Pure. */
export function formatTable(report) {
  const lines = [`${report.name} (${report.info.harness}, Node ${report.info.node})`];
  for (const { label } of TIERS) {
    const published = report.counters[`${label}.published`];
    if (published === undefined) continue;
    const delivered = report.counters[`${label}.delivered`] ?? "n/a";
    const unrouted = report.counters[`${label}.unrouted`] ?? "n/a";
    const pub = report.info[`${label}.pubPerSec.median`];
    const low = report.info[`${label}.pubPerSec.min`];
    const high = report.info[`${label}.pubPerSec.max`];
    lines.push(
      `  ${label}: published=${published} delivered=${delivered} unrouted=${unrouted} pub/s median=${pub} [${low}..${high}]`,
    );
  }
  return lines.join("\n");
}
