/**
 * Replaces credentials in a detected MCP server's command, arguments and URL with `${NAME}`, so a migration
 * neither prints them nor writes them to the workspace. The values stay where they were, in the source file.
 * Only the credential is replaced: put back by hand, it gives the entry that was migrated.
 */
import { isSensitiveSecretFieldName, redactSecretsInText } from "@omega/core";
import { isCredentialKeyName, looksLikeSecretValue } from "../chat/credential-value.js";
import { regExpMatch, regExpReplace, regExpTest } from "../own-fields.js";

export interface McpSecretPlaceholders {
  /** `text` with every credential in it replaced, or `text` itself. */
  text(text: string): string;
  /** A command, which may be a whole shell line. */
  command(command: string): string;
  /** A server's arguments: also a value that follows a flag such as `--api-key`. */
  args(args: readonly string[]): string[];
  url(url: string): string;
  /** The names put in place of credentials, in the order they were found. */
  readonly names: readonly string[];
}

const REFERENCE = /^(?:\$\{(?:env:|input:)?\w+\}|\$\w+)$/u;
const ANY_REFERENCE = /(\$\{(?:env:|input:)?\w+\}|\$\w+|\$\((?:[^()]|\([^()]*\))*\))/u;
const KEY_PREFIX = /^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|hf_|glpat-)[\w-]{6,}/u;
const URL_START = /^[a-z][a-z0-9+.-]*:\/\//iu;
const FILE_PATH = /^(?:[~.]{0,2}[\\/]|[A-Za-z]:[\\/])/u;
const REDACTED = /\[redacted[^\]]*\]/gu;
const FLAG = /^--?[A-Za-z][\w.-]*$/u;

/** A last word that says something about a credential, or where it is: `--token-limit`, `--auth-mode`. */
const ABOUT_WORD =
  /^(?:env|file|path|dir|url|uri|type|name|id|count|limit|budget|size|length|ttl|mode|method|provider|format|algorithm|policy|prefix|header)$/u;
/** `--sort-key`, `partitionKey`: the word before `key` says it is a field, not a credential. */
const FIELD_KEY_WORD =
  /^(?:sort|primary|partition|foreign|order|row|index|object|cache|hash|public|idempotency)$/u;
/** `--max-tokens`, `input_tokens`: an amount of text. */
const AMOUNT_WORD = /^(?:max|min|num|total|input|output|prompt|completion|context|new)$/u;
/** `--commit`, `--sha`, `databaseId`: a long hexadecimal value here is an identifier. */
const HEX_ID_WORD =
  /^(?:commit|sha\d*|rev|revision|ref|digest|hash|checksum|integrity|version|branch|tag|tree|blob|id)$/u;
/** `--model`, `--repo`: a long value here may be made of words, as in `Qwen2.5-Coder-32B-Instruct`. */
const WORDY_NAME =
  /^(?:model|name|repo|repository|project|package|image|title|label|branch|tag|version)$/u;
/** What `--auth` and `--credentials` take besides a credential. */
const AUTH_MODE =
  /^(?:yes|no|on|off|auto|default|required|optional|enabled|disabled|anonymous|basic|bearer|digest|oauth2?|oidc|jwt|sso|iam|api-?key|token|password|env|header|include|omit|same-origin)$/iu;

/** The lower-case words of a name: `--maxTokens` is `max` and `tokens`. */
function nameWords(name: string): string[] {
  return regExpReplace(name, /([a-z\d])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z\d]+/u)
    .filter((word) => word !== "");
}

/** `--api-key`, `GITHUB_TOKEN`, `X-Auth`, `sig`: the name says its value is a credential. */
function isSecretName(name: string): boolean {
  const words = nameWords(name);
  const last = words.at(-1) ?? "";
  if (regExpTest(ABOUT_WORD, last) || words.some((word) => word.startsWith("tokeni"))) return false;
  if (/^keys?$/u.test(last) && regExpTest(FIELD_KEY_WORD, words.at(-2) ?? "")) return false;
  if (last === "tokens" && words.some((word) => regExpTest(AMOUNT_WORD, word))) return false;
  const bare = regExpReplace(name, /^-+/u, "");
  return (
    isSensitiveSecretFieldName(bare) ||
    isCredentialKeyName(bare) ||
    /^(?:key|auth|bearer|pass|passwd|pwd|pat|sig|signature|cookie|credentials?)$/u.test(last)
  );
}

/** Whether `value`, given under a secret name, is a credential and not a setting, an amount or a key file. */
function isSecretValue(name: string, value: string): boolean {
  if (/^(?:true|false|none|null)$/iu.test(value)) return false;
  const last = nameWords(name).at(-1) ?? "";
  if (last === "tokens" && /^\d+$/u.test(value)) return false;
  if (/^(?:auth|authorization|credentials?)$/u.test(last) && regExpTest(AUTH_MODE, value))
    return false;
  const isPath =
    /^(?:~|\.{1,2}|[A-Za-z]:)[\\/]\S|^\/[^/]+\//u.test(value) ||
    /^[^\s=]+\.(?:pem|key|crt|cer|p8|p12|pfx|json|ya?ml|toml|txt|env)$/iu.test(value);
  return !isPath || isRandom(value);
}

export function createMcpSecretPlaceholders(
  server: string,
  taken: readonly string[] = [],
): McpSecretPlaceholders {
  const byName = new Map<string, string | undefined>(taken.map((name) => [name, undefined]));
  const names: string[] = [];
  let depth = 0;

  const placeholder = (label: string, value: string): string => {
    if (value === "" || REFERENCE.test(value)) return value;
    const words = regExpReplace(`${server}_${label}`, /[^A-Za-z0-9]+/gu, "_");
    const base = regExpReplace(
      regExpReplace(words, /^_+|_+$/gu, "").toUpperCase(),
      /^(?=\d)/u,
      "MCP_",
    );
    let name = base;
    for (let n = 2; byName.has(name) && byName.get(name) !== value; n += 1) name = `${base}_${n}`;
    if (!byName.has(name)) {
      byName.set(name, value);
      names.push(name);
    }
    return `\${${name}}`;
  };

  /** The value of a secret name. The quotes around it stay, and so does `Bearer ` or `Basic ` in front of it. */
  const credential = (name: string, value: string): string => {
    let edge = 0;
    while (value.length - 2 * edge >= 2 && isQuotedFrom(value, edge)) edge += 1;
    if (edge > 0)
      return value.slice(0, edge) + credential(name, value.slice(edge, -edge)) + value.slice(-edge);
    if (value.startsWith("$(")) return text(value);
    const [, scheme = "", rest = ""] = /^((?:bearer|basic|token)\s+)?([\s\S]*)$/iu.exec(value)!;
    return isSecretValue(name, rest) ? scheme + placeholder(name, rest) : value;
  };

  const assignments = (part: string): string =>
    part
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        if (eq < 0) return pair;
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        if (isSecretName(name)) return `${name}=${credential(name, value)}`;
        return `${name}=${isKeyMaterial(value, name) ? placeholder(name, value) : value}`;
      })
      .join("&");

  const url = (text: string): string => {
    const [, scheme = "", rest = "", query = "", hash = ""] =
      /^([a-z][a-z0-9+.-]*:\/\/)([^?#]*)(\?[^#]*)?([\s\S]*)$/iu.exec(text) ?? [];
    if (scheme === "") return text;
    // A password may hold a "/" that was not escaped, so with "user:" in front the last "@" ends it.
    const slash = rest.indexOf("/");
    const host = slash < 0 ? rest : rest.slice(0, slash);
    const at = host.includes("@")
      ? /^[^@]*:/u.test(host)
        ? passwordEnd(rest)
        : host.lastIndexOf("@")
      : /:(?!\d*$)/u.test(host)
        ? rest.lastIndexOf("@")
        : -1;
    let login = "";
    if (at >= 0) {
      const colon = rest.indexOf(":");
      login =
        colon >= 0 && colon < at
          ? `${rest.slice(0, colon)}:${placeholder("url_password", rest.slice(colon + 1, at))}@`
          : `${placeholder("url_user", rest.slice(0, at))}@`;
    }
    const pathPart = rest
      .slice(at + 1)
      .split("/")
      .map((segment, index, all) =>
        isKeyMaterial(segment, all[index - 1]) ? placeholder("url_key", segment) : segment,
      )
      .join("/");
    return (
      scheme +
      login +
      pathPart +
      (query === "" ? "" : `?${assignments(query.slice(1))}`) +
      (hash.includes("=") ? `#${assignments(hash.slice(1))}` : hash)
    );
  };

  /** JSON text with the credentials in its values replaced and every other character kept; undefined for other text. */
  const json = (value: string): string | undefined => {
    if (!/^\s*[[{]/u.test(value)) return undefined;
    try {
      JSON.parse(value);
    } catch {
      return undefined;
    }
    let name = "";
    let flag = "";
    const outer: string[] = [];
    return regExpReplace(
      value,
      /("(?:[^"\\]|\\[\s\S])*")(\s*:)?|[[\]{}]|-?\d[\d.eE+-]*/gu,
      (token: string, string?: string, colon?: string) => {
        if (string !== undefined && colon === undefined) {
          const content = JSON.parse(string) as string;
          // In ["--token","..."] the flag is the name, as it is among a server's arguments.
          const label = flag !== "" && !isOption(content) ? flag : name;
          flag =
            FLAG.test(content) && (isSecretName(content) || takesLogin(content)) ? content : "";
          const kept = isSecretName(label)
            ? credential(label, content)
            : ((takesLogin(label) ? login(content) : undefined) ?? text(content, label));
          return kept === content ? token : JSON.stringify(kept);
        }
        flag = "";
        if (string !== undefined) {
          const key = JSON.parse(string) as string;
          // In {"apiKeys":{"search":"..."}} the outer name is the one that says it.
          const parent = outer.at(-1) ?? "";
          name = isSecretName(parent) ? `${parent}_${key}` : key;
        } else if (token === "{" || token === "[") outer.push(name);
        else if (token === "}" || token === "]") name = outer.pop() ?? "";
        else if (isSecretName(name) && isSecretValue(name, token))
          return JSON.stringify(placeholder(name, token));
        return token;
      },
    );
  };

  /** `name` is the flag, variable or field that `value` belongs to, if there is one. */
  const text = (value: string, name = ""): string => {
    // Commands inside commands: nobody writes this many, and the calls below would run out of stack.
    if (depth >= MAX_DEPTH) return placeholder("arg", value);
    depth += 1;
    try {
      return textAtDepth(value, name);
    } finally {
      depth -= 1;
    }
  };

  const textAtDepth = (value: string, name: string): string => {
    if (REFERENCE.test(value)) return value;
    const [, substituted] = /^\$\(([\s\S]*)\)$/u.exec(value) ?? [];
    if (substituted !== undefined) return `$(${text(substituted, "-c")})`;
    const [quoted, double = "", single = ""] =
      /^(?:"((?:[^"\\]|\\[\s\S])*)"|'([^']*)')$/u.exec(value) ?? [];
    if (quoted !== undefined) {
      if (!/^(?:[^\\]|\\["\\])+$/u.test(double))
        return `${value[0]!}${text(double || single, name)}${value[0]!}`;
      const plain = regExpReplace(double, /\\(["\\])/gu, "$1");
      const kept = text(plain, name);
      return kept === plain ? value : `"${regExpReplace(kept, /["\\]/gu, "\\$&")}"`;
    }
    if (URL_START.test(value) && !/\s/u.test(value)) return url(value);
    const parsed = json(value);
    if (parsed !== undefined) return parsed;
    const words = shellWords(value);
    // The names in front of `A=B=value`. A loop: one call for each name would run out of stack on a long run of them.
    const runsProgram = words.length > 1 && RUNS_PROGRAM.test(value);
    const assigned = /(-{0,2}[A-Za-z][\w.-]*)=/uy;
    let from = 0;
    let label = name;
    while (words.length === 1 || !isShellLine(value, label, from, runsProgram)) {
      assigned.lastIndex = from;
      const found = assigned.exec(value);
      if (found === null) break;
      label = found[1]!;
      from = assigned.lastIndex;
      if (isSecretName(label)) return value.slice(0, from) + credential(label, value.slice(from));
      const kept = shortOption(label, "", value, from);
      if (kept !== undefined) return value.slice(0, from) + kept;
    }
    if (from > 0) return value.slice(0, from) + text(value.slice(from), label);
    if (words.length === 1 || !isShellLine(value, name, 0, runsProgram)) {
      const headed = /^([A-Za-z][\w-]*)(:\s*)(?!\/\/)([\s\S]*)$/u.exec(value);
      if (headed !== null && isSecretName(headed[1]!))
        return headed[1]! + headed[2]! + credential(headed[1]!, headed[3]!);
    }
    if (isKeyMaterial(value, name)) return placeholder("arg", value);
    const line = words.length > 1 ? args(words).join("") : value;
    // What is left is a credential in the middle of a longer text. References are not read as one.
    return line
      .split(ANY_REFERENCE)
      .map((piece, index) =>
        index % 2 === 1
          ? piece
          : redactSecretsInText(piece)
              .split(REDACTED)
              .reduce((left, right) => left + placeholder("arg", `${left} ${piece}`) + right),
      )
      .join("");
  };

  /** `user:password`, with the password replaced; undefined for anything else, as `1000:1000` or `localhost:80`. */
  const login = (value: string): string | undefined => {
    const [, quote = "", user = "", password = ""] =
      /^(["']?)([^\s:"']*):([\s\S]*)\1$/u.exec(value) ?? [];
    if (URL_START.test(value) || regExpTest(FILE_PATH, value) || /^\d+$/u.test(user + password))
      return undefined;
    if (password === "")
      return user === "" ? undefined : `${quote}${placeholder("user", user)}:${quote}`;
    if (/^\d+$/u.test(password) && /^(?:localhost|[\w-]+(?:\.[\w-]+)+)$/u.test(user))
      return undefined;
    return `${quote}${user}:${placeholder("password", password)}${quote}`;
  };

  /** The value of a `-p`, `-k` or `-u` of `program`, from `from` on, with its credential replaced; undefined when it has none. */
  const shortOption = (
    flag: string,
    program: string,
    text: string,
    from = 0,
  ): string | undefined => {
    if (takesLogin(flag)) return login(text.slice(from));
    if ((flag !== "-p" && flag !== "-k") || regExpTest(NO_PASSWORD[flag], program))
      return undefined;
    const value = text.slice(from);
    if (
      NUMBERS.test(value) ||
      /^["']?[a-z][a-z0-9+.-]*:\/\//iu.test(value) ||
      ANY_REFERENCE.test(value)
    )
      return undefined;
    if (/^[\w.@-]+(?:\/[\w.@-]+){2,}$/u.test(value) && !isRandom(value)) return undefined; // a folder
    return credential(flag === "-p" ? "password" : "key", value);
  };

  /** The words of a command. `program` is what they are given to; without one it is the first word. */
  const args = (list: readonly string[], program = ""): string[] => {
    let flag = "";
    let runs = program;
    return list.map((arg) => {
      if (SEPARATOR.test(arg)) {
        if (/\S/u.test(arg)) flag = "";
        if (/[\n;|&()]/u.test(arg)) runs = "";
        return arg;
      }
      const name = flag;
      flag = "";
      const by = runs;
      if (namesProgram(arg, by, name)) runs = programName(arg);
      if (isSecretName(name) && !isOption(arg)) return credential(name, arg);
      if (/^-p./u.test(arg) && regExpTest(PASSWORD_ATTACHED, by))
        return `-p${credential("password", arg.slice(2))}`;
      if (isAttached(arg))
        return arg.slice(0, 2) + (shortOption(arg.slice(0, 2), "", arg, 2) ?? arg.slice(2));
      if (FLAG.test(arg)) flag = arg;
      return (isOption(arg) ? undefined : shortOption(name, by, arg)) ?? text(arg, name);
    });
  };

  let program = "?";
  return {
    text,
    command: (command) => {
      program = programName(command.trim().split(/\s/u)[0]!);
      return text(command, "-c");
    },
    args: (list) => args(list, regExpTest(WRAPPER, program) ? "" : program),
    url,
    names,
  };
}

const MAX_DEPTH = 50;

/** `curl -u name:password`, `--user name:password`. */
function takesLogin(flag: string): boolean {
  return /^(?:-[uU]|--(?:proxy-)?user(?:name)?|--basic|--login)$/u.test(flag);
}

/** Programs that run the program named after them. */
const WRAPPER = /^(?:exec|sudo|env|command|nohup|time|cross-env)$/u;
/** Programs that start a package, a script or a container, and their words for it: what follows its name belongs to it. */
const LAUNCHER =
  /^(?:npx|pnpx|bunx|uvx|pipx|npm|pnpm|yarn|bun|uv|node|compose|docker-compose|exec|dlx|x|run|tool)$/u;
const LAUNCHER_VALUE =
  /^(?:-[pcCwfr]|--(?:file|env-file|profile|package|from|with|python|directory|project|registry|prefix|workspace|filter|index-url))$/u;
/** Programs whose `-p` is a package, a folder or a setting, and whose `-k` takes no key. */
const NO_PASSWORD = {
  "-p": /^(?:npx|pnpx|bunx|uvx|pipx|npm|pnpm|yarn|bun|uv|exec|dlx|x|run|tool|mkdir|tsc|cp|node|tar|rsync|git|compose|docker-compose)$/u,
  "-k": /^(?:curl|pytest|make|sort|tar)$/u,
};
/** `mysql -ppassword`: here the text after `-p` is always the password. */
const PASSWORD_ATTACHED = /^(?:(?:mysql|mariadb)(?:-?(?:dump|admin|import))?|sshpass)$/u;
/** Ports, port mappings, versions and other plain numbers: `5432`, `127.0.0.1:8080:80/tcp`. */
const NUMBERS =
  /^["']?(?:(?:localhost|[\d.]+|\[[\da-fA-F:]+\]):)?\d[\d.]*(?:-\d+)?(?::\d+(?:-\d+)?)?(?:\/(?:tcp|udp|sctp))?["']?$/u;

function programName(word: string): string {
  const base = regExpReplace(word, /^.*[\\/]/u, "");
  return regExpReplace(base, /\.(?:cmd|exe|bat|ps1)$/iu, "").toLowerCase();
}

/** Whether `arg`, after the option `name` of `program`, is the program that the next words are given to. */
function namesProgram(arg: string, program: string, name: string): boolean {
  if (arg.startsWith("-") || /^\w+=/u.test(arg) || regExpTest(WRAPPER, arg)) return false;
  if (arg === "compose" && /^(?:docker|podman)$/u.test(program)) return true;
  return program === "" || (regExpTest(LAUNCHER, program) && !regExpTest(LAUNCHER_VALUE, name));
}

/** Whether `arg` is `-u`, `-p` or `-k` with its value attached: `-uname:password`, but not `-url:x` or `-port`. */
function isAttached(arg: string): boolean {
  return (
    /^-[uU](?!r[li]:)[^\s:=/]*:(?!\/\/)[\s\S]/u.test(arg) ||
    /^-[pk](?=.*[A-Za-z])(?=.*[A-Z\d])[^=/:.]{4,}$/u.test(arg)
  );
}

/** Where the login of a URL ends, in a text with `user:` in front: a password may hold a "/" or an "@" that was not escaped. */
function passwordEnd(rest: string): number {
  const first = rest.indexOf("@");
  let at = rest.lastIndexOf("@");
  // `u:p@host.test/@scope/x`: after a whole host, an "@" that starts a folder is a part of the path.
  const isHost = /^(?:localhost|\[[^\]]*\]|[^/:@]+\.[^/:@]+|[^/:@]+(?=:\d))(?::\d+)?\//u.test(
    rest.slice(first + 1),
  );
  while (isHost && at > first && rest.charAt(at - 1) === "/") at = rest.lastIndexOf("@", at - 1);
  return at;
}

/** Whether the text between `edge` characters on both sides starts and ends with the same quote. */
function isQuotedFrom(text: string, edge: number): boolean {
  const first = text.charAt(edge);
  return (first === '"' || first === "'") && text.charAt(text.length - 1 - edge) === first;
}

const SEPARATOR = /^[\s;|&<>()]*$/u;
/** Runs of separators, and the words between them with their quotes; joined, they are the text again. */
const SHELL_WORDS =
  /[\s;|&<>()]+|(?:[^\s;|&<>()"'\\$]|\\[\s\S]|\$\((?:[^()]|\([^()]*\))*\)|"(?:[^"\\]|\\[\s\S])*"|'[^']*'|["'\\$])+/gu;

function shellWords(text: string): readonly string[] {
  return regExpMatch(text, SHELL_WORDS) ?? [text];
}

/** An option or a program after the first word. */
const RUNS_PROGRAM =
  /\s(?:-{1,2}[A-Za-z]|(?:exec|node|npx|bunx?|deno|pnpm|yarn|uvx?|python[\d.]*|pipx|docker|podman|bash|cmd|pwsh)(?:\s|$))/u;

/**
 * Whether `text`, read from `from`, is a command line, in which a value ends at the next space. It is after `sh -c`;
 * elsewhere `runsProgram` says so: a program or an option after the first word. `PASSWORD=two words` is one value.
 */
function isShellLine(text: string, flag: string, from: number, runsProgram: boolean): boolean {
  if (/^(?:-[a-z]*c|-command)$/iu.test(flag)) return true;
  return runsProgram && !text.startsWith("-", from) && !/^(?:-e|--env)$/u.test(flag);
}

/** Whether an argument is an option of its own, and not the value of the flag before it. */
function isOption(arg: string): boolean {
  return arg.startsWith("--") || /^-[A-Za-z]$/u.test(arg) || (FLAG.test(arg) && isSecretName(arg));
}

/** Whether `value` has the shape of a key. `name` is the flag, variable or field it belongs to, if any. */
function isKeyMaterial(value: string, name = ""): boolean {
  if (regExpTest(KEY_PREFIX, value)) return true;
  if (regExpTest(FILE_PATH, value) || regExpTest(/\.[a-z]{1,4}$/iu, value)) return false;
  if (!looksLikeSecretValue(value)) return false;
  const last = nameWords(name).at(-1) ?? "";
  if (/^[A-Fa-f\d]+$/u.test(value)) return !regExpTest(HEX_ID_WORD, last);
  return !regExpTest(WORDY_NAME, last) || isRandom(value);
}

/** Whether a text is mostly random characters: `meta-llama/Llama-3.3-70B-Instruct` is made of words. */
function isRandom(value: string): boolean {
  const size = (text: string): number => regExpReplace(text, /[^A-Za-z\d]/gu, "").length;
  return size(regExpReplace(value, /[A-Z]?[a-z]{3,}/gu, "")) > size(value) * 0.4;
}

/** A copy of a rule or hook in which the credentials inside its texts are masked. */
export function withoutSecretsInTexts(value: unknown): unknown {
  if (typeof value === "string") return redactSecretsInText(value);
  if (Array.isArray(value)) return value.map(withoutSecretsInTexts);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, withoutSecretsInTexts(child)]),
  );
}
