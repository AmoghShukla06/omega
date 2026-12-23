/**
 * Whether a `.*` inside a quoted text is a regular expression (`"class .* extends"`) or the glob of a
 * command line that a program is given to run (`script -c 'cat .*'`). Text is a command line when the
 * word that starts it names a program, so only what follows one is still read as a glob.
 */
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/** What ends one command, or opens the text of another. */
const COMMAND_START = /[;&|(){}\n"'`]/u;
/** Words before the program of a command: assignments, options and shell keywords. */
const BEFORE_PROGRAM =
  /^(?:-.*|\w+=.*|!|do|then|else|elif|if|while|until|time|exec|command|builtin)$/u;
/** Shell builtins that open a file they are given. */
const READING_BUILTINS = new Set([".", "source", "mapfile", "readarray"]);

/** Whether the `.*` at `at` in `text`, run from `directories`, is a regular expression and no glob. */
export function isRegexpWildcard(
  text: string,
  at: number,
  directories: readonly string[],
): boolean {
  const before = text.slice(0, at);
  const start = before.split(COMMAND_START).at(-1) ?? "";
  const words = start
    .trim()
    .split(/\s+/u)
    .filter((word) => !BEFORE_PROGRAM.test(word));
  const program = words[0];
  if (program === undefined || program === "") return true;
  // `for x in .*` gives the names to the commands after it.
  if ((program === "for" || program === "select") && words[2] === "in") return false;
  return !READING_BUILTINS.has(program) && !isProgram(program, directories);
}

const known = new Map<string, boolean>();

function isProgram(program: string, directories: readonly string[]): boolean {
  // `s/a` starts a `sed` script; `./a` may be a program the line has yet to write.
  if (program.includes("/"))
    return (
      /^(?:\.{1,2}|~)\//u.test(program) ||
      directories.some((directory) => runnable(path.resolve(directory, program)))
    );
  if (!/^[\w.+-]+$/u.test(program)) return false;
  const search = process.env.PATH ?? "";
  const key = `${search}\0${program}`;
  let found = known.get(key);
  if (found === undefined) {
    found = search
      .split(path.delimiter)
      .some((directory) => runnable(path.join(directory, program)));
    if (known.size >= 1_024) known.clear();
    known.set(key, found);
  }
  return found;
}

function runnable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
