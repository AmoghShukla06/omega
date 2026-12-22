// The `build` key of omega.studio.json, as a deploy reads it: one concern, validation only. `node` picks the
// Node.js major the image runs; `systemPackages` use apt-get on Debian or apk on Wolfi; `dockerfileLines`
// are extra instructions run as root after them. The check is of each line's form: it may use only the
// instructions in ALLOWED_INSTRUCTIONS (so no FROM, USER, ENTRYPOINT, CMD, SHELL, ONBUILD or HEALTHCHECK: the
// deploy keeps the image's base and how it starts `omega serve`), may not take in the lines the deploy writes
// after it (a trailing backslash, a heredoc), may not copy from the build context, and may not carry a secret
// value. It does not judge what a command does: a RUN line runs as root with the project's own authority, as a
// line of the project's own Dockerfile would, and an ENV line may set any variable that is not the deployment's
// own (NODE_OPTIONS and PATH included), so what a line does is the project's to review. The secret check is
// best-effort, by name (HF_TOKEN, OPENAI_API_KEY, DB_PASSWORD, PG_PASS; not a bare ..._KEY such as CACHE_KEY)
// and by shape (sk-..., AKIA..., a URL with a password); an image layer is readable by anyone who can pull the
// image, so secrets go in at deploy time (--secret NAME), never into a build.
// `command` is exec-form argv run after the project bundle is added; `install` replaces the dependency
// stage's install command. Neither adds an implicit shell.

import { existsSync } from "node:fs";
import { readBundleInput } from "./bundle-secret-files.js";
import path from "node:path";
import { STUDIO_PROJECT_MANIFEST_FILE } from "@omega/studio-protocol";
import { deployEnvNameProblem, ENV_NAME_PATTERN } from "./protocol.js";
import { isShownName, looksLikeCredential, shownName } from "@omega/studio";
import { textSecretShape } from "./secret-shapes.js";

/** The Node.js majors a deployment image can run: Omega's packages need Node 22.18 or later, on an LTS line. */
export const SUPPORTED_NODE_MAJORS = [22, 24] as const;
export const DEFAULT_NODE_MAJOR = 22;
/** Dockerfile instructions a `dockerfileLines` line may use. */
export const ALLOWED_INSTRUCTIONS = ["RUN", "ENV", "ARG", "LABEL", "WORKDIR", "ADD", "COPY", "EXPOSE"] as const;
export const MAX_DOCKERFILE_LINES = 50;
export const MAX_SYSTEM_PACKAGES = 50;
const MAX_LINE_LENGTH = 4096;
const MAX_COMMAND_ARGS = 64;
const MAX_COMMAND_ARG_LENGTH = 4096;

export interface BuildConfig {
  /** The Node.js major, when the project names one (else the runtime's, 22). */
  readonly node?: number;
  readonly systemPackages: readonly string[];
  readonly dockerfileLines: readonly string[];
  /** Exec-form argv for the project build; no shell is added. */
  readonly command?: readonly string[];
  /** Exec-form argv replacing the dependency install command; no shell is added. */
  readonly install?: readonly string[];
  /** Runtime distribution; absent keeps the Debian default. */
  readonly imageDistro?: "debian" | "wolfi";
}

export const EMPTY_BUILD_CONFIG: BuildConfig = { systemPackages: [], dockerfileLines: [] };

const BUILD_KEYS = ["node", "systemPackages", "dockerfileLines", "command", "install", "imageDistro"];
/** A Debian package name, optionally pinned (`ffmpeg`, `libvips42=8.14.1-3`). */
const DEBIAN_PACKAGE = /^[a-z0-9][a-z0-9+.-]+(=[A-Za-z0-9.+:~-]+)?$/;
/** An apk package name, optionally pinned (`jq`, `jq=1.7.1-r0`). */
const APK_PACKAGE = /^[a-z0-9][a-z0-9+._-]*(=[A-Za-z0-9.+_~-]+)?$/;
/** Name parts that say a variable or label holds a secret (HF_TOKEN, OPENAI_API_KEY, PG_PASS; not TOKENIZERS_PARALLELISM). */
const SECRET_PARTS = new Set(["SECRET", "TOKEN", "PASSWORD", "PASSWD", "PASS", "PASSPHRASE", "APIKEY", "CREDENTIAL", "CREDENTIALS"]);
const SECRET_PAIRS = new Set(["API KEY", "PRIVATE KEY", "ACCESS KEY", "SECRET KEY", "CLIENT SECRET", "AUTH KEY"]);

export function namesSecret(name: string): boolean {
  const parts = name.toUpperCase().split(/[^A-Z0-9]+/).filter((part) => part !== "");
  return parts.some((part, index) => SECRET_PARTS.has(part) || (index > 0 && SECRET_PAIRS.has(`${parts[index - 1]} ${part}`)));
}
/** Values that are recognisably a credential, whatever they are called. */
const SECRET_VALUES: readonly (readonly [RegExp, string])[] = [
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/, "an API key (sk-...)"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key id"],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/, "a GitHub token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, "a GitLab token"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "an npm token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+:[^\s/@]+@/i, "a URL with a password in it"]
];

/** The project's build settings: omega.studio.json's `build`, or none when the project has no manifest or no key. */
export function readBuildConfig(root: string): { readonly config: BuildConfig; readonly problems: readonly string[]; readonly present: boolean } {
  const none = { config: EMPTY_BUILD_CONFIG, problems: [], present: false };
  const file = path.join(root, STUDIO_PROJECT_MANIFEST_FILE);
  if (!existsSync(file)) return none;
  // A manifest that does not parse is reported by the project check, which reads it first.
  let manifest: unknown;
  const text = readBundleInput(file);
  try { manifest = JSON.parse(text); } catch { return none; }
  const build = (manifest as { build?: unknown } | null)?.build;
  return build === undefined ? none : { ...parseBuildConfig(build), present: true };
}

export function parseBuildConfig(value: unknown): { readonly config: BuildConfig; readonly problems: readonly string[] } {
  const where = `${STUDIO_PROJECT_MANIFEST_FILE} build`;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { config: EMPTY_BUILD_CONFIG, problems: [`${where} must be an object.`] };
  const body = value as Record<string, unknown>;
  const problems = Object.keys(body).filter((key) => !BUILD_KEYS.includes(key))
    .map((key) => `${where} has unknown field ${shownName(key)} (it takes ${BUILD_KEYS.join(", ")}).`);
  let node: number | undefined;
  if (body.node !== undefined) {
    const major = typeof body.node === "string" && /^\d+$/.test(body.node) ? Number(body.node) : body.node;
    if (typeof major !== "number" || !(SUPPORTED_NODE_MAJORS as readonly number[]).includes(major)) {
      // A whole number is a Node major and is named; any other value is the file's text, named only by its kind.
      const said = typeof major === "number" && Number.isSafeInteger(major) && major >= 0 && major < 1000 ? `is ${major}` : `must be a Node.js major version (got ${kindOf(body.node)})`;
      problems.push(`${where}.node ${said}; a deployment runs Node ${SUPPORTED_NODE_MAJORS.join(" or ")} (Omega needs Node 22.18 or later).`);
    } else node = major;
  }
  const systemPackages = stringList(body.systemPackages, `${where}.systemPackages`, MAX_SYSTEM_PACKAGES, problems);
  for (const [index, name] of systemPackages.entries()) {
    if (body.imageDistro === "wolfi") {
      if (!APK_PACKAGE.test(name)) problems.push(`${where}.systemPackages[${index}] is not an apk package name (${name.length} chars; for example jq or jq=1.7.1-r0).`);
    } else if (!DEBIAN_PACKAGE.test(name)) problems.push(`${where}.systemPackages[${index}] is not a Debian package name (${name.length} chars; for example ffmpeg or libvips42=8.14.1-3).`);
  }
  const repeat = systemPackages.findIndex((name, index) => systemPackages.indexOf(name) !== index);
  if (repeat >= 0) {
    // A repeated name is named only when it is a package name (of the image's distro) that does not look like a credential.
    const name = systemPackages[repeat]!;
    const shown = (body.imageDistro === "wolfi" ? APK_PACKAGE : DEBIAN_PACKAGE).test(name) && !looksLikeCredential(name);
    problems.push(shown ? `${where}.systemPackages lists ${name} twice.` : `${where}.systemPackages[${repeat}] repeats an earlier package.`);
  }
  const dockerfileLines = stringList(body.dockerfileLines, `${where}.dockerfileLines`, MAX_DOCKERFILE_LINES, problems);
  for (const [index, line] of dockerfileLines.entries()) {
    const problem = dockerfileLineProblem(line);
    if (problem !== undefined) problems.push(`${where}.dockerfileLines[${index}]: ${problem}`);
  }
  const command = execArgv(body.command, `${where}.command`, problems);
  const install = execArgv(body.install, `${where}.install`, problems);
  let imageDistro: BuildConfig["imageDistro"];
  if (body.imageDistro !== undefined) {
    if (body.imageDistro === "debian" || body.imageDistro === "wolfi") imageDistro = body.imageDistro;
    else problems.push(`${where}.imageDistro must be "debian" or "wolfi".`);
  }
  return {
    config: { ...(node === undefined ? {} : { node }), systemPackages, dockerfileLines,
      ...(command === undefined ? {} : { command }), ...(install === undefined ? {} : { install }),
      ...(imageDistro === undefined ? {} : { imageDistro }) },
    problems
  };
}

/** Per-run replacements for the config's build.install and build.command (omega deploy --install-command / --build-command). */
export interface BuildOverrides {
  readonly install?: readonly string[];
  readonly command?: readonly string[];
}

/** Validates run overrides with the config's exec-argv rules; problems name the flag, not omega.studio.json. */
export function parseBuildOverrides(value: BuildOverrides): { readonly overrides: BuildOverrides; readonly problems: readonly string[] } {
  const problems: string[] = [];
  const install = execArgv(value.install, "--install-command", problems);
  const command = execArgv(value.command, "--build-command", problems);
  return { overrides: { ...(install === undefined ? {} : { install }), ...(command === undefined ? {} : { command }) }, problems };
}

/** The config with the run's overrides in place of its install and command (the rest is kept). */
export function applyBuildOverrides(config: BuildConfig, overrides: BuildOverrides | undefined): BuildConfig {
  if (overrides === undefined) return config;
  return { ...config,
    ...(overrides.install === undefined ? {} : { install: overrides.install }),
    ...(overrides.command === undefined ? {} : { command: overrides.command }) };
}

/** Build and install commands share exec-form bounds and the same secret-value refusal. */
function execArgv(value: unknown, where: string, problems: string[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || [...value].some((argument) => typeof argument !== "string")) {
    problems.push(`${where} must be a list of strings.`);
    return undefined;
  }
  const argv = value as string[];
  if (argv.length < 1 || argv.length > MAX_COMMAND_ARGS) problems.push(`${where} has ${argv.length} items; it must have 1 to ${MAX_COMMAND_ARGS}.`);
  for (const [index, argument] of argv.entries()) {
    if (argument.length < 1 || argument.length > MAX_COMMAND_ARG_LENGTH || /[\0\r\n]/.test(argument)) {
      problems.push(`${where}[${index}] must be 1 to ${MAX_COMMAND_ARG_LENGTH} characters without NUL or newlines.`);
      // A refused item is not scanned for secrets: the length bound comes before every pattern.
      continue;
    }
    if (index === 0 && argument.startsWith("-")) problems.push(`${where}[0] may not start with "-".`);
    const problem = secretValueProblem(argument);
    if (problem !== undefined) problems.push(`${where}[${index}]: ${problem}`);
  }
  return argv;
}

function stringList(value: unknown, where: string, max: number, problems: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    problems.push(`${where} must be a list of non-empty strings.`);
    return [];
  }
  if (value.length > max) problems.push(`${where} has ${value.length} items; at most ${max}.`);
  return (value as string[]).map((item) => item.trim());
}

/** Why one extra Dockerfile line cannot be used, or undefined when it can. */
export function dockerfileLineProblem(line: string): string | undefined {
  if (/[\r\n]/.test(line)) return "a line is one instruction on one line; put each in its own string.";
  if (line.length > MAX_LINE_LENGTH) return `the line is longer than ${MAX_LINE_LENGTH} characters.`;
  if (/\\\s*$/.test(line)) return "a line may not end with a backslash (it would join the next instruction the deploy writes).";
  // BuildKit reads `<<WORD` in RUN, COPY and ADD as a heredoc whose body runs to a line that is WORD, so it would
  // swallow the instructions the deploy writes after the line (the npm stage, USER node) up to one that matches.
  if (line.includes("<<")) return "a line may not use a heredoc (<<): its body would take in the instructions the deploy writes after it. Join the commands into one RUN with &&.";
  const instruction = line.trim().split(/\s+/)[0]!.toUpperCase();
  if (instruction === "FROM") return "FROM would start another image; the deploy builds FROM the Omega runtime, so name system packages in build.systemPackages instead.";
  if (!(ALLOWED_INSTRUCTIONS as readonly string[]).includes(instruction)) {
    // Only a Dockerfile instruction word is named: any other first word is the line's own text.
    if (!(DOCKERFILE_INSTRUCTIONS as readonly string[]).includes(instruction)) {
      return `the line's first word is not a Dockerfile instruction (${instruction.length} chars); a line may use ${ALLOWED_INSTRUCTIONS.join(", ")}.`;
    }
    return `${instruction} would change how the image starts or runs \`omega serve\`; a line may use ${ALLOWED_INSTRUCTIONS.join(", ")}.`;
  }
  if (instruction === "COPY" && !/^COPY\s+(--[a-z-]+=\S+\s+)*--from=/i.test(line.trim())) {
    return "COPY may only copy from another image (COPY --from=<image> ...): the project's files reach the image in its bundle.";
  }
  if (instruction === "ADD" && addSources(line.trim().slice(instruction.length)).some((source) => !REMOTE_SOURCE.test(source))) {
    return "ADD may only fetch a URL or a git repository (ADD https://... /dest): the project's files reach the image in its bundle.";
  }
  const secret = secretValueProblem(line);
  if (secret !== undefined) return secret;
  if (instruction === "ENV" || instruction === "ARG" || instruction === "LABEL") {
    for (const [name, value] of assignments(instruction, line.trim().slice(instruction.length))) {
      if (instruction === "ENV") {
        const reserved = deployEnvNameProblem(name);
        if (reserved !== undefined) return ENV_NAME_PATTERN.test(name) && isShownName(name) ? reserved : envNameProblemWithoutName(name);
      }
      if (namesSecret(name) && value !== "") {
        const shown = isShownName(name);
        return `${instruction} ${shown ? name : `names a secret (${name.length} chars) and`} puts a value in the image, where anyone who can pull it reads it; pass it at deploy time with --secret ${shown ? name.replace(/[^A-Za-z0-9_]/g, "_") : "NAME"}.`;
      }
    }
  }
  return undefined;
}

/**
 * The same secret-value check applies to extra Dockerfile lines and exec-form build arguments: these shapes, and every
 * shape the bundle scan refuses in a project file (secret-shapes.ts), since a build override ships in the bundled manifest.
 */
function secretValueProblem(value: string): string | undefined {
  const what = SECRET_VALUES.find(([pattern]) => pattern.test(value))?.[1] ?? textSecretShape(value);
  return what === undefined ? undefined : `it holds what looks like ${what}. An image layer is readable by anyone who can pull the image; pass secrets at deploy time with --secret NAME.`;
}

/** An ADD source that is not in the build context: a URL, or a git repository. */
const REMOTE_SOURCE = /^(?:https?:\/\/|git@|git:\/\/|ssh:\/\/)/i;

/** An ADD line's sources (every argument but the last, flags left out), in its shell or JSON form. */
function addSources(rest: string): string[] {
  const text = rest.trim();
  let args: string[];
  if (text.startsWith("[")) {
    try { args = (JSON.parse(text) as unknown[]).map(String); } catch { return [text]; }
  } else args = text.split(/\s+/).filter((item) => item !== "" && !item.startsWith("--"));
  return args.length < 2 ? args : args.slice(0, -1);
}

/** The words of an instruction's arguments, split on whitespace outside quotes; each keeps its raw text (quotes and escapes included). */
function rawWords(text: string): string[] {
  const words: string[] = [];
  let current = "", quote: string | undefined;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    if (quote !== undefined) {
      current += char;
      if (char === "\\" && quote === '"' && at + 1 < text.length) { at += 1; current += text[at]!; } else if (char === quote) quote = undefined;
    } else if (/\s/.test(char)) {
      if (current !== "") { words.push(current); current = ""; }
    } else {
      current += char;
      if (char === '"' || char === "'") quote = char;
      else if (char === "\\" && at + 1 < text.length) { at += 1; current += text[at]!; }
    }
  }
  if (current !== "") words.push(current);
  return words;
}

/**
 * The names and values an ENV, ARG or LABEL instruction sets, read the way Docker reads them. ENV and LABEL take the old `NAME value` form when the
 * first word has no `=`: the name is that word and the rest of the line, `=` included, is the value. Otherwise every word is a `NAME=value` pair. A name
 * is the raw text before the first `=`, so a quote, backslash or `$` in it stays in the name and the name checks refuse it.
 */
function assignments(instruction: string, rest: string): Array<[string, string]> {
  const text = rest.trim();
  const words = rawWords(text);
  if (words.length === 0) return [];
  if (instruction !== "ARG" && !words[0]!.includes("=")) {
    const name = words[0]!;
    return [[name, text.slice(name.length).trim().replace(/^(["'])(.*)\1$/s, "$2")]];
  }
  return words.map((word): [string, string] => {
    const at = word.indexOf("=");
    if (at < 0) return [word, ""];
    return [word.slice(0, at), word.slice(at + 1).replace(/^(["'])(.*)\1$/s, "$2")];
  });
}

/** Every Dockerfile instruction word: a refused first word is named only when it is one of these. */
const DOCKERFILE_INSTRUCTIONS = ["ADD", "ARG", "CMD", "COPY", "ENTRYPOINT", "ENV", "EXPOSE", "FROM", "HEALTHCHECK", "LABEL", "MAINTAINER",
  "ONBUILD", "RUN", "SHELL", "STOPSIGNAL", "USER", "VOLUME", "WORKDIR"] as const;

/** deployEnvNameProblem's two refusals without the name (one that is not a variable name, or not shown): the reason and its length. */
function envNameProblemWithoutName(name: string): string {
  return ENV_NAME_PATTERN.test(name)
    ? `ENV names a variable (${name.length} chars) that is set by the deployment itself; it cannot be a setting or a secret.`
    : `ENV names a variable (${name.length} chars) that is not an environment variable name.`;
}

/** What kind of JSON value `value` is, for a message that must not show it. */
function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "string") return `a string of ${value.length} chars`;
  if (typeof value === "number") return "a number that is not a whole major";
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}
