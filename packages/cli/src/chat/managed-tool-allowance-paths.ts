/**
 * Whether the words of a command call show every file and folder it uses, and whether all of them are ordinary workspace
 * paths. A `tools.allow` rule (managed-tool-allowance.ts) covers a call only when both are true.
 *
 * It reads widely, because the worst outcome is a card: any part of a word that could be a path is read as one, from every
 * folder the call could be in. The protected paths are the ones chat's sandbox refuses (sandbox-policy.ts), which reads a
 * line more narrowly because a match there is final. It does not open the files a call names, and it cannot know what a
 * program does on its own, such as a package's install script.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { chatForbiddenPaths } from "./sandbox-policy.js";

/** An address on another machine. Its slashes and marks name nothing on this one, but a program may save a file by its name. */
const REMOTE_ADDRESS = /\b(?:https?|ssh|git|ftps?):\/\/[^/,\s][^,\s]*/giu;
/** How many folders a call may name (each could be where it starts, as in `git -C sub`), and how many paths, before it is asked about. */
const MAX_START_FOLDERS = 8;
const MAX_PATHS_IN_CALL = 200;
const OUTPUT_DEVICES: ReadonlySet<string> = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

/**
 * Whether a call may use a path that is outside the workspace, protected, or not shown in its words.
 *
 * @param commands - The text of every command in the call, words joined by single spaces.
 * @param workspace - The workspace folder; with none, no path can be placed.
 * @param cwd - The folder the call starts in, when it is not the workspace folder.
 */
export function usesPathNoRuleCovers(
  commands: readonly string[],
  workspace: string | undefined,
  cwd: string | undefined,
): boolean {
  if (workspace === undefined) return true;
  let root: string;
  try {
    root = realpathSync(workspace);
  } catch {
    return true;
  }
  const lines = commands.map((command) => command.split(" "));
  if (lines.some((words) => leavesFolderUnseen(words) || takesNamesFromElsewhere(words)))
    return true;
  const paths = new Set<string>();
  for (const word of new Set(lines.flat())) {
    if (/(?:^|[^.])\.\.(?:[^.]|$)/u.test(word) || /(?:^|[=:])~/u.test(word)) return true;
    const parts = pathsInWord(word);
    if (parts === undefined) return true;
    for (const part of parts) paths.add(part);
  }
  for (const device of OUTPUT_DEVICES) paths.delete(device);
  if (paths.size > MAX_PATHS_IN_CALL) return true;
  const isProtected = protectedPathCheck(root);
  // Every folder the call names could be where a later path starts, and a folder named after it could be inside it.
  const folders = new Set([path.resolve(root, cwd ?? ".")]);
  for (const from of folders) {
    for (const name of paths) {
      const target = path.resolve(from, name);
      const place = placeOnDisk(target);
      if (place === undefined || !isInside(root, place)) return true;
      if (isProtected(place)) return true;
      if (isFolder(place)) folders.add(place);
      if (folders.size > MAX_START_FOLDERS + 1) return true;
    }
  }
  return false;
}

/**
 * Whether a command changes the folder to one its words do not show. `cd` alone is the home folder, `cd -` and `popd` the
 * previous one, and two operands are a replacement in zsh, so only one plain folder name is followed.
 */
function leavesFolderUnseen(words: readonly string[]): boolean {
  return words.some((word, at) => {
    if (!/^(?:cd|chdir|pushd|popd)$/u.test(word)) return false;
    const operands = words.slice(at + 1);
    return operands.length !== 1 || !/^[^-+]/u.test(operands[0]!);
  });
}

/** Programs that start another one with arguments read from a pipe or found on the disk. */
const ARGUMENT_SOURCES: ReadonlySet<string> = new Set([
  "xargs",
  "gxargs",
  "parallel",
  "fd",
  "fdfind",
  "entr",
]);

// The options of `curl` and `wget`, the programs a rule often names, that take file names from a file, a list or the server.
// A short one counts alone or after others that take no value. Both programs accept a shortened long name.

/** A config file, a name the server sends, and the login file in the home folder. */
const CURL_SHORT = /^-[^-\sAbcCdDeEFhHmoPQrtTuUwxXyYz]*[KJn]/u;
/** An entry that ends in `-` stands for every option that begins with it. */
const CURL_LONG = ["config", "remote-header-name", "netrc-optional", "variable", "expand-"];
/** An output format or a list of addresses read from a file, and a name `curl` itself builds from a list or a range. */
const CURL_WORDS =
  /\s(?:-[^-\sAbcCdDeEFhHKmoPQrtTuUxXyYz]*w|--w\S*|--url)\s*@|[{]|\[(?![\da-fA-F:.]*:[\da-fA-F:.]*\])/u;
/** A list of addresses, a setting, and downloads that follow what the server links to. */
const WGET_SHORT = /^-(?:n[A-Za-z]|[^-\snaABDeGhilOoPQrRtTUwX])*[iermp]/u;
const WGET_LONG = [
  "input-file",
  "input-metalink",
  "execute",
  "config",
  "recursive",
  "mirror",
  "page-requisites",
  "content-disposition",
  "trust-server-names",
  "metalink-over-http",
  "use-askpass",
];

/** Whether a command takes the names of files it reads or writes from somewhere its words do not show. */
function takesNamesFromElsewhere(words: readonly string[]): boolean {
  return words.some((word, at) => {
    if (/^-(?:exec|ok)(?:dir)?$/u.test(word)) return true;
    if (word.includes("://")) return false;
    const program = path.posix
      .basename(word)
      .replace(/\.exe$/iu, "")
      .toLowerCase();
    if (ARGUMENT_SOURCES.has(program)) return true;
    const options = words.slice(at + 1);
    if (program === "curl")
      return (
        options.some((option) => CURL_SHORT.test(option) || isLongOption(option, CURL_LONG)) ||
        CURL_WORDS.test(` ${options.join(" ")}`)
      );
    if (program === "wget" || program === "wget2")
      return options.some((option) => WGET_SHORT.test(option) || isLongOption(option, WGET_LONG));
    return false;
  });
}

function isLongOption(option: string, names: readonly string[]): boolean {
  const written = /^--([^=]+)/u.exec(option)?.[1];
  if (written === undefined) return false;
  return names.some(
    (name) => name.startsWith(written) || (name.endsWith("-") && written.startsWith(name)),
  );
}

/**
 * The word, and each part of it that could be a path of its own: after a mark, between two marks, after a short option, and
 * after a slash, because a download is saved under the end of its address. Undefined for a word with an encoded character,
 * which each program reads in its own way.
 */
function pathsInWord(word: string): string[] | undefined {
  const parts: string[] = [];
  const local = word.replace(REMOTE_ADDRESS, (address) => {
    parts.push(...pathsInAddress(address));
    return "";
  });
  if (local.includes("%") || parts.includes("")) return undefined;
  parts.push(local, ...local.split(/[^\p{L}\p{N}_./-]+/u));
  for (const mark of local.matchAll(/[^\p{L}\p{N}_.-]/gu)) parts.push(textAfter(local, mark));
  const shortOption = /^-[A-Za-z0-9#:]+/u.exec(local)?.[0].length ?? 0;
  for (let at = 2; at <= shortOption; at += 1) parts.push(local.slice(at));
  return parts.filter((part) => part !== "");
}

/**
 * What an address could name on this machine: a file or folder saved under a name in it, and a path after `@` or `<`, where
 * the address was only a label. An empty part stands for an address that cannot be read.
 */
function pathsInAddress(address: string): string[] {
  let decoded: string;
  try {
    decoded = decodeURIComponent(address);
  } catch {
    return [""];
  }
  const parts = [address, ...decoded.split(/[^\p{L}\p{N}_.-]+/u)];
  for (const label of address.matchAll(/[@<]/gu)) parts.push(address.slice(label.index + 1));
  return parts.filter((part) => part !== "");
}

/** What follows a mark in a word. After a slash it is the rest of that path, never one from the top of the disk. */
function textAfter(word: string, mark: RegExpExecArray): string {
  const rest = word.slice(mark.index + 1);
  return mark[0] === "/" ? rest.replace(/^\/+/u, "") : rest;
}

/** Case and look-alike letters are one name on some disks, so names are compared without either. */
function foldedName(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/**
 * The check for a place on the disk (links already followed) that chat's sandbox protects: the five names in the workspace,
 * the home credential stores and Omega's own folder. A protected path that is a link protects its target too. The same
 * name in a subfolder counts because {@link pathsInWord} reads what follows each slash as a path of its own.
 */
function protectedPathCheck(root: string): (place: string) => boolean {
  const entries = chatForbiddenPaths(root)
    .map((entry) => path.resolve(root, entry))
    .flatMap((entry) => [entry, placeOnDisk(entry) ?? entry])
    .map(foldedName);
  return (place) => entries.some((entry) => isInside(entry, foldedName(place)));
}

function isInside(folder: string, target: string): boolean {
  const inside = path.relative(folder, target);
  return inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);
}

function isFolder(target: string): boolean {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where the target is once links are followed; for one that does not exist yet, below its nearest folder that does.
 * Undefined behind a link whose target is missing: a program that writes to it creates the target, wherever that is.
 */
function placeOnDisk(target: string): string | undefined {
  let nearest = path.parse(target).root;
  const names = target.slice(nearest.length).split(path.sep);
  let found = 0;
  for (; found < names.length; found += 1) {
    const next = path.join(nearest, names[found]!);
    if (isBrokenLink(next)) return undefined;
    if (!existsSync(next)) break;
    nearest = next;
  }
  return path.join(realpathSync(nearest), ...names.slice(found));
}

function isBrokenLink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink() && !existsSync(target);
  } catch {
    return false;
  }
}
