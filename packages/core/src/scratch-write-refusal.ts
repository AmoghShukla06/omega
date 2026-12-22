/**
 * scratch-write-refusal — a notice on a shell result when a step could not write to a shared temp directory.
 *
 * Why: under shell confinement a command may write only the workspace and the sandbox's own temp directory
 * (`$TMPDIR`). The habits agents bring (`cmd > /tmp/build.log; tail /tmp/build.log`, `mkdir /tmp/wip`, `mktemp`)
 * fail with "Permission denied". In a `;` chain the exit code is the last command's, so the line reports 0 and
 * the agent misses that its build never ran. Agents then retried blindly or made scratch folders inside the repo.
 *
 * The notice is behavioral: it appears only when the command's own stderr shows a write to `/tmp`, `/var/tmp` or
 * the macOS per-user temp tree being refused, whatever the exit code. Nothing is blocked or rewritten.
 */
import { regExpTest, splitLiteral } from "./own-fields.js";
import type { JsonObject } from "./types.js";

export interface ScratchWriteRefusalNotice extends JsonObject {
  readonly status: "scratch-write-refused";
  /** The stderr line that showed the refusal (at most 300 characters). */
  readonly line: string;
  readonly message: string;
}

const REFUSED = /permission denied|operation not permitted|read-only file system/iu;
/** An absolute path in `/tmp`, `/var/tmp` or `/var/folders` (macOS per-user temp), with or without `/private`. */
const SHARED_TEMP_PATH =
  /(?:^|[\s'"`‘“(:=])(?:\/private)?\/(?:tmp|var\/tmp|var\/folders)(?=[/\s'"`’”):]|$)/u;

/** A refused read, not a write: a program that only reads, `cd`, or an error that says what it could not read. */
const REFUSED_READ =
  /^\s*(?:\S*\/)?(?:find|[ef]?grep|rg|cat|head|tail|less|wc|stat|file|diff|ls|du|tree):|: cd: |for reading|cannot (?:access|stat|read)/u;

/** The notice for one finished command, when its stderr shows a refused write to a shared temp directory. */
export function detectScratchWriteRefusal(result: {
  readonly exitCode: number;
  readonly stderr?: string;
}): ScratchWriteRefusalNotice | undefined {
  const line = splitLiteral(result.stderr ?? "", "\n").find(
    (text) =>
      regExpTest(REFUSED, text) &&
      regExpTest(SHARED_TEMP_PATH, text) &&
      !regExpTest(REFUSED_READ, text),
  );
  if (line === undefined) return undefined;
  const exited =
    result.exitCode === 0
      ? "The command line exited 0 only because its last step succeeded: an earlier step failed, so its output was not saved and anything after it that read that file read nothing."
      : "A step of this command failed because it could not write there.";
  return {
    status: "scratch-write-refused",
    line: line.trim().slice(0, 300),
    message:
      `${exited} This shell cannot write /tmp, /var/tmp or the shared temp directory. Put scratch files and logs ` +
      'under "$TMPDIR", this shell\'s own temp directory (for example `cmd > "$TMPDIR/build.log" 2>&1` or ' +
      '`mktemp -d -p "$TMPDIR"`), then re-run the failed step. Do not make scratch folders inside the repository.',
  };
}
