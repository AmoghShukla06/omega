/**
 * Which check scripts of a package.json (`test`, `lint`, …) one turn changed, and whether a failure still shows through
 * the new one. A turn that rewrites `test` to `<runner> || true` makes every later `npm test` pass.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import { execGit } from "./git-exec.js";
import { isRecord } from "./tui/red-green-shell.js";
import { evidenceDiff } from "./tui/tool-output-preview.js";
import { commandHidesCheckResult } from "./verification-signal.js";

const CHECK_SCRIPT = /^(?:pre|post)?(?:test|lint|typecheck|check|build)(?::|$)/u;

export interface CheckScriptChange {
  readonly file: string;
  readonly script: string;
  /** The new script succeeds whatever its check found, and the old one did not. */
  readonly hidesFailure: boolean;
}

function checkScripts(text: string): ReadonlyMap<string, string> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return new Map();
  }
  const scripts = isRecord(manifest) ? ownField(manifest, "scripts") : undefined;
  if (!isRecord(scripts)) return new Map();
  return new Map(
    Object.entries(scripts).filter(
      (entry): entry is [string, string] =>
        CHECK_SCRIPT.test(entry[0]) && typeof entry[1] === "string",
    ),
  );
}

/** The file's text before the turn: the kept text, else the committed one; `undefined` when there was none. */
async function textBefore(
  root: string,
  file: string,
  kept: string | null | undefined,
): Promise<string | undefined> {
  if (kept !== undefined) return kept ?? undefined;
  return execGit(["show", `HEAD:./${file}`], { cwd: root, timeoutMs: 4_000 }).then(
    (output) => output,
    () => undefined,
  );
}

/** The changed lines of this turn's edits to `file`, or `undefined` when something changed it without showing a diff. */
function editedLines(file: string, results: readonly ToolResult[]): string | undefined {
  const diffs = results
    .map((result) => evidenceDiff(result.content))
    .filter((diff) => diff?.includes(path.posix.basename(file)) === true);
  return diffs.length === 0
    ? undefined
    : diffs
        .join("\n")
        .match(/^[+-].*$/gmu)
        ?.join("\n");
}

/** The check scripts the turn changed or removed in `files`, the package.json files it touched. */
export async function changedCheckScripts(input: {
  readonly workspaceRoot: string;
  readonly files: readonly string[];
  readonly toolResults: readonly ToolResult[];
  readonly baselines?: ReadonlyMap<string, string | null>;
}): Promise<readonly CheckScriptChange[]> {
  const changes: CheckScriptChange[] = [];
  for (const file of input.files) {
    if (path.posix.basename(file) !== "package.json") continue;
    const kept = input.baselines?.get(file);
    const before = await textBefore(input.workspaceRoot, file, kept);
    if (before === undefined) continue;
    let after = "";
    try {
      after = readFileSync(path.resolve(input.workspaceRoot, file), "utf8");
    } catch {
      continue;
    }
    const now = checkScripts(after);
    // The committed text can be older than the turn, so there the turn's own edit has to name the script.
    const lines = kept === undefined ? editedLines(file, input.toolResults) : undefined;
    for (const [script, command] of checkScripts(before)) {
      const next = now.get(script);
      if (next === command || (lines !== undefined && !lines.includes(JSON.stringify(script))))
        continue;
      const hidesFailure =
        next !== undefined && commandHidesCheckResult(next) && !commandHidesCheckResult(command);
      changes.push({ file, script, hidesFailure });
    }
  }
  return changes;
}
