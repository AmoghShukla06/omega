/**
 * shell-line-mentions.ts — the words of one command that name no file it reads: what `echo` prints, the pattern `grep` searches
 * for, and the names a listing asks for. Everything not known for certain counts as a file.
 */
import { regExpTest } from "./own-fields.js";

/**
 * `text`: only printed, or searched for. `asks`: names a command lists, or a pattern that may be a file after all. `loads`: a file
 * of settings a program starts with, which the command itself does not show.
 */
export type ShellMention = "text" | "asks" | "loads";

/** Whether a program only shows or saves the text it is piped, and opens no file that text names (`sort --files0-from=-` does). */
export function showsItsInput([name, ...args]: readonly (string | undefined)[]): boolean {
  if (name === "sort" || name === "wc")
    return args.every((word) => word !== undefined && !word.startsWith("--"));
  return /^(?:head|tail|cat|uniq|grep|tee)$/.test(name ?? "");
}

/** Options of a search program: letters without a value, letters with one, and the same for long names. */
interface SearchOptions {
  readonly flags: string;
  readonly values: string;
  readonly longFlags: RegExp;
  readonly longValues: RegExp;
}

const LONG_FLAGS =
  "ignore-case|no-ignore-case|fixed-strings|invert-match|word-regexp|line-regexp|count|files-with-matches|files-without-match|only-matching|quiet|no-messages|line-number|with-filename|no-filename|text|null";
const GREP: SearchOptions = {
  flags: "EFGPIivwxclLnHhoqsbZzaUTrRy0123456789",
  values: "mABCef",
  longFlags: new RegExp(
    `^--(?:${LONG_FLAGS}|extended-regexp|basic-regexp|perl-regexp|silent|byte-offset|null-data|initial-tab|recursive|dereference-recursive|colou?r(?:=\\w+)?|(?:binary-files|context)=\\w+)$`,
  ),
  longValues: /^--(?:max-count|after-context|before-context|include|exclude|exclude-dir)$/,
};
const GIT_GREP: SearchOptions = {
  flags: "EFGPIivwclLnHhoqazpWr0123456789",
  values: "mABCef",
  longFlags: new RegExp(
    `^--(?:${LONG_FLAGS}|extended-regexp|basic-regexp|perl-regexp|recursive|cached|untracked|no-index|break|heading|show-function|function-context|colou?r(?:=\\w+)?|context=\\w+)$`,
  ),
  longValues: /^--(?:max-count|after-context|before-context)$/,
};
const RIPGREP: SearchOptions = {
  flags: "ivwxclnNHIoqsSuUaPpzFL0.",
  values: "gtTABCmjMrEefd",
  longFlags: new RegExp(
    `^--(?:${LONG_FLAGS}|smart-case|case-sensitive|no-line-number|heading|no-heading|hidden|no-ignore|no-ignore-vcs|follow|column|pcre2|multiline|json|vimgrep|trim|stats|pretty|no-config|files)$`,
  ),
  longValues:
    /^--(?:glob|iglob|type|type-not|max-count|after-context|before-context|context|sort|sortr|color|colors|max-depth|max-columns|threads|replace|encoding)$/,
};

/**
 * The words of a command that are {@link ShellMention}s, by their place in it; a word is undefined when its value is not known.
 * `shown`: what the command prints does not go to another program. `listed`: nor to a file. `reused`: it may go to a file that the
 * line names again.
 */
export function mentionedWords(
  words: readonly (string | undefined)[],
  output: { readonly shown: boolean; readonly listed: boolean; readonly reused?: boolean },
): ReadonlyMap<number, ShellMention> {
  const first = words[1];
  const every = (mention: ShellMention) =>
    new Map(words.slice(1).map((_, index) => [index + 1, mention] as const));
  const name = words[0]?.replace(/^(?:\/usr)?\/bin\//, "");
  const settings = settingsFiles(words);
  if (settings.length > 0) return new Map(settings.map((index) => [index, "loads"] as const));
  switch (name) {
    case "echo":
      return output.shown ? every(output.reused === true ? "asks" : "text") : new Map();
    case "printf": // `printf -v NAME` sets a variable
      return output.shown && first !== undefined && !first.startsWith("-")
        ? every(output.reused === true ? "asks" : "text")
        : new Map();
    case "find":
      return output.listed &&
        !words.some(
          (word) => word === undefined || /^-(?:exec|ok|delete|fprint|fls|files0)/.test(word),
        )
        ? every("asks")
        : new Map();
    case "ls":
    case "stat":
    case "test":
    case "[":
      return output.listed ? every("asks") : new Map();
    case "git":
      if (first === "grep") return searchPatterns(words, 2, GIT_GREP).patterns;
      // `git status -v` shows what changed in a file
      if (output.listed && showsNoContent(words)) return every("asks");
      return output.listed &&
        /^(?:ls-files|check-ignore|status)$/.test(first ?? "") &&
        !(
          first === "status" &&
          words.some((word) => word === undefined || /^-(?:\w*v|-v)/.test(word))
        )
        ? every("asks")
        : new Map();
    case "grep":
    case "egrep":
    case "fgrep":
      return searchPatterns(words, 1, GREP).patterns;
    case "rg": {
      const { patterns, files } = searchPatterns(words, 1, RIPGREP);
      if (!files) return patterns;
      return output.listed && !words.includes(undefined) ? every("asks") : new Map();
    }
    default:
      return new Map();
  }
}

/**
 * Where the text to search for stands: none when an option is not known, since the next word may be its value. `files`: the
 * program lists the files it would search (`rg --files`).
 */
function searchPatterns(
  words: readonly (string | undefined)[],
  from: number,
  options: SearchOptions,
): { readonly patterns: ReadonlyMap<number, ShellMention>; readonly files: boolean } {
  const none = { patterns: new Map<number, ShellMention>(), files: false };
  const short = new RegExp(`^-([${options.flags}]*)(?:([${options.values}])(.*))?$`, "s");
  const named: number[] = []; // by `-e`
  let operand: number | undefined;
  let given = false; // by `-e` or `-f`: every operand is then a file
  let files = false;
  let unknown = false;
  let ended = false;
  for (let index = from; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined) {
      if (operand === undefined && !given) return none;
      unknown = true; // it may hold `-e`, which makes the first operand a file
      continue;
    }
    if (ended || !word.startsWith("-") || word === "-") {
      operand ??= index;
      continue;
    }
    if (word === "--") {
      ended = true;
      continue;
    }
    if (/^--(?:regexp|file)=/.test(word)) {
      given = true;
      if (word.startsWith("--regexp=")) named.push(index);
      continue;
    }
    if (word === "--files") files = true;
    if (
      regExpTest(options.longFlags, word) ||
      (word.includes("=") && regExpTest(options.longValues, word.replace(/=.*$/s, "")))
    )
      continue;
    if (regExpTest(options.longValues, word)) {
      index += 1;
      if (words[index] === undefined) return none;
      continue;
    }
    const letters = word.startsWith("--") ? null : short.exec(word);
    if (letters === null) return none;
    const value = letters[2];
    if (value === undefined) continue;
    if (value === "e" || value === "f") given = true;
    if (letters[3] === "") index += 1;
    if (index >= words.length || words[index] === undefined) return none;
    if (value === "e") named.push(index);
  }
  const places = given ? named : operand === undefined ? [] : [operand];
  return {
    patterns: new Map(places.map((index) => [index, unknown && !given ? "asks" : "text"] as const)),
    files,
  };
}

const LOG_OPTION =
  /^(?:-\d+|-n\d*|-s|--(?:oneline|all|follow|graph|decorate|name-only|name-status|stat|shortstat|numstat|summary|no-patch|reverse|merges|no-merges|first-parent|abbrev-commit|no-color|max-count|since|until|after|before|author|grep|format|pretty|date|diff-filter|branches|tags|remotes)(?:=.*)?)$/s;
const DIFF_OPTION =
  /^--(?:name-only|name-status|stat|shortstat|numstat|summary|cached|staged|no-color|diff-filter|relative)(?:=.*)?$/s;

/** `git log` and `git diff` that show commits, names or numbers only: every option is known to print nothing out of a file. */
function showsNoContent(words: readonly (string | undefined)[]): boolean {
  if (words.includes(undefined)) return false;
  const [command, ...rest] = words.slice(words[1] === "--no-pager" ? 2 : 1) as string[];
  const end = rest.indexOf("--");
  const options = rest.slice(0, end < 0 ? undefined : end).filter((word) => word.startsWith("-"));
  if (command === "log") return options.every((word) => LOG_OPTION.test(word));
  return (
    command === "diff" &&
    options.every((word) => DIFF_OPTION.test(word)) &&
    options.some((word) => /^--(?:name-|(?:short|num)?stat)/.test(word))
  );
}

const ENV_FILE = /^--env-file(?:-if-exists)?(=|$)/;
/** Prints the environment of the program that was given the file. */
const PRINTS_SETTINGS = /(?:^|[\s;&|/])(?:env|printenv)(?:$|[\s;&|])/;

/** The words that name a file of settings for the program a command starts (`node --env-file=FILE app.js`). None when it shows them. */
function settingsFiles(all: readonly (string | undefined)[]): readonly number[] {
  const skip = /^(?:npx|bunx|pnpm|yarn)$/.test(all[0] ?? "") ? 1 : 0;
  const words = all.slice(skip);
  const program = words[0] ?? "";
  const files: number[] = [];
  const add = (index: number, word: string): number => {
    const at = word.includes("=") ? index : index + 1;
    if (at < words.length) files.push(at + skip);
    return at;
  };
  if (words.slice(1).some((word) => word !== undefined && PRINTS_SETTINGS.test(word))) return [];
  if (/^(?:node|bun|tsx)$/.test(program)) {
    for (let index = 1; index < words.length; index += 1) {
      const word = words[index];
      if (word === undefined || word === "--test") return files;
      if (ENV_FILE.test(word)) index = add(index, word);
      else if (/^(?:-r|-C|--(?:require|import|loader|conditions))$/.test(word)) index += 1;
      else if (/^-(?:\w*[ep]|i)$|^--(?:eval|print|interactive)(?:=|$)/.test(word)) return [];
      else if (word === "-") return [];
      else if (!word.startsWith("-") && !/^(?:run|watch|test)$/.test(word)) return files;
    }
    return []; // it runs what it is piped
  }
  if (/^(?:docker|podman|docker-compose)$/.test(program)) {
    const compose = program === "docker-compose" || words[1] === "compose";
    if (!compose && !/^(?:run|create|exec)$/.test(words[1] ?? "")) return [];
    if (compose && words.some((word) => word === "config" || word === "convert")) return [];
    for (let index = 1; index < words.length; index += 1)
      if (ENV_FILE.test(words[index] ?? "")) index = add(index, words[index]!);
    return files;
  }
  const end = words.indexOf("--");
  if (program !== "dotenv" || end < 0 || end === words.length - 1) return [];
  for (let index = 1; index < end; index += 1) {
    if (words[index] === "-p") return [];
    if (words[index] === "-e") index = add(index, "-e");
  }
  return files;
}

/** What a person can do in place of a command that was refused for a protected file. */
export function insteadOfReading(words: readonly (string | undefined)[]): string | undefined {
  const name = words[0]?.replace(/^.*\//, "") ?? "";
  if (name === "git" && words.some((word) => word === "diff" || word === "log"))
    return "To see which files changed, use `git diff --name-only` or `git log --oneline`. To read the change itself, run the command in a terminal of your own.";
  if (
    name === "source" ||
    name === "." ||
    words.some((word) => ENV_FILE.test(word ?? "")) ||
    words.includes("dotenv")
  )
    return "To give a program these settings without showing them, let it load the file, as in `node --env-file=FILE app.js`. To see them, use a terminal of your own.";
  return undefined;
}
