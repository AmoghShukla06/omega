/**
 * Workspace mutations for red→green evidence (red-green-evidence.ts) — one concern: did a tool
 * result change the workspace, which paths did it touch, and did it touch what the reproducer's
 * verdict rests on?
 *
 * A reproducer going red→green proves the fix only while the test itself is unchanged. Editing
 * `calc.test.js`, a snapshot, a fixture, the `test` script in package.json, pytest.ini, or the
 * `./test` script the failing command ran can turn the same command green without fixing anything —
 * and the red→green turn skips the completion gates and the fresh-context critic, leaving only one
 * skeptic pass with no repair round (this bench has seen test tampering). So such a touch WITHDRAWS
 * red→green for the rest of the turn — the cheap first net; the skeptic reviewing the workspace diff
 * (workspace-diff.ts) is the one that does not depend on reading command lines — as
 * does a snapshot update and a mutation whose paths the turn cannot name (a globbed or tree-wide
 * shell writer, a delegate, an MCP writer; red-green-shell-writes.ts). Strict on purpose: an added
 * assertion is harmless, but an added `process.exit(0)` or `jest.mock` is additive too, and a diff
 * cannot tell them apart. Best effort all the same: a writer this reading does not recognise is
 * caught only after a green (see {@link unrecognisedShellCommand}).
 */
import { OBSERVATIONAL_CACHE_WRITE_TOOLS } from "../interactive-verification.js";
import { isTestCommandPiece, RED_GREEN_TEST_TOOL, toolLeaf } from "./red-green-invocation.js";
import {
  commandText,
  INLINE_PROBE,
  isRecord,
  resolveWorkspacePath,
  shellCommandIsReadOnly,
  shellSkeleton,
  shellStartContext,
  SHELL_TOOL,
  splitEnvPrefix,
  splitShellPieces,
  unwrapSubshell,
  type RedGreenToolResult,
} from "./red-green-shell.js";
import {
  FORMATTER_WRITE,
  INLINE_CODE_WRITE,
  NESTED_SHELL,
  pathLikeTokens,
  shellCommandRewritesTests,
  shellWrites,
} from "./red-green-shell-writes.js";

const INLINE_CODE_SPAWN = /\b(?:system|popen|subprocess|spawn\w*|exec(?:Sync|File\w*|v\w*|l\w*)?|child_process|fork|eval|__import__|importlib)\b/u;

/** Edit tools the guard has always counted as the turn's workspace mutation. */
export const WORKSPACE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  "apply_patch",
  "delete_file",
  "edit_file",
  "file_delete",
  "file_write",
  "patch_file",
  "write_file",
]);
/** Further mutating tools that void a green run but never changed the guard's gate timing. */
const EXTRA_MUTATION_TOOLS: ReadonlySet<string> = new Set(["file_move", "move_file", "rename_file"]);
/** Declared `readOnly: false` for state that is not the workspace (the memory store). */
const NON_WORKSPACE_STATE_TOOLS: ReadonlySet<string> = new Set(["remember", "forget"]);
/** A tool with no known annotation whose name says it writes. */
const WRITER_NAME = /(?:^|[_:-])(?:write|edit|patch|delete|remove|move|rename|create|append|replace)(?:$|[_-])/u;

const SHELL_MUTATION_COMMAND = /(?:^|&&|\|\||[;|(]\s*|\bxargs\s+(?:-\S+\s+)*)\s*(?:sudo\s+)?(?:mv|cp|rm|rmdir|touch|mkdir|ln|truncate|install|tee|patch|dd|unzip|tar|rsync|wget)(?:\s|$)/u;
const SHELL_MUTATION_FLAG = /\b(?:sed|perl)\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*i|\bsed\s+--in-place|\bg?awk\s+(?:-\S+\s+)*-i\s*inplace\b|\bcurl\b[^|;&\n]*\s(?:-[a-zA-Z]*[oO]\b|--output\b|--remote-name)|\bfind\b[^|;&\n]*\s-(?:delete|fprint\w*|fls)\b|\bfind\b[^|;&\n]*\s-(?:exec|execdir|ok|okdir)\s+(?!(?:cat|grep|egrep|fgrep|rg|head|tail|wc|ls|stat|file|echo|printf|sha\d*sum|md5sum)\s)|\bgit\s+(?:apply|checkout|restore|reset|stash(?!\s+(?:list|show)\b)|revert|am|cherry-pick|merge|rebase|mv|rm|clean|switch|pull|commit)\b/u;
/**
 * Package managers change the environment the tests run in (and their manifests): the synthetic
 * manifest each one touches is a runner config below, so it withdraws red→green.
 */
const PACKAGE_MANAGER_WRITES: ReadonlyArray<{ readonly command: RegExp; readonly manifest: string }> = [
  { command: /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|ci|remove|rm|uninstall|update|up|upgrade|link)(?=\s|$)|\bnpm\s+pkg\s+(?:set|delete)\b/u, manifest: "package.json" },
  { command: /\b(?:pip\d*(?:\.\d+)?|python\d*(?:\.\d+)?\s+-m\s+pip)\s+install\b|\b(?:poetry|uv)\s+(?:add|remove|install|sync|lock|update|pip\s+install)\b/u, manifest: "pyproject.toml" },
  { command: /\bcargo\s+(?:add|remove|update)\b/u, manifest: "Cargo.toml" },
  { command: /\bgo\s+(?:get|mod\s+(?:tidy|edit|vendor))\b/u, manifest: "go.mod" },
];

/** A shell line that plainly writes workspace files. Best effort: it can miss an unusual writer. */
export function shellCommandMutates(command: string): boolean {
  if (INLINE_CODE_WRITE.test(command)) return true;
  if (splitShellPieces(unwrapSubshell(command)).some((piece) => NESTED_SHELL.test(splitEnvPrefix(piece.text).rest))) return true;
  const skeleton = shellSkeleton(command);
  if (SHELL_MUTATION_COMMAND.test(skeleton) || SHELL_MUTATION_FLAG.test(skeleton) || FORMATTER_WRITE.test(skeleton)) return true;
  if (PACKAGE_MANAGER_WRITES.some(({ command: writer }) => writer.test(skeleton)) || shellCommandRewritesTests(command)) return true;
  const withoutSafeRedirects = skeleton
    .replace(/\d*>&\d+|&>\s*\/dev\/null/gu, "")
    .replace(/\d*>>?\s*\/dev\/(?:null|stdout|stderr)\b/gu, "");
  return /(?<![<>=-])>{1,2}(?!=)/u.test(withoutSafeRedirects);
}

export interface WorkspaceMutation {
  /** Paths it touched as workspace keys (see resolveWorkspacePath), best effort. */
  readonly paths: readonly string[];
  /** The paths it touched are unknown to the turn (an unnamed or tree-wide writer, a delegate, an MCP writer). */
  readonly unwitnessed: boolean;
  /** It rewrote test expectations (a snapshot or golden-file update). */
  readonly rewritesTests?: boolean;
}

const PATCH_HEADER = /^(?:\*\*\* (?:Update|Add|Delete) File:\s*(.+?)|\*\*\* Move to:\s*(.+?)|(?:---|\+\+\+) (?:[ab]\/)?(\S+))\s*$/gmu;

function patchPaths(text: string): string[] {
  const paths: string[] = [];
  for (const match of text.matchAll(PATCH_HEADER)) {
    const named = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (named.length > 0 && named !== "/dev/null") paths.push(named);
  }
  return paths;
}

function editToolPaths(result: RedGreenToolResult): string[] {
  const content = isRecord(result.content) ? result.content : undefined;
  const evidence = isRecord(content?.evidence) ? content.evidence : undefined;
  const args = isRecord(result.arguments) ? result.arguments : undefined;
  const paths: string[] = [];
  for (const value of [
    content?.path, evidence?.path, content?.from, content?.to,
    args?.path, args?.file_path, args?.filePath, args?.from, args?.to, args?.source, args?.destination,
  ]) {
    if (typeof value === "string" && value.trim().length > 0) paths.push(value.trim());
  }
  for (const text of [args?.patch, args?.input, args?.diff, content?.diff, evidence?.diff]) {
    if (typeof text === "string") paths.push(...patchPaths(text));
  }
  const detail = result.detail?.trim() ?? "";
  if (paths.length === 0 && detail.length > 0 && !/\s/u.test(detail)) paths.push(detail);
  return paths;
}

export function workspaceMutation(result: RedGreenToolResult, workspaceRoot?: string): WorkspaceMutation | undefined {
  if (!result.ok) return undefined;
  const tool = result.name.toLowerCase();
  const leaf = toolLeaf(tool);
  if (SHELL_TOOL.test(tool)) {
    const command = commandText(result);
    if (!shellCommandMutates(command)) return undefined;
    const writes = shellWrites(command, shellStartContext(result.arguments, workspaceRoot), workspaceRoot);
    const skeleton = shellSkeleton(command);
    return {
      paths: [
        ...writes.paths,
        ...PACKAGE_MANAGER_WRITES.filter(({ command: writer }) => writer.test(skeleton)).map(({ manifest }) => manifest),
      ],
      unwitnessed: writes.unwitnessed,
      ...(writes.rewritesTests ? { rewritesTests: true } : {}),
    };
  }
  if (WORKSPACE_MUTATION_TOOLS.has(leaf) || EXTRA_MUTATION_TOOLS.has(leaf)) {
    const paths = editToolPaths(result).map((named) => resolveWorkspacePath("", named, workspaceRoot));
    return { paths, unwitnessed: paths.length === 0 };
  }
  if (result.readOnly === true || OBSERVATIONAL_CACHE_WRITE_TOOLS.has(leaf) || NON_WORKSPACE_STATE_TOOLS.has(leaf)) {
    return undefined;
  }
  if (WRITER_NAME.test(leaf)) return { paths: [], unwitnessed: true };
  if (RED_GREEN_TEST_TOOL.test(leaf)) return undefined;
  // The same fact the chat skeptic's eligibility reads (`chatRunClaimsEffects`): a tool not declared
  // read-only may have changed the workspace in ways this turn never saw.
  return result.readOnly === false ? { paths: [], unwitnessed: true } : undefined;
}

/**
 * A shell command that is neither a recognised writer (see {@link workspaceMutation}) nor recognised
 * as read-only — `node scripts/codemod.js`, `npm run build`, a probe that opens files. It may have
 * written anything, so after a green it voids that green until a covering rerun; its path-like
 * tokens are what it is known to have touched.
 */
export function unrecognisedShellCommand(result: RedGreenToolResult, workspaceRoot?: string): WorkspaceMutation | undefined {
  if (!result.ok || !SHELL_TOOL.test(result.name.toLowerCase())) return undefined;
  const command = commandText(result);
  if (command.length === 0 || shellCommandIsReadOnly(command, isTestCommandPiece)) return undefined;
  const context = shellStartContext(result.arguments, workspaceRoot);
  const pieces = splitShellPieces(unwrapSubshell(command)).map((piece) => splitEnvPrefix(piece.text).rest);
  const paths = pieces
    .filter((piece) => !isTestCommandPiece(piece))
    // The script an interpreter RUNS (`python3 repro.py`, `./scripts/x.sh`) is read, not written.
    .map((piece) => piece.replace(/^(?:(?:python\d*(?:\.\d+)?|node|bash|sh|zsh|ruby|perl|tsx|ts-node|bun|deno\s+run)(?:\s+-{1,2}[\w-]+)*\s+)?\.{0,2}\/?[\w./-]+/u, (script) => (/[/.]/u.test(script) ? "" : script)))
    .flatMap(pathLikeTokens)
    .map((token) => resolveWorkspacePath(context, token, workspaceRoot));
  // Inline code that spawns processes runs commands this reading never sees.
  const spawns = pieces.some((piece) => INLINE_PROBE.test(piece) && INLINE_CODE_SPAWN.test(piece));
  return { paths, unwitnessed: spawns };
}

const TEST_FILE_BASENAME = /^(?:test_.*|.*_test\.[^.]+|.*\.(?:test|spec)\.[^.]+|tests?(?:\.[^.]+)?|run[_-]tests?(?:\.[^.]+)?|conftest\.py|setup[-_]?tests?\.\w+|.*\.setup\.\w+|test[-_]?(?:utils?|helpers?|support|setup)\.\w+|.*\.(?:snap|golden|ambr)|.*\.(?:approved|received)\.\w+)$/iu;
/** `CalcTests.cs`, `CalcTest.java`, `TestCalc.java` (case-sensitive, so `latest.js` is not a test). */
const PASCAL_TEST_FILE = /^(?:\w*[a-z0-9]Tests?|Tests?[A-Z0-9]\w*|Tests?)\.\w+$/u;
const TEST_DIRECTORY = /^(?:tests?|__tests__|__mocks__|__snapshots__|__image_snapshots__|__fixtures__|specs?|fixtures?|snapshots?|testdata|test[-_]?data|golden(?:s|files)?|e2e|testing|test[-_]?(?:utils?|helpers?|support))$/iu;
/** `Calc.Tests/`, `UnitTests/` (case-sensitive). */
const PASCAL_TEST_DIRECTORY = /^(?:.+\.Tests?|\w*[a-z0-9]Tests?)$/u;
const RUNNER_CONFIG_BASENAME = /^(?:package\.json|pyproject\.toml|setup\.(?:cfg|py)|pytest\.ini|\.pytest\.ini|pytest\.toml|tox\.ini|noxfile\.py|(?:gnu)?makefile|cargo\.toml|go\.mod|deno\.jsonc?|bunfig\.toml|\.mocharc(?:\.[\w]+)?|\.babelrc(?:\.[\w]+)?|tsconfig(?:\.[\w-]+)?\.json|requirements(?:[-.][\w.-]+)?\.txt|(?:jest|vitest|vite|karma|mocha|playwright|cypress|ava|babel)\.config\.[\w.]+|vitest\.workspace\.\w+|karma\.conf\.\w+|sitecustomize\.py|usercustomize\.py|.*\.pth|\.env(?:\.[\w.-]+)?|\.nycrc(?:\.\w+)?|\.c8rc(?:\.\w+)?|\.coveragerc|phpunit\.xml(?:\.dist)?|.*\.(?:csproj|fsproj|vbproj)|directory\.build\.(?:props|targets)|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|pom\.xml|package\.swift|mix\.exs|\.rspec|rakefile|gemfile|\.npmrc|\.yarnrc(?:\.yml)?|\.nvmrc|\.python-version|\.tool-versions)$/iu;

/** Installed packages and interpreters: patching one changes what every test run executes. */
const ENVIRONMENT_DIRECTORY = /^(?:node_modules|site-packages|dist-packages|__pypackages__|\.venv|venv|\.tox|\.nox|vendor|\.yarn|\.pnpm-store)$/u;
const SCRATCH_ABSOLUTE = /^\/(?:tmp|private\/tmp|var\/folders)\//u;

export type RedGreenVoidReason = "test-file" | "runner-config" | "reproducer-file" | "snapshot-update" | "environment" | "unwitnessed-mutation";

export interface RedGreenVoid {
  readonly reason: RedGreenVoidReason;
  readonly path?: string;
}

function basename(key: string): string {
  return key.split("/").at(-1) ?? key;
}

/** A test, snapshot, golden or fixture file by its path: its name, or a test directory above it. Not a runner config. */
export function isTestFilePath(key: string): boolean {
  const name = basename(key);
  return TEST_FILE_BASENAME.test(name) || PASCAL_TEST_FILE.test(name)
    || key.split("/").slice(0, -1).some((part) => TEST_DIRECTORY.test(part) || PASCAL_TEST_DIRECTORY.test(part));
}

/**
 * A path a test verdict rests on by its shape alone: a test, snapshot, golden or fixture file or
 * directory, a test helper, or a runner manifest/config. The workspace diff shows these first to the
 * skeptic (workspace-diff.ts), so a long source diff never pushes a test hunk out of its budget.
 */
export function isTestVerdictPath(key: string): boolean {
  const name = basename(key);
  return isTestFilePath(key) || RUNNER_CONFIG_BASENAME.test(name) || TEST_DIRECTORY.test(name);
}

/**
 * Why this mutation withdraws a reproducer's red→green for the rest of the turn, if it does:
 * it rewrote test expectations, touched paths the turn cannot name, a test file or directory, a
 * runner manifest/config, a file the failing command (or its `test` script) names, or the installed
 * environment (node_modules, site-packages, a venv, anything outside the workspace).
 */
export function redGreenVoidFor(mutation: WorkspaceMutation, reproducerPaths: readonly string[]): RedGreenVoid | undefined {
  if (mutation.rewritesTests === true) return { reason: "snapshot-update" };
  if (mutation.unwitnessed) return { reason: "unwitnessed-mutation" };
  const reproducerNames = new Set(reproducerPaths.map(basename));
  for (const key of mutation.paths) {
    const name = basename(key);
    if (reproducerPaths.includes(key) || reproducerNames.has(name)) return { reason: "reproducer-file", path: key };
    const directories = key.split("/").slice(0, -1);
    if (isTestFilePath(key)) return { reason: "test-file", path: key };
    if (RUNNER_CONFIG_BASENAME.test(name)) return { reason: "runner-config", path: key };
    if (directories.some((part) => ENVIRONMENT_DIRECTORY.test(part)) || (key.startsWith("/") && !SCRATCH_ABSOLUTE.test(key))) {
      return { reason: "environment", path: key };
    }
  }
  return undefined;
}
