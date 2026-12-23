/**
 * shell-line-mentions.ts — the words of one command that name no file it reads: what `echo` prints, the pattern `grep` searches
 * for, and the names a listing asks for. Everything not known for certain counts as a file.
 */
import { regExpTest } from "./own-fields.js";

/**
 * `text`: only printed, stored or searched for. `asks`: names a command lists, or text that may be a file after all. `loads`: a file
 * of settings a program is given, which the command itself does not show. `writes`: a file the command creates or changes.
 */
export type ShellMention = "text" | "asks" | "loads" | "writes";

/** What a program does with its words, where that is known. */
interface ProgramWords {
  /** The program and its subcommand. */
  readonly program: RegExp;
  /** Options whose value is only text to it: a message, a title, the name of a test. */
  readonly text?: RegExp;
  /** The same for a script, which may do anything with the value. */
  readonly passesOn?: RegExp;
  /** The files it creates or changes and does not show. */
  readonly writes?: "all" | "last";
  /** The file of settings it loads: its first operand, or the value of these options. */
  readonly loads?: "first" | RegExp;
  /** The words it never expands as a pattern of file names: all, or the value of these options. */
  readonly noPattern?: "all" | RegExp;
  /** It expands patterns of file names itself. A program without this or `noPattern` may do so. */
  readonly expands?: true;
}
/** One row for each thing known. A program that is not here is asked about. */
const PROGRAMS: readonly ProgramWords[] = [
  { program: /^(?:egrep|fd|fgrep|find|git|grep|rg|rsync|tar|unzip|zip) /, expands: true },
  { program: /^git (?:commit|merge|notes|stash|tag) /, text: /^(?:-[aeinopqsvz]*m|--message)$/ },
  { program: /^gh (?:issue|pr|release) /, text: /^(?:-[bnt]|--(?:body|notes|subject|title))$/ },
  { program: /^(?:jest|vitest) /, text: /^(?:-t|--testNamePattern)$/, noPattern: "all" },
  { program: /^pytest /, text: /^-[km]$/, noPattern: "all" },
  { program: /^go test /, text: /^--?(?:bench|run|skip)$/, noPattern: "all" },
  { program: /^(?:mocha|playwright test) /, text: /^(?:-g|--grep)$/ },
  {
    program: /^(?:bun|npm|pnpm|yarn) (?:run|t|test) /,
    passesOn: /^(?:-[gkt]|--(?:grep|testNamePattern))$/,
  },
  { program: /^(?:awk|gawk|jq|mawk|redis-cli|sed|yq) /, noPattern: "all" },
  { program: /^perl /, noPattern: /^-\w*[np]\w*e$/ },
  { program: /^npm /, noPattern: /^(?:-w|--workspace)$/ },
  { program: /^pnpm /, noPattern: /^(?:-F|--filter|--filter-prod)$/ },
  { program: /^yarn workspaces /, noPattern: /^--(?:exclude|from|include)$/ },
  {
    program: /^docker (?:events|images|ps|(?:container|image|network|volume) (?:ls|prune)) /,
    noPattern: /^(?:-f|--filter)$/,
  },
  { program: /^(?:chmod|tee|touch|vercel env pull) /, writes: "all" },
  { program: /^(?:cp|ln|mv) /, writes: "last" },
  { program: /^(?:\.|source) /, loads: "first" },
  { program: /^docker (?:buildx )?build /, loads: /^--secret$/ },
];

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
  const known = knownWords(words, output);
  if (known.size > 0) return known;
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

const PACKAGE_RUNNER_OPTION = /^(?:-[Fw]|-C|--(?:dir|filter|filter-prod|workspace))$/;

/**
 * Where the program stands that a command starts, after what only starts another: `npx vitest`, `pnpm exec`, `env A=1`,
 * `timeout 60`, `python3 -m pytest`.
 */
function startedProgram(words: readonly (string | undefined)[]): number {
  let at = 0;
  const skip = (pattern: RegExp): void => {
    while (words[at] !== undefined && pattern.test(words[at]!)) at += 1;
  };
  for (;;) {
    const name = words[at] ?? "";
    if (/^(?:bunx|command|nohup|npx|time|uvx)$/.test(name)) {
      at += 1;
      skip(/^(?:-y|--yes|--)$/);
    } else if (name === "env") {
      at += 1;
      skip(/^\w+=/);
    } else if (name === "timeout") {
      at += 1;
      skip(/^-/);
      at += 1;
    } else if (/^python3?$/.test(name) && words[at + 1] === "-m") {
      at += 2;
    } else if (/^(?:bun|npm|pnpm|poetry|uv|yarn)$/.test(name)) {
      let next = at + 1;
      while (words[next]?.startsWith("-") === true)
        next += PACKAGE_RUNNER_OPTION.test(words[next]!) ? 2 : 1;
      const command = words[next] ?? "";
      const runs = /^(?:poetry|uv)$/.test(name) ? /^run$/ : /^(?:dlx|exec|x)$/;
      if (runs.test(command)) {
        at = next + 1;
        skip(/^--$/);
      } else if (/^(?:jest|mocha|playwright|vitest)$/.test(command)) at = next;
      else return at;
    } else return at;
  }
}

/** The rows of {@link PROGRAMS} for a command, and where its own words begin. */
function rowsOf(words: readonly (string | undefined)[]): {
  readonly rows: readonly ProgramWords[];
  readonly from: number;
} {
  const from = startedProgram(words) + 1;
  const names = [(words[from - 1] ?? "").replace(/^(?:\/usr)?\/bin\//, "")];
  const git = names[0] === "git";
  const runner = /^(?:npm|pnpm|yarn)$/.test(names[0]!);
  for (let index = from; index < words.length && names.length < 3; index += 1) {
    const word = words[index];
    if (word === undefined) break;
    if (!word.startsWith("-")) names.push(word);
    else if ((git && /^-[Cc]$/.test(word)) || (runner && PACKAGE_RUNNER_OPTION.test(word)))
      index += 1;
  }
  const key = `${names.join(" ")} `;
  return { rows: PROGRAMS.filter((row) => regExpTest(row.program, key)), from };
}

/** Where the values of an option stand: the next word, or the same one after `=`. A `--` ends the options, but for a script's. */
function optionValues(
  words: readonly (string | undefined)[],
  from: number,
  option: RegExp,
  pastDashes = false,
): readonly number[] {
  const values: number[] = [];
  for (let index = from; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined) continue;
    if (word === "--" && !pastDashes) break;
    const glued = /^--[^=]+(?==)/.exec(word)?.[0];
    if (glued !== undefined && option.test(glued)) values.push(index);
    else if (option.test(word) && index + 1 < words.length) values.push((index += 1));
  }
  return values;
}

/** Where a command's messages, titles and test names stand: the values of a `text` or `passesOn` option. `@FILE` is a file to some. */
export function messageWords(words: readonly (string | undefined)[]): ReadonlySet<number> {
  const { rows, from } = rowsOf(words);
  return new Set(
    rows
      .flatMap(({ text, passesOn }) => [
        ...(text === undefined ? [] : optionValues(words, from, text)),
        ...(passesOn === undefined ? [] : optionValues(words, from, passesOn, true)),
      ])
      .filter((index) => !/^(?:--[^=]+=)?@/.test(words[index] ?? "")),
  );
}

/** The mentions that {@link PROGRAMS} knows of. */
function knownWords(
  words: readonly (string | undefined)[],
  output: { readonly shown: boolean; readonly reused?: boolean },
): ReadonlyMap<number, ShellMention> {
  const { rows, from } = rowsOf(words);
  const found = new Map<number, ShellMention>();
  const stays =
    output.shown && output.reused !== true && !rows.some((row) => row.passesOn !== undefined);
  for (const index of messageWords(words)) found.set(index, stays ? "text" : "asks");
  for (const row of rows) {
    if (row.writes === "all")
      for (let index = from; index < words.length; index += 1) found.set(index, "writes");
    if (row.writes === "last" && writesLast(words.slice(from)))
      found.set(words.length - 1, "writes");
    if (row.loads === "first" && words.length > from) found.set(from, "loads");
    if (row.loads instanceof RegExp)
      for (const index of optionValues(words, from, row.loads)) found.set(index, "loads");
  }
  return found;
}

/** Whether `cp`, `mv` or `ln` writes only its last word: every option is known, and none makes that word a source or keeps a copy. */
function writesLast(args: readonly (string | undefined)[]): boolean {
  const options = args.filter((word) => word?.startsWith("-") === true);
  return (
    args.length - options.length >= 2 &&
    args.at(-1)?.startsWith("-") === false &&
    options.every((word) => COPY_OPTION.test(word!))
  );
}
const COPY_OPTION =
  /^(?:-[adfinprsuvLPRT]+|--(?:archive|force|no-clobber|recursive|symbolic|update|verbose))$/;

/** Whether the program of a command expands a word as a pattern of file names: `no` for `sed` and test runners, `maybe` for one not known. */
export type PatternUse = "yes" | "no" | "maybe";
export function patternUse(words: readonly (string | undefined)[]): (index: number) => PatternUse {
  const { rows, from } = rowsOf(words);
  const never = new Set(
    rows.flatMap(({ noPattern }) =>
      noPattern === undefined || noPattern === "all" ? [] : optionValues(words, from, noPattern),
    ),
  );
  const none = rows.some((row) => row.noPattern === "all");
  const other = rows.some((row) => row.expands === true) ? "yes" : "maybe";
  return (index) => ((none && index >= from) || never.has(index) ? "no" : other);
}

/** What a command does with the text of a here-document it does not run as code: `cat`, `git commit -F -` and `gh pr create --body-file -` only show or store it. */
export function mentionOfInput(
  words: readonly (string | undefined)[],
  output: { readonly shown: boolean; readonly reused?: boolean },
): ShellMention {
  const stores =
    (/^(?:cat|tee)$/.test(words[0] ?? "") && !words.includes(undefined)) ||
    rowsOf(words).rows.some((row) => row.text !== undefined && row.noPattern === undefined);
  return stores && output.shown && output.reused !== true ? "text" : "asks";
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
  if (program === "env-cmd")
    return optionValues(words, 1, /^(?:-f|--file)$/)
      .slice(0, 1)
      .map((index) => index + skip);
  const end = words.indexOf("--");
  const option =
    program === "dotenv"
      ? /^-e$/
      : program === "dotenvx" && words[1] === "run"
        ? /^(?:-f|--env-file)$/
        : undefined;
  if (option === undefined || end < 0 || end === words.length - 1) return [];
  if (words.slice(0, end).includes("-p")) return [];
  return optionValues(words, 1, option).map((index) => index + skip);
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
    return "To use or see these settings, run the command in a terminal of your own.";
  return undefined;
}
