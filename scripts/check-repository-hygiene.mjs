import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";

export const EXPERIMENT_KINDS = new Set([
  "external-benchmark",
  "deterministic-fixture",
  "system-simulation",
  "browser-e2e",
  "state-scale",
  "lineage-experiment",
  "adapter-lab",
]);

export const EXPERIMENT_STATUSES = new Set([
  "planned",
  "ready",
  "active",
  "completed",
  "held",
  "archived",
  "fixture",
]);

// Exceptions require an exact path and a matching .gitignore negation.
export const CURATED_JSONL_EVIDENCE = new Set();

/** Check both directions: curated paths must be addable and negations must name curated paths. */
export function checkCuratedEvidenceAdmission(repositoryRoot, {
  checkIgnore = gitCheckIgnore,
  curatedPaths = CURATED_JSONL_EVIDENCE,
} = {}) {
  const violations = [];
  const curated = [...curatedPaths];
  const curatedSet = new Set(curated);
  const ignored = checkIgnore(repositoryRoot, curated);
  if (ignored === null) {
    return [violation(
      ".gitignore",
      "curated-evidence-unanswerable",
      "git check-ignore could not be run, so whether the curated evidence is re-addable is UNKNOWN; " +
        "this is reported as a failure rather than as a pass",
    )];
  }
  for (const path of curated) {
    const rule = ignored.get(path);
    if (rule === undefined) continue;
    violations.push(violation(
      path,
      "curated-evidence-unre-addable",
      `curated evidence is ignored by ${rule}, so it survives only because it is already tracked — ` +
        "delete it and `git add` cannot put it back; add a `!` negation naming this path in .gitignore",
    ));
  }

  const gitignorePath = resolve(repositoryRoot, ".gitignore");
  let text;
  try {
    text = readFileSync(gitignorePath, "utf8");
  } catch (error) {
    return [...violations, violation(
      ".gitignore",
      "curated-evidence-unanswerable",
      `.gitignore could not be read: ${error instanceof Error ? error.message : String(error)}`,
    )];
  }
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line.startsWith("!") || !line.endsWith(".jsonl")) continue;
    const named = line.slice(1);
    if (curatedSet.has(named)) continue;
    violations.push(violation(
      ".gitignore",
      "orphan-jsonl-negation",
      `.gitignore:${index + 1} un-ignores \`${named}\`, which curated evidence admission does not admit — ` +
        "a negation the reviewed allowlist has never seen is an unreviewed hole; delete it or add the path",
    ));
  }
  return violations;
}

/**
 * Which of `paths` git ignores, and by which rule. `null` when git cannot answer at all — never an
 * empty map, because an empty map is indistinguishable from "nothing is ignored" and would turn an
 * unrunnable check into a silent pass.
 */
function gitCheckIgnore(repositoryRoot, paths) {
  if (paths.length === 0) return new Map();
  const result = spawnSync("git", ["check-ignore", "--no-index", "-v", "--stdin", "-z"], {
    cwd: repositoryRoot,
    input: `${paths.join("\0")}\0`,
    encoding: "utf8",
    windowsHide: true,
  });
  // 0 = some path is ignored, 1 = none is, anything else (128, ENOENT) means git did not answer.
  if (result.error || (result.status !== 0 && result.status !== 1)) return null;
  return regroupCheckIgnore(result.stdout ?? "");
}

/**
 * `git check-ignore -v -z` emits four NUL-delimited fields per match —
 * `source\0linenum\0pattern\0pathname\0` — so the records have to be re-grouped in fours rather
 * than split per line. A path that matched NO rule is simply absent from the output.
 *
 * A MATCH IS NOT AN ANSWER. `-v` reports the last pattern that matched, and that pattern may be a
 * NEGATION, in which case the path is explicitly NOT ignored. The first version of this read any
 * match as "ignored" and reported all three curated files as un-re-addable immediately after the
 * `.gitignore` fix that made them re-addable — a false red, which is the failure mode that gets a
 * check switched off. Only a positive pattern ignores.
 */
export function regroupCheckIgnore(stdout) {
  const fields = stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const ignored = new Map();
  for (let index = 0; index + 4 <= fields.length; index += 4) {
    const [source, linenum, pattern, pathname] = fields.slice(index, index + 4);
    if (pattern.startsWith("!")) continue;
    ignored.set(pathname, `${source}:${linenum}:${pattern}`);
  }
  return ignored;
}
/**
 * The public tree's boundary, by PATH. Internal working records (program ledgers, QA receipts,
 * session reports, unpublished drafts, retired code) were removed before the repository went
 * public; these rules keep them from coming back. `.gitignore` carries the same boundary, and
 * `checkInternalIgnoreCoverage` checks that it does, but an ignore rule does not stop `git add -f`
 * and does not apply to a path that is already tracked, so the tracked tree is checked here.
 */
export const INTERNAL_DIRECTORY_PREFIXES = Object.freeze([
  "archive/",
  "docs/consolidation/",
  "docs/context-reports/",
  "docs/papers/",
  "docs/research/",
  "docs/testing/",
]);

/** Dated status and audit notes accumulated at the docs root; only these three files belong there. */
export const PUBLIC_DOCS_ROOT_FILES = new Set([
  "docs/OPEN-CORE-BOUNDARY.md",
  "docs/README.md",
  "docs/REPOSITORY-MIGRATION.md",
]);

/**
 * The only files that may be tracked under `docs/programs/`, by exact path. Named, never globbed,
 * for the same reason as CURATED_JSONL_EVIDENCE: a directory rule would publish every future file
 * written beside these unreviewed.
 *
 * - `memory-eval/`: the evidence behind the published memory and cognee claims (the reports, the
 *   probes that reproduce them, and the recordings they cite). Recorded absolute paths in them were
 *   rewritten to placeholders before publication.
 * - `memory-representation/README.md` and `memory-vs-cognee-deep.md`: design notes linked from the
 *   site-built `docs/memory` pages, whose relative links fail the site build if these go.
 *
 * `checkPublicProgramAllowlist` reports an entry that is no longer tracked, so the list can only
 * shrink deliberately.
 */
export const PUBLIC_PROGRAM_FILES = new Set([
  "docs/programs/memory-representation/README.md",
  "docs/programs/memory-vs-cognee-deep.md",
]);

const RUN_EVIDENCE_PATH_PATTERN = /(?:^|\/)pty-harness\/evidence\//;
const INTERNAL_TRACKER_PATH_PATTERN = new RegExp("(?:^|[/_.-])(?:" + "ome|rl)[-_]?[0-9]{2,}", "i");

/**
 * Where a tracked path sits relative to the public boundary. Separate from `classifyTrackedPath`,
 * which classifies generated state and data, so each keeps its own categories.
 */
export function classifyPublicTreePath(repositoryPath, { publicProgramFiles = PUBLIC_PROGRAM_FILES } = {}) {
  const path = normalizeRepositoryPath(repositoryPath);
  if (
    RUN_EVIDENCE_PATH_PATTERN.test(path) ||
    path.split("/").some((segment) => segment.endsWith(".sqlite.evidence"))
  ) {
    return violation(
      path,
      "run-evidence",
      "harness run evidence (content-addressed run blobs, sqlite evidence sidecars) is produced by a run " +
        "and must not be tracked; keep it under the ignored .omega/ tree",
    );
  }
  const prefix = INTERNAL_DIRECTORY_PREFIXES.find((candidate) => path.startsWith(candidate));
  if (prefix) {
    return violation(
      path,
      "internal-material",
      `${prefix} holds internal working records (program evidence, session reports, receipts, drafts) ` +
        "and is not part of the public tree",
    );
  }
  if (path.startsWith("docs/programs/") && !publicProgramFiles.has(path)) {
    return violation(
      path,
      "internal-material",
      "docs/programs/ is published by exact name only and this file is not in PUBLIC_PROGRAM_FILES; " +
        "program records stay internal unless a published page needs them, and then the path is added there",
    );
  }
  if (/^docs\/[^/]+$/.test(path) && !PUBLIC_DOCS_ROOT_FILES.has(path)) {
    return violation(
      path,
      "internal-material",
      "dated status and audit notes do not belong in the public tree; only " +
        `${[...PUBLIC_DOCS_ROOT_FILES].map((file) => file.slice("docs/".length)).join(", ")} live directly under docs/`,
    );
  }
  if (INTERNAL_TRACKER_PATH_PATTERN.test(path)) {
    return violation(
      path,
      "internal-tracker-path",
      "tracked file and directory names must describe behavior rather than cite an internal tracker id",
    );
  }
  return null;
}

/** Each published program path must be tracked. */
export function checkPublicProgramAllowlist(trackedFiles, publicProgramFiles = PUBLIC_PROGRAM_FILES) {
  const tracked = new Set(trackedFiles.map(normalizeRepositoryPath));
  return [...publicProgramFiles].filter((path) => !tracked.has(path)).map((path) => violation(
    path,
    "internal-allowlist-stale",
    "PUBLIC_PROGRAM_FILES names a file that is not tracked; remove the entry so the published set " +
      "only changes by a reviewed edit",
  ));
}

/**
 * Paths `.gitignore` must ignore, one inside each internal directory and one of each run-evidence
 * shape. They do not exist; `git check-ignore --no-index` answers for the rules alone.
 */
export const INTERNAL_IGNORE_PROBES = Object.freeze([
  ...INTERNAL_DIRECTORY_PREFIXES.map((prefix) => `${prefix}__probe__.md`),
  "docs/programs/__probe__/README.md",
  "bench/harnesses/x/pty-harness/evidence/__probe__",
  "a/b.sqlite.evidence/__probe__",
]);

/**
 * `.gitignore` carries the public boundary too, so `git add` refuses internal material before this
 * checker has to. Both directions are asked of the RULES, as for the curated evidence: every probe
 * must be ignored, and no PUBLIC_PROGRAM_FILES entry may be, or deleting a published file would
 * leave `git add` unable to restore it. A failure to answer is reported as a failure.
 */
export function checkInternalIgnoreCoverage(repositoryRoot, {
  checkIgnore = gitCheckIgnore,
  publicProgramFiles = PUBLIC_PROGRAM_FILES,
  probes = INTERNAL_IGNORE_PROBES,
} = {}) {
  const publicFiles = [...publicProgramFiles];
  const ignored = checkIgnore(repositoryRoot, [...probes, ...publicFiles]);
  if (ignored === null) {
    return [violation(
      ".gitignore",
      "internal-ignore-unanswerable",
      "git check-ignore could not be run, so whether .gitignore keeps internal material out is UNKNOWN; " +
        "this is reported as a failure rather than as a pass",
    )];
  }
  const violations = [];
  for (const probe of probes) {
    if (ignored.has(probe)) continue;
    violations.push(violation(
      probe,
      "internal-material-not-ignored",
      ".gitignore does not ignore this path, so internal material there could be added without -f; " +
        "restore the public-boundary rules at the end of .gitignore",
    ));
  }
  for (const path of publicFiles) {
    const rule = ignored.get(path);
    if (rule === undefined) continue;
    violations.push(violation(
      path,
      "public-file-ignored",
      `published file is ignored by ${rule}, so it survives only because it is already tracked; ` +
        "add a negation for it after that rule",
    ));
  }
  return violations;
}

const OMEGA_HISTORY_SCRATCH_ROOT =
  "docs/programs/omega-self-improvement/history/scratch";

const ROOT_STATE_DIRECTORIES = new Set([
  ".benchmarks",
  "_omega_work",
  "app",
  "bench-headtohead",
  "extracted",
  "extracted_source",
  "filings",
  "figures",
  "flavors",
  "images",
  "jobs",
  "jobs-failtest",
  "jobs-test",
  "latex_orig_candidate",
  "logs",
  "research",
  "run-isolated",
]);

const ROOT_SOURCE_DATA_ALLOWLIST = new Set([
  "biome.json",
  "omega.agent.json",
  "package.json",
  "product-boundary.json",
  "tsconfig.base.json",
]);

const ROOT_BENCHMARK_EXTENSIONS = [
  ".bbl",
  ".bib",
  ".bin",
  ".bst",
  ".cls",
  ".csv",
  ".dat",
  ".dna",
  ".fasta",
  ".htm",
  ".html",
  ".jpeg",
  ".jpg",
  ".json",
  ".jsonl",
  ".mov",
  ".mp3",
  ".mp4",
  ".pdb",
  ".pdf",
  ".pkl",
  ".png",
  ".py",
  ".tar.gz",
  ".tex",
  ".txt",
  ".vtt",
  ".wav",
  ".xls",
  ".xlsx",
  ".xml",
];

const EXPERIMENT_OUTPUT_DIRECTORIES = new Set([
  "artifacts",
  "checkpoints",
  "data",
  "output",
  "outputs",
  "playwright-report",
  "reports",
  "results",
  "runs",
  "test-results",
]);

const FIXTURE_DIRECTORIES = new Set([
  "__fixtures__",
  "fixture",
  "fixtures",
  "test-data",
  "testdata",
]);

const PYTHON_GENERATED_DIRECTORIES = new Set([
  ".hypothesis",
  ".mypy_cache",
  ".nox",
  ".pyre",
  ".pytest_cache",
  ".pytype",
  ".ruff_cache",
  ".tox",
  ".venv",
  "ENV",
  "__pycache__",
  "coverage",
  "env",
  "htmlcov",
  "site-packages",
  "venv",
]);

const DATA_FILE_PATTERN =
  /\.(?:arrow|ckpt|checkpoint|db|db3|feather|h5|hdf5|jsonl|ndjson|npy|npz|parquet|pickle|pkl|pt|pth|safetensors|sqlite|sqlite3)$/i;
const DATABASE_SIDECAR_PATTERN = /\.(?:db|db3|sqlite|sqlite3)-(?:journal|shm|wal)$/i;
const PYTHON_BYTECODE_PATTERN = /\.(?:pyc|pyo|pyd)$/i;
const MAINTAINED_SOURCE_PATTERN = /\.(?:cjs|cts|js|jsx|mjs|mts|py|sh|ts|tsx)$/i;
const TEST_SOURCE_PATTERN = /(?:^test(?:[._-].*)?|.*[._-](?:test|spec)(?:[._-].*)?)\.(?:cjs|cts|js|jsx|mjs|mts|py|sh|ts|tsx)$/i;
const PERSONAL_PATH_PATTERNS = [
  new RegExp("/" + "Users" + "/[A-Za-z0-9._-]+(?:/|$)", "g"),
  new RegExp("[A-Za-z]:\\\\+" + "Users" + "\\\\+[A-Za-z0-9._-]+(?:\\\\+|$)", "g"),
];
const PRIVATE_CONFIG_LITERAL_PATTERN = /["'`][^"'`\r\n]*(?:\.env(?:\.[A-Za-z0-9._-]+)?|(?:credentials?|application[_-]?default[_-]?credentials|service[_-]?account|client[_-]?secret|api[_-]?keys?)[^"'`\\/]*\.json)[^"'`\r\n]*["'`]/i;
const DIRECT_FILE_READ_CALL_PATTERN = /\b(?:readFileSync|createReadStream)\s*\(|\b(?:fs|fsp|fsPromises)(?:\.promises)?\.readFile\s*\(/;
const BARE_ASYNC_READ_IMPORT_PATTERN = /import\s*{[^}]*\breadFile\b[^}]*}\s*from\s*["']node:fs(?:\/promises)?["']/s;

function violation(path, category, reason) {
  return { path, category, reason };
}

function normalizeRepositoryPath(path) {
  return String(path).replace(/^\.\//, "");
}

function hasPathSegment(path, names) {
  return path.split("/").some((segment) => names.has(segment));
}

function classifyKnownRunState(path) {
  if (/^examples\/.*\.draft\.(?:cjs|js|mjs|py|sh|ts|tsx)$/.test(path)) {
    return violation(
      path,
      "example-draft-code",
      "unwired executable drafts must not be tracked as maintained example source",
    );
  }

  if (/^examples\/[^/]+\/runs\//.test(path)) {
    return violation(
      path,
      "example-run-output",
      "generated example run code or output must not be tracked",
    );
  }

  if (path.startsWith(`${OMEGA_HISTORY_SCRATCH_ROOT}/`)) {
    const scratchPath = path.slice(OMEGA_HISTORY_SCRATCH_ROOT.length + 1);
    if (scratchPath.includes("/") || !scratchPath.endsWith(".md")) {
      return violation(
        path,
        "omega-history-scratch",
        "benchmark or society-generated history scratch must not be tracked",
      );
    }
  }

  if (/^packages\/cli\/(?:scripts\/tui-e2e\/)?\.omega(?:\/|$)/.test(path)) {
    return violation(path, "cli-omega-state", "CLI .omega state must not be tracked");
  }

  if (hasPathSegment(path, new Set([".omega"]))) {
    return violation(path, "omega-state", ".omega content must not be tracked");
  }

  const [rootSegment] = path.split("/");
  if (ROOT_STATE_DIRECTORIES.has(rootSegment)) {
    return violation(path, "root-run-state", "known root benchmark or run state must not be tracked");
  }

  if (
    /^(?:2003\.12748_src|2103\.07786_src|extracted_.+|paper[^/]*|source[^/]*|src2_dir|src_.+|src[^/]*_dir)(?:\/|$)/.test(
      path,
    ) ||
    /^\.tool_(?:self_?test|.+selftest.*)(?:\/|$)/.test(path) ||
    /^\.omega-[^/]*\.mjs$/.test(path)
  ) {
    return violation(path, "root-run-state", "known root benchmark or run state must not be tracked");
  }

  if (
    path === "docs/testing/.runs" ||
    path.includes("/docs/testing/.runs/") ||
    path.startsWith("docs/testing/.runs/") ||
    path.startsWith("docs/programs/omega-universal-agent/runs-out/") ||
    path.startsWith("examples/rsi/state/")
  ) {
    return violation(path, "run-state", "known generated run state must not be tracked");
  }

  if (
    path.startsWith("rsi/runtime/omega-brain/") ||
    /^rsi\/runtime\/omega-org\.(?:audit|ledger|recall)(?:\.[^/]+)?\.jsonl$/.test(path) ||
    /^rsi\/runtime\/omega-org\.mesh(?:\.[^/]+)?\.json$/.test(path) ||
    path === "rsi/runtime/governance-feedback.md"
  ) {
    return violation(path, "rsi-mutable-state", "known RSI mutable state must not be tracked");
  }

  const segments = path.split("/");
  if (
    segments[0] === "experiments" &&
    segments.length >= 4 &&
    EXPERIMENT_OUTPUT_DIRECTORIES.has(segments[2])
  ) {
    return violation(path, "experiment-output", "generated experiment output must not be tracked");
  }

  if (
    path.startsWith("apps/console/playwright-report/") ||
    path.startsWith("apps/console/test-results/")
  ) {
    return violation(path, "console-playwright-output", "console Playwright output must not be tracked");
  }

  if (!path.includes("/") && !ROOT_SOURCE_DATA_ALLOWLIST.has(path)) {
    const lowerPath = path.toLowerCase();
    if (ROOT_BENCHMARK_EXTENSIONS.some((extension) => lowerPath.endsWith(extension))) {
      return violation(path, "root-benchmark-artifact", "loose root benchmark artifacts must not be tracked");
    }
  }

  return null;
}

function isFixturePath(path) {
  return hasPathSegment(path, FIXTURE_DIRECTORIES);
}

function isExplicitSourceFixture(path) {
  const basename = path.split("/").at(-1) || "";
  return isFixturePath(path) || TEST_SOURCE_PATTERN.test(basename);
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

export function classifyMaintainedSourceContent(repositoryPath, content) {
  const path = normalizeRepositoryPath(repositoryPath);
  if (!MAINTAINED_SOURCE_PATTERN.test(path) || isExplicitSourceFixture(path)) return [];

  const text = String(content || "");
  const fileReadCallPattern = BARE_ASYNC_READ_IMPORT_PATTERN.test(text)
    ? /\b(?:readFile|readFileSync|createReadStream)\s*\(|\b(?:fs|fsp|fsPromises)(?:\.promises)?\.readFile\s*\(/
    : DIRECT_FILE_READ_CALL_PATTERN;
  const violations = [];

  /**
   * A NUL byte in maintained source. This check exists because it happened: a cache key written as
   * `${root}<NUL>${relative}` put a raw NUL into `docs/memory/scripts/check-citations.mjs`, and
   * NOTHING in this repository could see it. `node --check` parses it happily — a NUL is a legal
   * string character. `git` stores it without complaint. The clone audit parse-checks every probe
   * and passed. This script checked for a NUL in a PATH and never in CONTENT. The only symptom was
   * that `file` began calling a 580-line ES module "data" and `grep` silently refused to match in
   * it without `-a`, which is how a search for a function that is present returns nothing.
   *
   * Reported by line so the fix is a one-line edit rather than a hunt through a file the tools have
   * decided is binary. `\u0000` is the escape that means the same thing and stays greppable.
   */
  const nul = text.indexOf(String.fromCharCode(0));
  if (nul !== -1) {
    violations.push(violation(
      path,
      "source-nul-byte",
      `maintained source contains a NUL byte at line ${lineNumberAt(text, nul)}; git, \`node --check\` ` +
        "and every parser accept it, but `file` classifies the module as binary data and `grep` stops " +
        "matching without -a. Write it as the escape `\\u0000`.",
    ));
  }
  const seen = new Set();
  const add = (category, reason, offset) => {
    const line = lineNumberAt(text, offset);
    const key = category + "\0" + line;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push(violation(path + ":" + line, category, reason));
  };

  for (const pattern of PERSONAL_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      add(
        "personal-absolute-path",
        "maintained source must not embed a personal home-directory path",
        match.index,
      );
    }
  }

  const lines = text.split(/\r?\n/);
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const callOffset = line.search(fileReadCallPattern);
    if (callOffset >= 0) {
      let statement = line.slice(callOffset);
      for (let lookahead = 1; lookahead <= 4 && !statement.includes(";") && index + lookahead < lines.length; lookahead += 1) {
        statement += "\n" + lines[index + lookahead];
      }
      if (PRIVATE_CONFIG_LITERAL_PATTERN.test(statement)) {
        add(
          "private-config-read",
          "maintained source must receive credentials or environment through explicit runtime configuration, not read a literal private file",
          offset + callOffset,
        );
      }
    }
    offset += line.length + 1;
  }

  return violations;
}

/**
 * The public tree's boundary, by CONTENT. Every tracked text file is scanned: docs, data, tests and
 * fixtures alike, because a home directory, an agent's scratch path or a colleague's address is
 * just as public in a fixture as in a README. A file with a NUL byte is binary and skipped.
 *
 * Each pattern below is assembled by concatenation so that this file, and its test, are not
 * findings of the rules they define. Findings name the file, the line and the pattern, never the
 * matched text, so a CI log does not repeat the value it refused.
 */

/**
 * Names that stand for "some user" in fixtures, redaction tests and container docs. A match whose
 * user name is in this set, or starts with `<`, `$`, `{` or `.` (a placeholder, a variable or a
 * dot-directory), is not a finding. Never add a real person's name here: rewrite the path instead.
 */
export const PLACEHOLDER_USERS = new Set([
  "alice",
  "ana",
  "another",
  "config.json",
  "dev",
  "fixture",
  "historical",
  "me",
  "name",
  "new",
  "nobody",
  "node",
  "omega",
  // The browser-takeover image's own system account, and the hosted sandbox's workspace root.
  "omega-chromium",
  "omega-workspaces",
  "operator",
  "report.txt",
  "runner",
  "someone",
  "test",
  "u",
  "user",
  "x",
  "you",
]);

/** Published company role addresses. Any other local part at the company domain is a person's. */
export const ROLE_ADDRESSES = new Set([
  "conduct",
  "contact",
  "hello",
  "legal",
  "no-reply",
  "noreply",
  // The project's commit identity: every commit of the public snapshot is authored by it.
  "oss",
  "privacy",
  "security",
  "support",
]);

const USERS_SEGMENT = "Users";
const HOME_SEGMENT = "home";
const AGENT_TEMP_PREFIX = "/tmp/" + "claude-";
const SCRATCHPAD_SEGMENT = "scratch" + "pad";
const OWNER_KEY_DIRECTORY = "Documents/" + "keys";
const SSH_KEY_DIRECTORY = "keys/" + "ssh";
const VERTEX_KEY_FILE = "vertex" + "-creds";
const PERSONAL_MAIL_DOMAINS = "gmail|googlemail|icloud|proton|protonmail|hotmail|yahoo|outlook|live|aol";
const COMPANY_MAIL_DOMAIN = "future-?agi" + "\\.(?:com|ai)";
/** A JSON-escaped separator (`\/`) is a path separator too. */
const ESCAPED_SLASH = "(?:/|\\\\/)";
const COMPANY_CLOUD_PROJECT = "future-?agi" + "-?(?:primary|prod(?:uction)?|staging)\\b";
const SLACK_ARCHIVE = "slack" + "\\.com/archives/";
const LINEAR_ISSUE = "linear" + "\\.app/[A-Za-z0-9_-]+/issue/";
const NOTION_PAGE = "notion" + "\\.so/[A-Za-z0-9_-]+/";
const GOOGLE_DOCUMENT = "(?:docs|drive)" + "\\.google\\.com/";
const AWS_ARN_ACCOUNT = "arn:" + "aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:([0-9]{12}):";
const ECR_REGISTRY = "\\.dkr" + "\\.ecr\\.";
const PLACEHOLDER_ACCOUNT_IDS = new Set(["000000000000", "111111111111", "123456789012", "999999999999"]);
const CLAUDE_SESSION_STORE = "\\.claude" + "/projects/";
const CODEX_SESSION_STORE = "\\.codex" + "/sessions/";
const CODEX_ROLLOUT = "rollout" + "-[0-9]{4}-[0-9]{2}-[0-9]{2}T";
const SESSION_RESUME = "(?:claude (?:--resume|-r)|codex resume) " + "[0-9a-f]{8}-";

const PERSONAL_PATH_REMEDY =
  "write $HOME/, <repo>/ or a placeholder user (PLACEHOLDER_USERS) instead of a real home directory";
const AGENT_SESSION_REMEDY =
  "an AI coding session's scratch path is private to that machine; use $TMPDIR/omega-<purpose>/ or a fixture path";
const CREDENTIAL_REMEDY =
  "do not name a private key location; refer to the key through $GOOGLE_APPLICATION_CREDENTIALS or another variable";
const INTERNAL_IDENTIFIER_REMEDY =
  "internal workspace links, cloud account and project ids and public host addresses do not belong in the " +
  "public tree; use a placeholder (123456789012, my-project, 203.0.113.10, https://example.com/...)";
/**
 * Internal decision and tracker references: internal rulings logs, numbered decision notes,
 * linear-style issue ids, connector program tracker ids (CN<n>-pre, IR-/RV- review items,
 * OM<n>-<n> lanes), and integration rounds. They mean nothing to a reader of the public tree and
 * point at records that are not in it. Assembled by concatenation so this file does not match its
 * own rule.
 */
const PROGRAM_RULING_REFERENCE = [
  "OWNER-" + "RULINGS",
  "[Oo]wner " + "rulings?\\b",
  "\\bRL(?:'s)?(?:\\s+[A-Za-z0-9]+)?\\s+" + "rulings?\\b",
  "\\bOME-" + "\\d{2,}\\b",
  "\\b[Oo][Mm]" + "[Ee][-_]?[0-9]{3,}\\b",
  "\\b[Rr]" + "[Ll][-_]?[0-9]{4}\\b",
  "\\b(?:IR|RV)-" + "CN\\d",
  "\\bCN\\d+-?" + "pre\\b",
  "\\bOM\\d+-" + "\\d+\\b",
  "[Ii]ntegration " + "round \\d",
].join("|");
const PROGRAM_RULING_REMEDY =
  "public code and docs say why, never which internal ruling, tracker item or integration round decided it; state the reason instead";
const EMAIL_REMEDY =
  `use an example.com address; the company role addresses allowed are ${[...ROLE_ADDRESSES].join(", ")}`;

/**
 * Addresses that may appear in a network context: private, loopback, link-local, shared (RFC 6598),
 * benchmark (RFC 2544) and documentation (RFC 5737) ranges, multicast and reserved space, plus the
 * public addresses that are conventional stand-ins in examples and tests.
 */
const CONVENTIONAL_PUBLIC_ADDRESSES = new Set([
  "1.0.0.1", "1.1.1.1", "1.2.3.4", "5.6.7.8", "8.8.4.4", "8.8.8.8",
  // example.com
  "93.184.215.14", "93.184.216.34",
  // range-boundary probes for reserved-range classifiers (172.32.0.1, 192.0.3.1, 192.0.78.1) and the cloud
  // wire-server address egress gates deny (168.63.129.16)
  "172.32.0.1", "192.0.3.1", "192.0.78.1", "168.63.129.16",
]);

export function isNonIdentifyingIpv4(octets) {
  const [a, b, c] = octets;
  if (octets.some((octet) => octet > 255)) return true;
  if (CONVENTIONAL_PUBLIC_ADDRESSES.has(octets.join("."))) return true;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

/**
 * The match starts at the first dot of an address. Read the first octet backwards, then require a
 * network context: `scheme://` or `user@` before it, or `:port` or `/path` after it. A dotted
 * quad with no such context is an OID, a version or a number, not a host.
 */
function publicIpv4InNetworkContext(match, text) {
  let start = match.index;
  while (start > match.index - 3 && start > 0 && /[0-9]/.test(text[start - 1])) start -= 1;
  if (start === match.index || /[0-9.]/.test(text[start - 1] ?? "")) return false;
  const octets = [text.slice(start, match.index), match[1], match[2], match[3]].map(Number);
  if (isNonIdentifyingIpv4(octets)) return false;
  const before = text.slice(Math.max(0, start - 3), start);
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 2);
  return before.endsWith("://") || before.endsWith("@") || /^:[0-9]/.test(after) || after.startsWith("/");
}

/**
 * `user` names the capture group holding a user name to test against PLACEHOLDER_USERS.
 *
 * Every regex starts at a literal, because a pattern that starts with a character class is retried
 * at every offset of every file and made the whole check five times slower. Where the identifying
 * part comes BEFORE the literal, the rule says how to read it: `precededBy` must match the text
 * that ends at the literal, and `localPart` reads an email local part backwards from the `@` and
 * tests it against ROLE_ADDRESSES.
 */
export const PUBLIC_CONTENT_RULES = Object.freeze([
  {
    id: "home-directory",
    category: "personal-path",
    pattern: "/" + USERS_SEGMENT + "/<name> (or JSON-escaped)",
    regex: new RegExp("/" + USERS_SEGMENT + ESCAPED_SLASH + "([A-Za-z0-9._<>{}$-]+)", "g"),
    user: 1,
    remedy: PERSONAL_PATH_REMEDY,
  },
  {
    id: "windows-home-directory",
    category: "personal-path",
    pattern: "C:\\" + USERS_SEGMENT + "\\<name> (any case)",
    regex: new RegExp("[A-Za-z]:(?:\\\\+|/)" + USERS_SEGMENT + "(?:\\\\+|/)([A-Za-z0-9._-]+)", "gi"),
    user: 1,
    remedy: PERSONAL_PATH_REMEDY,
  },
  {
    id: "linux-home-directory",
    category: "personal-path",
    pattern: "/" + HOME_SEGMENT + "/<name> (or JSON-escaped, or in a file:/// URL)",
    regex: new RegExp("/" + HOME_SEGMENT + ESCAPED_SLASH + "([A-Za-z0-9._-]+)", "g"),
    // A root-level /home only: not /var/lib/home or $XDG/home, but `file:///home` (two slashes) is.
    accept: (match, text) => {
      const before = text.slice(Math.max(0, match.index - 2), match.index);
      return before === "//" || !/[A-Za-z0-9._/}$-]/.test(before.slice(-1));
    },
    user: 1,
    remedy: PERSONAL_PATH_REMEDY,
  },
  {
    id: "encoded-home-directory",
    category: "personal-path",
    pattern: "-" + USERS_SEGMENT + "-<name>- (a home directory encoded into a folder name)",
    regex: new RegExp("(?<![^\\s/\"'`])-" + USERS_SEGMENT + "-([A-Za-z0-9]+)-", "g"),
    user: 1,
    remedy: PERSONAL_PATH_REMEDY,
  },
  {
    id: "url-encoded-home-directory",
    category: "personal-path",
    pattern: "%2F" + USERS_SEGMENT + "%2F<name> or %2F" + HOME_SEGMENT + "%2F<name>",
    regex: new RegExp("%2[Ff](?:" + USERS_SEGMENT + "|" + HOME_SEGMENT + ")%2[Ff]([A-Za-z0-9._-]+)", "g"),
    user: 1,
    remedy: PERSONAL_PATH_REMEDY,
  },
  {
    id: "tilde-user-home",
    category: "personal-path",
    pattern: "~<name>/ (another user's home directory)",
    regex: new RegExp("(?<![^\\s\"'`(=:])~([A-Za-z][A-Za-z0-9._-]+)/(?=[A-Za-z._])", "g"),
    user: 1,
    remedy: PERSONAL_PATH_REMEDY,
  },
  {
    id: "agent-temp-directory",
    category: "agent-session-path",
    pattern: AGENT_TEMP_PREFIX + "<n>",
    regex: new RegExp(AGENT_TEMP_PREFIX + "[0-9]", "g"),
    remedy: AGENT_SESSION_REMEDY,
  },
  {
    id: "agent-scratchpad",
    category: "agent-session-path",
    pattern: "<session-uuid>/" + SCRATCHPAD_SEGMENT,
    regex: new RegExp("/" + SCRATCHPAD_SEGMENT, "g"),
    precededBy: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    remedy: AGENT_SESSION_REMEDY,
  },
  {
    id: "agent-session-log",
    category: "agent-session-path",
    pattern: "an AI coding session's transcript store, rollout file or resume id",
    regex: new RegExp(
      [CLAUDE_SESSION_STORE, CODEX_SESSION_STORE, CODEX_ROLLOUT, SESSION_RESUME].join("|"),
      "g",
    ),
    remedy: AGENT_SESSION_REMEDY,
  },
  {
    id: "owner-key-directory",
    category: "owner-credential-path",
    pattern: `${OWNER_KEY_DIRECTORY} or ${SSH_KEY_DIRECTORY}`,
    regex: new RegExp(`${OWNER_KEY_DIRECTORY}|${SSH_KEY_DIRECTORY}(?:/|\\b)`, "g"),
    remedy: CREDENTIAL_REMEDY,
  },
  {
    id: "vertex-key-file",
    category: "owner-credential-path",
    pattern: VERTEX_KEY_FILE,
    regex: new RegExp(VERTEX_KEY_FILE, "g"),
    remedy: CREDENTIAL_REMEDY,
  },
  {
    id: "workspace-link",
    category: "internal-identifier",
    pattern: "a Slack archive, Linear issue, Notion workspace or Google Docs/Drive link",
    regex: new RegExp([SLACK_ARCHIVE, LINEAR_ISSUE, NOTION_PAGE, GOOGLE_DOCUMENT].join("|"), "g"),
    remedy: INTERNAL_IDENTIFIER_REMEDY,
  },
  {
    id: "company-cloud-project",
    category: "internal-identifier",
    pattern: "the company's cloud project id",
    regex: new RegExp(COMPANY_CLOUD_PROJECT, "gi"),
    remedy: INTERNAL_IDENTIFIER_REMEDY,
  },
  {
    id: "program-ruling-id",
    category: "internal-identifier",
    pattern: "an internal decision or tracker reference (internal rulings log, tracker issue id, connector tracker id, integration round)",
    regex: new RegExp(PROGRAM_RULING_REFERENCE, "g"),
    remedy: PROGRAM_RULING_REMEDY,
  },
  {
    id: "cloud-account-id",
    category: "internal-identifier",
    pattern: "a 12-digit AWS account id in an ARN or an ECR registry host",
    regex: new RegExp(AWS_ARN_ACCOUNT + "|" + ECR_REGISTRY, "g"),
    accept: (match, text) => {
      const account = match[1] ?? /(?:^|[^0-9])([0-9]{12})$/.exec(text.slice(Math.max(0, match.index - 13), match.index))?.[1];
      return account !== undefined && !PLACEHOLDER_ACCOUNT_IDS.has(account);
    },
    remedy: INTERNAL_IDENTIFIER_REMEDY,
  },
  {
    id: "public-ipv4",
    category: "internal-identifier",
    pattern: "a public IPv4 address used as a host (scheme://, user@, :port or /path)",
    regex: /\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})(?![0-9]|\.[0-9])/g,
    accept: publicIpv4InNetworkContext,
    remedy: INTERNAL_IDENTIFIER_REMEDY,
  },
  {
    id: "personal-email-domain",
    category: "personal-email",
    pattern: "<name>" + "@<personal mail domain>",
    regex: new RegExp("[A-Za-z0-9._%+-]@(?:" + PERSONAL_MAIL_DOMAINS + ")\\.", "gi"),
    remedy: EMAIL_REMEDY,
  },
  {
    id: "company-email",
    category: "personal-email",
    pattern: "<name>" + "@" + "futureagi.com (not a role address)",
    regex: new RegExp("@" + COMPANY_MAIL_DOMAIN + "\\b", "gi"),
    localPart: true,
    remedy: EMAIL_REMEDY,
  },
]);

/**
 * The few tracked files allowed to keep a match, each for ONE rule in ONE exact file. An entry
 * whose file is untracked, or no longer has a match for its rule, is reported as stale.
 */
export const CONTENT_ALLOWLIST = Object.freeze([
  {
    path: "packages/core/src/harness-os/model-planner/risk.ts",
    rule: "vertex-key-file",
    reason: "the token is an entry in a deny-list of secret file names (a security control)",
  },
  {
    path: "bench/harnesses/tui-real-simulation/pty-harness/exact-final-answer.test.mjs",
    rule: "personal-email-domain",
    reason: "synthetic customer data from the public WebArena benchmark",
  },
  {
    path: "packages/cli/src/chat/tui/browser-grounding.test.ts",
    rule: "personal-email-domain",
    reason: "synthetic customer data from the public WebArena benchmark",
  },
  {
    path: "packages/core/src/one-key-gateway.test.ts",
    rule: "tilde-user-home",
    reason: "a model catalogue id with a leading tilde, which the gateway must send as written",
  },
  {
    path: "packages/cli/src/connect/models-dev-snapshot.ts",
    rule: "tilde-user-home",
    reason: "generated models.dev catalog snapshot includes model ids with a leading tilde",
  },
  {
    path: "packages/cli/src/chat/local-diagnostics.test.ts",
    rule: "linux-home-directory",
    reason: "redaction fixtures for a placeholder user whose name looks like a file (alice.json), which the redactor must hide",
  },
  {
    path: "scripts/docs/generators.test.mjs",
    rule: "linux-home-directory",
    reason: "a lookalike path the docs sanitizer must leave unchanged",
  },
  {
    path: "scripts/release/licenses/color-convert-3f0e0d4e.LICENSE.txt",
    rule: "personal-email-domain",
    reason: "a third-party license, kept verbatim",
  },
]);

const UUID_LENGTH = 36;
const EMAIL_LOCAL_CHARACTER = /[A-Za-z0-9._%+-]/;

function emailLocalPartBefore(text, atIndex) {
  let start = atIndex;
  while (start > 0 && EMAIL_LOCAL_CHARACTER.test(text[start - 1])) start -= 1;
  return text.slice(start, atIndex);
}

function isPlaceholderUser(name) {
  const trimmed = name.replace(/[.-]+$/, "");
  // A placeholder user followed by a template interpolation (`alice${suffix}`) is still the placeholder.
  const interpolation = trimmed.indexOf("${");
  if (interpolation > 0 && PLACEHOLDER_USERS.has(trimmed.slice(0, interpolation))) return true;
  return trimmed === "" || PLACEHOLDER_USERS.has(trimmed) || /^[<${.]/.test(trimmed);
}

function lineLocator(text) {
  let starts;
  return (offset) => {
    if (!starts) {
      starts = [0];
      for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
        starts.push(index + 1);
      }
    }
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

function allowlistKey(path, rule) {
  return `${path}\u0000${rule}`;
}

/**
 * Personal paths, agent session paths, owner credential locations, internal identifiers and
 * personal email addresses in one tracked file. Returns one violation per rule family per line, as `path:line`, ordered by line.
 * `allowedHits` (a Set) records which CONTENT_ALLOWLIST entries were used, for checkContentAllowlist.
 */
export function classifyPublicContent(repositoryPath, content, {
  allowlist = CONTENT_ALLOWLIST,
  allowedHits,
  rules = PUBLIC_CONTENT_RULES,
} = {}) {
  const path = normalizeRepositoryPath(repositoryPath);
  const text = String(content ?? "");
  if (text.includes(String.fromCharCode(0))) return [];
  const exempt = new Set(allowlist.filter((entry) => entry.path === path).map((entry) => entry.rule));
  const lineAt = lineLocator(text);
  const seen = new Set();
  const found = [];
  rules.forEach((rule, order) => {
    rule.regex.lastIndex = 0;
    for (let match = rule.regex.exec(text); match; match = rule.regex.exec(text)) {
      if (rule.user && isPlaceholderUser(match[rule.user])) continue;
      if (rule.precededBy && !rule.precededBy.test(text.slice(Math.max(0, match.index - UUID_LENGTH), match.index))) {
        continue;
      }
      if (rule.accept && !rule.accept(match, text)) continue;
      if (rule.localPart) {
        const local = emailLocalPartBefore(text, match.index);
        if (local === "" || ROLE_ADDRESSES.has(local.toLowerCase())) continue;
      }
      if (exempt.has(rule.id)) {
        allowedHits?.add(allowlistKey(path, rule.id));
        continue;
      }
      const line = lineAt(match.index);
      const key = `${rule.category}\u0000${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({
        line,
        order,
        item: violation(`${path}:${line}`, rule.category, `matches ${rule.pattern} [${rule.id}]; ${rule.remedy}`),
      });
    }
  });
  return found.sort((a, b) => a.line - b.line || a.order - b.order).map(({ item }) => item);
}

/** Every CONTENT_ALLOWLIST entry must name a tracked file that still has a match for its rule. */
export function checkContentAllowlist(trackedFiles, allowedHits, allowlist = CONTENT_ALLOWLIST) {
  const tracked = new Set(trackedFiles.map(normalizeRepositoryPath));
  const violations = [];
  for (const entry of allowlist) {
    if (!tracked.has(entry.path)) {
      violations.push(violation(
        entry.path,
        "content-allowlist-stale",
        `CONTENT_ALLOWLIST exempts this file from [${entry.rule}] but it is not tracked; remove the entry`,
      ));
    } else if (!allowedHits.has(allowlistKey(entry.path, entry.rule))) {
      violations.push(violation(
        entry.path,
        "content-allowlist-stale",
        `CONTENT_ALLOWLIST exempts this file from [${entry.rule}] but nothing in it matches that rule any more; ` +
          "remove the entry",
      ));
    }
  }
  return violations;
}

export function classifyTrackedPath(repositoryPath) {
  const path = normalizeRepositoryPath(repositoryPath);
  const runStateViolation = classifyKnownRunState(path);
  if (runStateViolation) return runStateViolation;

  if (CURATED_JSONL_EVIDENCE.has(path)) return null;
  if (/^experiments\/[^/]+\/manifest\.json$/.test(path)) return null;
  if (isFixturePath(path)) return null;

  const segments = path.split("/");
  const basename = segments.at(-1) || "";
  if (
    hasPathSegment(path, PYTHON_GENERATED_DIRECTORIES) ||
    PYTHON_BYTECODE_PATTERN.test(basename) ||
    basename === "pyvenv.cfg" ||
    basename === ".coverage" ||
    basename.startsWith(".coverage.") ||
    /^(?:coverage\.(?:json|xml)|lcov\.info)$/i.test(basename)
  ) {
    return violation(path, "python-generated", "Python cache, bytecode, environment, or coverage output must not be tracked");
  }

  if (DATA_FILE_PATTERN.test(basename) || DATABASE_SIDECAR_PATTERN.test(basename)) {
    return violation(path, "generated-data", "database, checkpoint, or generated data files must not be tracked");
  }

  return null;
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function repositoryPathError(path, repositoryRoot) {
  if (path.length === 0) return "must not be empty";
  if (path.includes("\0")) return "contains a NUL byte";
  if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) return "must be repository-relative";

  const absolutePath = resolve(repositoryRoot, path);
  const relativePath = relative(repositoryRoot, absolutePath);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return "must stay within the repository";
  }
  if (!existsSync(absolutePath)) return "does not exist";
  return null;
}

export function validateExperimentManifest(manifest, { experimentId, repositoryRoot }) {
  const errors = [];
  if (!isRecord(manifest)) return ["manifest must be a JSON object"];

  if (manifest.schemaVersion !== 1) errors.push("schemaVersion must be exactly 1");
  if (manifest.id !== experimentId) errors.push(`id must be exactly ${JSON.stringify(experimentId)}`);
  if (typeof manifest.title !== "string" || manifest.title.trim() === "") {
    errors.push("title must be a nonempty string");
  }
  if (typeof manifest.summary !== "string" || manifest.summary.trim() === "") {
    errors.push("summary must be a nonempty string");
  }
  if (!EXPERIMENT_KINDS.has(manifest.kind)) {
    errors.push(`kind must be one of: ${[...EXPERIMENT_KINDS].join(", ")}`);
  }
  if (!EXPERIMENT_STATUSES.has(manifest.status)) {
    errors.push(`status must be one of: ${[...EXPERIMENT_STATUSES].join(", ")}`);
  }

  for (const field of ["owners", "entrypoints", "evidence"]) {
    if (!isStringArray(manifest[field])) errors.push(`${field} must be an array of strings`);
  }

  const expectedOutputRoot = `.omega/experiments/${experimentId}`;
  if (!isRecord(manifest.outputPolicy)) {
    errors.push("outputPolicy must be an object");
  } else {
    if (manifest.outputPolicy.tracked !== false) {
      errors.push("outputPolicy.tracked must be exactly false");
    }
    if (manifest.outputPolicy.root !== expectedOutputRoot) {
      errors.push(`outputPolicy.root must be exactly ${JSON.stringify(expectedOutputRoot)}`);
    }
  }

  for (const field of ["entrypoints", "evidence"]) {
    if (!isStringArray(manifest[field])) continue;
    for (const path of manifest[field]) {
      const pathError = repositoryPathError(path, repositoryRoot);
      if (pathError) errors.push(`${field} path ${JSON.stringify(path)} ${pathError}`);
    }
  }

  return errors;
}

function isRegularFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function validateExperimentDirectories(repositoryRoot, trackedFiles) {
  const tracked = new Set(trackedFiles);
  const experimentIds = new Set();
  for (const path of trackedFiles) {
    const match = /^experiments\/([^/]+)\//.exec(path);
    if (match) experimentIds.add(match[1]);
  }

  const errors = [];
  for (const experimentId of [...experimentIds].sort()) {
    const readmePath = `experiments/${experimentId}/README.md`;
    const manifestPath = `experiments/${experimentId}/manifest.json`;

    if (!tracked.has(readmePath)) {
      errors.push(`${readmePath}: required file is not tracked`);
    } else if (!isRegularFile(resolve(repositoryRoot, readmePath))) {
      errors.push(`${readmePath}: required tracked file does not exist`);
    }

    if (!tracked.has(manifestPath)) {
      errors.push(`${manifestPath}: required file is not tracked`);
      continue;
    }

    const absoluteManifestPath = resolve(repositoryRoot, manifestPath);
    if (!isRegularFile(absoluteManifestPath)) {
      errors.push(`${manifestPath}: required tracked file does not exist`);
      continue;
    }

    let manifest;
    try {
      manifest = JSON.parse(readFileSync(absoluteManifestPath, "utf8"));
    } catch (error) {
      errors.push(`${manifestPath}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }

    for (const error of validateExperimentManifest(manifest, { experimentId, repositoryRoot })) {
      errors.push(`${manifestPath}: ${error}`);
    }
  }

  return errors;
}

function decodeNullDelimitedPaths(stdout) {
  if (stdout.length === 0) return [];
  if (stdout.at(-1) !== 0) throw new Error("git ls-files -z returned unterminated output");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const paths = [];
  let start = 0;
  for (let index = 0; index < stdout.length; index += 1) {
    if (stdout[index] !== 0) continue;
    if (index === start) throw new Error("git ls-files -z returned an empty path");
    paths.push(decoder.decode(stdout.subarray(start, index)));
    start = index + 1;
  }
  return paths;
}

export function listTrackedFiles(repositoryRoot) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: repositoryRoot,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });

  if (result.error) {
    throw new Error(`git ls-files -z failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8").trim() : "";
    throw new Error(`git ls-files -z failed with status ${String(result.status)}${stderr ? `: ${stderr}` : ""}`);
  }
  if (!Buffer.isBuffer(result.stdout)) {
    throw new Error("git ls-files -z failed to return binary output");
  }

  try {
    return decodeNullDelimitedPaths(result.stdout);
  } catch (error) {
    throw new Error(`git ls-files -z produced invalid output: ${error instanceof Error ? error.message : String(error)}`);
  }
}


const COOKBOOK_SOURCE_PATTERN = /^examples\/cookbook\/.+\.(?:[cm]?[jt]s|[cm]?tsx)$/i;
const COOKBOOK_MARKDOWN_PATTERN = /^examples\/cookbook\/.*\.md$/i;
const COOKBOOK_JS_FENCE_LANGS = new Set(["", "js", "mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx"]);
const COOKBOOK_RELATIVE_PACKAGE_PATTERN = /(?:^|[\\/])packages(?:[\\/]|$)/;
const REGEX_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "await", "yield", "typeof", "delete", "void", "in", "of", "else", "do",
]);

/** Replace JS/TS line and block comments with spaces, preserving newlines and string contents. */
function maskJsComments(source) {
  const chars = [...source];
  const out = new Array(chars.length);
  let i = 0;
  let lastWord = "";
  let lastNonSpace = "";
  const templateBraceDepths = [];

  const updatePrevToken = (ch) => {
    if (/\s/.test(ch)) return;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord = /[A-Za-z0-9_$]/.test(lastNonSpace) ? `${lastWord}${ch}` : ch;
    } else {
      lastWord = "";
    }
    lastNonSpace = ch;
  };

  while (i < chars.length) {
    const ch = chars[i];
    const next = chars[i + 1];

    if (ch === "/" && next === "/") {
      while (i < chars.length && chars[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < chars.length && !(chars[i] === "*" && chars[i + 1] === "/")) {
        out[i] = chars[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < chars.length) {
        out[i] = " ";
        out[i + 1] = " ";
        i += 2;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out[i] = quote;
      i += 1;
      while (i < chars.length) {
        const c = chars[i];
        out[i] = c;
        i += 1;
        if (c === "\\" && i < chars.length) {
          out[i] = chars[i];
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      lastWord = "";
      lastNonSpace = quote;
      continue;
    }

    if (ch === "`" || (ch === "}" && templateBraceDepths.length > 0 && templateBraceDepths.at(-1) === 0)) {
      if (ch === "`") out[i] = "`";
      else {
        templateBraceDepths.pop();
        out[i] = "}";
      }
      i += 1;
      while (i < chars.length) {
        const c = chars[i];
        out[i] = c;
        i += 1;
        if (c === "\\" && i < chars.length) {
          out[i] = chars[i];
          i += 1;
        } else if (c === "$" && chars[i] === "{") {
          out[i] = "{";
          i += 1;
          templateBraceDepths.push(0);
          lastWord = "";
          lastNonSpace = "{";
          break;
        } else if (c === "`") {
          lastWord = "";
          lastNonSpace = "`";
          break;
        }
      }
      continue;
    }

    if (ch === "/" && (lastNonSpace === "" || "([{;,:=!&|?~+-*%^<>/".includes(lastNonSpace) || REGEX_PREV_KEYWORDS.has(lastWord))) {
      out[i] = "/";
      i += 1;
      let inClass = false;
      while (i < chars.length) {
        const c = chars[i];
        out[i] = c;
        i += 1;
        if (c === "\\" && i < chars.length) {
          out[i] = chars[i];
          i += 1;
        } else if (c === "[") {
          inClass = true;
        } else if (c === "]" && inClass) {
          inClass = false;
        } else if (c === "/" && !inClass) {
          break;
        } else if (c === "\n") {
          break;
        }
      }
      lastWord = "";
      lastNonSpace = "/";
      continue;
    }

    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
    } else if (ch === "}" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] -= 1;
    }

    out[i] = ch;
    updatePrevToken(ch);
    i += 1;
  }
  return out.join("");
}

/** Extract static import/export specifiers and dynamic import()/require() string specifiers from JS/TS source. */
export function extractCookbookModuleSpecifiers(source) {
  const masked = maskJsComments(String(source ?? ""));
  const found = [];
  const patterns = [
    /(?:^|[;\n}])\s*(?:import|export)\s+[^;]*?\bfrom\s*["']([^"'\r\n]+)["']/g,
    /(?:^|[;\n}])\s*import\s*["']([^"'\r\n]+)["']/g,
    /(?<![.$\w])(?:import|require)\s*\(\s*["']([^"'\r\n]+)["']\s*(?:,|\))/g,
  ];
  for (const regex of patterns) {
    regex.lastIndex = 0;
    for (let match = regex.exec(masked); match; match = regex.exec(masked)) {
      found.push({ specifier: match[1], offset: match.index + match[0].lastIndexOf(match[1]) });
    }
  }
  return found.sort((a, b) => a.offset - b.offset);
}

/**
 * Reject relative `packages/` module imports (e.g. `../../../packages/<pkg>/dist/...`) in cookbook files
 * and Markdown code blocks so readers can copy recipe imports using published `@future-agi/omega-*` packages.
 */
export function classifyCookbookImports(repositoryPath, content) {
  const path = normalizeRepositoryPath(repositoryPath);
  const text = String(content ?? "");
  const isSource = COOKBOOK_SOURCE_PATTERN.test(path);
  const isMarkdown = COOKBOOK_MARKDOWN_PATTERN.test(path);
  if (!isSource && !isMarkdown) return [];

  const lineAt = lineLocator(text);
  const violations = [];
  const seen = new Set();
  const checkCode = (code, baseOffset) => {
    for (const { specifier, offset } of extractCookbookModuleSpecifiers(code)) {
      if (!COOKBOOK_RELATIVE_PACKAGE_PATTERN.test(specifier)) continue;
      const line = lineAt(baseOffset + offset);
      if (seen.has(line)) continue;
      seen.add(line);
      violations.push(violation(
        `${path}:${line}`,
        "cookbook-relative-package-import",
        `cookbook code imports relative package path "${specifier}"; use the published @future-agi/omega-* package name instead`,
      ));
    }
  };

  if (isSource) {
    checkCode(text, 0);
    return violations;
  }

  const fencePattern = /```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  for (let match = fencePattern.exec(text); match; match = fencePattern.exec(text)) {
    const lang = match[1].toLowerCase();
    if (!COOKBOOK_JS_FENCE_LANGS.has(lang)) continue;
    const headerLength = match[0].indexOf("\n") + 1;
    checkCode(match[2], match.index + headerLength);
  }
  return violations;
}

export function checkRepositoryHygiene(repositoryRoot = process.cwd(), {
  publicProgramFiles = PUBLIC_PROGRAM_FILES,
  contentAllowlist = CONTENT_ALLOWLIST,
} = {}) {
  const trackedFiles = listTrackedFiles(repositoryRoot);
  const violations = trackedFiles.map(classifyTrackedPath).filter(Boolean);
  const treeViolations = [
    ...trackedFiles.map((path) => classifyPublicTreePath(path, { publicProgramFiles })).filter(Boolean),
    ...checkPublicProgramAllowlist(trackedFiles, publicProgramFiles),
  ];
  let sourceViolations = [];
  const contentViolations = [];
  const allowedHits = new Set();
  for (const path of trackedFiles) {
    const absolutePath = resolve(repositoryRoot, path);
    if (!isRegularFile(absolutePath)) continue;
    try {
      const text = readFileSync(absolutePath, "utf8");
      sourceViolations.push(...classifyMaintainedSourceContent(path, text));
      contentViolations.push(...classifyPublicContent(path, text, { allowlist: contentAllowlist, allowedHits }));
      contentViolations.push(...classifyCookbookImports(path, text));
      if (path === "README.md") {
        const fences = text.match(/```[a-zA-Z0-9_-]*\r?\n[\s\S]*?```/g) ?? [];
        for (const fence of fences) {
          if (/(?:from|require\(|import\()\s*["']@omega\//.test(fence)) {
            contentViolations.push(violation(
              path,
              "readme-published-scope",
              "README code block imports internal workspace scope @omega/* instead of published @future-agi/omega-*",
            ));
          }
        }
      }
    } catch (error) {
      if (MAINTAINED_SOURCE_PATTERN.test(path)) {
        sourceViolations.push(violation(
          path,
          "source-read-error",
          `maintained source could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
        ));
      }
    }
  }
  contentViolations.push(...checkContentAllowlist(trackedFiles, allowedHits, contentAllowlist));
  // The maintained-source rule and the content rule can name the same personal path on the same
  // line; report it once, under the content rule, which covers every file.
  const personalPathLines = new Set(contentViolations
    .filter((item) => item.category === "personal-path")
    .map((item) => item.path));
  sourceViolations = sourceViolations.filter((item) =>
    !(item.category === "personal-absolute-path" && personalPathLines.has(item.path)));
  const manifestErrors = validateExperimentDirectories(repositoryRoot, trackedFiles);
  const ignoreViolations = checkInternalIgnoreCoverage(repositoryRoot, { publicProgramFiles });
  // Asked of the RULES rather than of the index: whether the curated evidence could be re-added is
  // a question about `.gitignore`, and every tracked-path check above is structurally unable to see
  // it because a tracked path is exempt from the rules that would have caught it.
  const admissionViolations = checkCuratedEvidenceAdmission(repositoryRoot);
  return {
    ok:
      violations.length === 0 &&
      treeViolations.length === 0 &&
      sourceViolations.length === 0 &&
      contentViolations.length === 0 &&
      manifestErrors.length === 0 &&
      admissionViolations.length === 0 &&
      ignoreViolations.length === 0,
    trackedFiles,
    violations,
    treeViolations,
    sourceViolations,
    contentViolations,
    admissionViolations,
    ignoreViolations,
    manifestErrors,
  };
}

function runCli() {
  try {
    const result = checkRepositoryHygiene();
    if (result.ok) {
      console.log(`Repository hygiene check passed (${result.trackedFiles.length} tracked files).`);
      return;
    }

    console.error("Repository hygiene check failed:");
    for (const item of result.violations) {
      console.error(`- ${item.path}: ${item.reason} [${item.category}]`);
    }
    for (const item of result.treeViolations) {
      console.error(`- ${item.path}: ${item.reason} [${item.category}]`);
    }
    for (const item of result.sourceViolations) {
      console.error(`- ${item.path}: ${item.reason} [${item.category}]`);
    }
    for (const item of result.contentViolations) {
      console.error(`- ${item.path}: ${item.reason} [${item.category}]`);
    }
    for (const item of result.admissionViolations) {
      console.error(`- ${item.path}: ${item.reason} [${item.category}]`);
    }
    for (const item of result.ignoreViolations) {
      console.error(`- ${item.path}: ${item.reason} [${item.category}]`);
    }
    for (const error of result.manifestErrors) console.error(`- ${error}`);
    process.exitCode = 1;
  } catch (error) {
    console.error(`Repository hygiene check failed closed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();
