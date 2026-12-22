import {
  CHAT_COMMAND_CATEGORY_ORDER,
  CHAT_COMMAND_TURN_EFFECT_ORDER
} from "./command-discovery-metadata.js";

export type ChatCompletionResult = [string[], string];

export type ChatCompletionSource = (input: string) => ChatCompletionResult | Promise<ChatCompletionResult>;

const DEFAULT_MAX_PATH_CANDIDATES = 60;
const ABSOLUTE_MAX_PATH_CANDIDATES = 200;
/**
 * Upper bound on how many raw directory entries the `@`-mention dropdown (I4) probes for file/dir kind in
 * one listing. The probe is one sandbox call per entry, fetched once per directory and cached by the
 * composer, so this bounds the cost on pathological directories (e.g. a `node_modules` root). Typical
 * project source directories sit far below it; the pure prefix filter narrows the visible rows afterward.
 */
const MENTION_DIR_ENTRY_PROBE_LIMIT = 1_000;
/** How many `@`-mention entries are classified at once (bounded so a huge directory cannot fan out). */
const MENTION_CLASSIFY_CONCURRENCY = 32;
const COMMAND_DISCOVERY_FILTER_COMPLETIONS = [
  ...CHAT_COMMAND_CATEGORY_ORDER.flatMap((category) => [
    `/commands --category ${category}`,
    `/commands --category ${category} --json`
  ]),
  ...CHAT_COMMAND_TURN_EFFECT_ORDER.flatMap((effect) => [
    `/commands --effect ${effect}`,
    `/commands --effect ${effect} --json`
  ])
] as const;

const BRIDGE_SLASH_COMMAND_COMPLETIONS = [
  "/now --json",
  "/activity --json",
  "/activity recent",
  "/activity live",
  "/queue --json",
  "/queue remove",
  "/queue edit",
  "/queue clear",
  "/actions --json",
  "/copy-context --json",
  "/handoff --json",
  "/channels --json",
  "/notifications --json",
  "/commands --json",
  "/commands --all",
  "/commands --all --json",
  ...COMMAND_DISCOVERY_FILTER_COMPLETIONS,
  "/help --home",
  "/help --quickstart",
  "/help setup",
  "/help commands",
  "/help onboarding",
  "/help components",
  "/help actions",
  "/onboarding --json",
  "/onboard --json",
  "/components --json",
  "/status --json",
  "/release checklist",
  "/release checklist --json",
  "/release run",
  "/release run --json",
  "/release evidence",
  "/release evidence --json",
  "/release package",
  "/release package --json",
  "/release package-proof",
  "/release package-evidence",
  "/release notes",
  "/release package-run",
  "/release handoff-proof",
  "/release package-artifact",
  "/release handoff-evidence",
  "/setup next",
  "/setup next --json",
  "/setup wizard",
  "/setup verify",
  "/setup verify --json",
  "/setup progress",
  "/setup progress --json",
  "/setup status",
  "/setup status --json",
  "/setup bootstrap",
  "/setup check",
  "/setup questions",
  "/setup plan",
  "/setup apply",
  "/setup smoke",
  "/workflow context-diff",
  "/workflow m1",
  "/workflow list",
  "/context next",
  "/context repair",
  "/context progress",
  "/context todo",
  // W1-08 shipped enable/disable and MCP.4 shipped reconnect — the discovery surfaces must offer
  // them (finding 28). `/mcp key` stays OUT: it is interactive-UI-only and dead in line mode.
  "/mcp list",
  "/mcp get",
  "/mcp reconnect",
  "/mcp enable",
  "/mcp disable",
  "/prompts registry",
  "/prompts registry list",
  "/prompts registry get",
  "/prompts get",
  "/permissions queue",
  "/permissions grants",
  // W1-05 durable approval rules (finding 28): rules lists them, revoke <id> removes one.
  "/permissions rules",
  "/permissions revoke",
  "/memory search",
  "/memory ops",
  "/memory conflicts",
  "/memory conflict policy",
  "/memories search",
  "/memories ops",
  "/memories conflicts",
  "/memories conflict policy",
  "/approve list",
  "/approve revoke",
  "/approve clear",
  "/clear chat",
  "/clear context",
  "/clear screen",
  "/fast on",
  "/fast off",
  "/fast status",
  "/import status",
  "/import agents",
  "/delete confirm",
  "/realtime list",
  "/realtime get",
  "/realtime events",
  "/realtime replay",
  "/realtime stats",
  "/realtime close",
  "/society form",
  "/society optimize",
  "/society schedule-plan"
] as const;

const PATH_ARGUMENT_SLASH_COMMANDS = new Set([
  "/add",
  "/mention",
  "/read-only",
  "/readonly",
  "/load",
  "/import",
  "/sandbox-add-read-dir",
  "/add-dir",
  "/save",
  "/export"
]);

export interface ChatCompletionPathEntry {
  readonly name: string;
  readonly kind: "file" | "directory";
}

export type ChatCompletionListFiles = (path: string) => Promise<readonly string[]>;
export type ChatCompletionListPathEntries = (path: string) => Promise<readonly ChatCompletionPathEntry[]>;

export interface ChatCompletionSourceInput {
  readonly commandNames: readonly string[];
  readonly listFiles?: ChatCompletionListFiles;
  readonly listPathEntries?: ChatCompletionListPathEntries;
  readonly maxPathCandidates?: number;
  /**
   * Bare `@skill` mention tokens for the LIVE (signed + verified) skills — already sanitized to the
   * slash-safe token form (no leading `@`/`/`). When present, an `@`-mention dropdown offers matching
   * skills alongside file paths, so a skill activates by name from the composer. Omitted ⇒ no skill
   * mentions (byte-identical with the prior file-only behavior).
   */
  readonly skillMentionNames?: readonly string[];
}

export function createChatCompletionSource(input: ChatCompletionSourceInput): ChatCompletionSource {
  const commands = [...new Set(input.commandNames)].sort();
  const maxPathCandidates = normalizeCandidateLimit(input.maxPathCandidates);
  return async (line: string): Promise<ChatCompletionResult> => {
    if (line.startsWith("/")) {
      const slash = completeSlashCommand(line, commands);
      if (slash[0].length > 0) {
        return slash;
      }
      if (input.listPathEntries !== undefined) {
        return completeSlashPathArgumentFromEntries(line, commands, input.listPathEntries, maxPathCandidates);
      }
      if (input.listFiles !== undefined) {
        return completeSlashPathArgument(line, commands, input.listFiles, maxPathCandidates);
      }
      return slash;
    }
    let fileResult: ChatCompletionResult;
    if (input.listPathEntries !== undefined) {
      fileResult = await completeMentionPathFromEntries(line, input.listPathEntries, maxPathCandidates);
    } else if (input.listFiles !== undefined) {
      fileResult = await completeMentionPath(line, input.listFiles, maxPathCandidates);
    } else {
      fileResult = [[], line];
    }
    if (input.skillMentionNames === undefined || input.skillMentionNames.length === 0) {
      return fileResult;
    }
    const skillResult = completeSkillMentions(line, input.skillMentionNames);
    const merged = uniqueCompletionCandidates([...skillResult[0], ...fileResult[0]]);
    return merged.length > 0 ? [merged, skillResult[1]] : fileResult;
  };
}

/**
 * Candidate `@skill` completions for the active mention token. Skills are offered only for a plain
 * one-segment token (no `/` path separator, no `:line-range` suffix — those are unambiguously file
 * mentions). Prefix-matches the sanitized skill tokens; returns `@token` candidates and the mention
 * token to replace. Pure — the caller merges these with file-path candidates.
 */
export function completeSkillMentions(input: string, skillMentionNames: readonly string[]): ChatCompletionResult {
  const mention = activeMentionToken(input);
  if (mention === undefined) {
    return [[], input];
  }
  if (!mention.completable || mention.lineRangeSuffix.length > 0 || mention.path.includes("/")) {
    return [[], mention.token];
  }
  const base = mention.path.toLowerCase();
  const hits = uniqueCompletionCandidates(
    skillMentionNames
      .filter((name) => name.length > 0 && name.toLowerCase().startsWith(base))
      .sort((left, right) => left.localeCompare(right))
      .map((name) => `@${name}`)
  );
  return [hits, mention.token];
}

export function completeSlashCommand(input: string, commandNames: readonly string[]): ChatCompletionResult {
  if (!input.startsWith("/")) {
    return [[], input];
  }
  const hits = uniqueCompletionCandidates([
    ...commandNames.filter((name) => name.startsWith(input)),
    ...completeBridgeSlashCommand(input, commandNames)
  ]);
  return [hits.length > 0 ? hits : [], input];
}

function completeBridgeSlashCommand(input: string, commandNames: readonly string[]): readonly string[] {
  const availableCommands = new Set(commandNames);
  const slashInput = parseSlashCompletionInput(input);
  if (slashInput === undefined || slashInput.tokens.length === 0) {
    return [];
  }
  const parent = slashInput.tokens[0]!;
  if (!availableCommands.has(parent)) {
    return [];
  }
  if (slashInput.tokens.length === 1 && !slashInput.trailingSpace) {
    return [];
  }
  const candidateTokens = BRIDGE_SLASH_COMMAND_COMPLETIONS
    .map((candidate) => candidate.split(" "))
    .filter((candidate) => candidate[0] === parent);
  const hits = new Set<string>();
  if (slashInput.trailingSpace) {
    for (const candidate of candidateTokens) {
      if (slashInput.tokens.every((token, index) => candidate[index] === token)) {
        const next = candidate.slice(0, slashInput.tokens.length + 1).join(" ");
        if (next.length > input.trim().length) {
          hits.add(next);
        }
      }
    }
    return [...hits];
  }
  const partialIndex = slashInput.tokens.length - 1;
  const prefix = slashInput.tokens.slice(0, partialIndex);
  const partial = slashInput.tokens[partialIndex]!;
  for (const candidate of candidateTokens) {
    if (!prefix.every((token, index) => candidate[index] === token)) {
      continue;
    }
    const candidateToken = candidate[partialIndex];
    if (candidateToken !== undefined && candidateToken.startsWith(partial)) {
      hits.add(candidate.slice(0, partialIndex + 1).join(" "));
    }
  }
  return [...hits];
}

function parseSlashCompletionInput(input: string): {
  readonly tokens: readonly string[];
  readonly trailingSpace: boolean;
} | undefined {
  if (!input.startsWith("/")) {
    return undefined;
  }
  const normalized = input.replace(/\s+/g, " ");
  return {
    tokens: normalized.trim().split(" ").filter((token) => token.length > 0),
    trailingSpace: /\s$/.test(input)
  };
}

function uniqueCompletionCandidates(candidates: readonly string[]): string[] {
  return [...new Set(candidates)];
}

async function completeSlashPathArgument(
  input: string,
  commandNames: readonly string[],
  listFiles: ChatCompletionListFiles,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const arg = activeSlashPathArgument(input, commandNames);
  if (arg === undefined) {
    return [[], input];
  }
  const target = splitMentionPath(arg.path);
  let entries: readonly string[];
  try {
    entries = await listFiles(target.dir);
  } catch {
    return [[], input];
  }

  const candidates: string[] = [];
  const limit = normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [candidates, input];
  }
  const sorted = [...entries]
    .filter((entry) => entry.length > 0 && entry.startsWith(target.base))
    .sort((left, right) => left.localeCompare(right));

  for (const entry of sorted) {
    const relPath = joinCompletionPath(target.dir, entry);
    const kind = await classifyCompletionEntry(relPath, listFiles);
    if (kind === "denied") {
      continue;
    }
    candidates.push(`${arg.prefix}${formatSlashPathCandidate(target.displayPrefix, entry, kind, arg.atPrefix)}`);
    if (candidates.length >= limit) {
      break;
    }
  }
  return [candidates, input];
}

async function completeSlashPathArgumentFromEntries(
  input: string,
  commandNames: readonly string[],
  listPathEntries: ChatCompletionListPathEntries,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const arg = activeSlashPathArgument(input, commandNames);
  if (arg === undefined) {
    return [[], input];
  }
  const target = splitMentionPath(arg.path);
  let entries: readonly ChatCompletionPathEntry[];
  try {
    entries = await listPathEntries(target.dir);
  } catch {
    return [[], input];
  }
  const limit = normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [[], input];
  }
  const candidates = entries
    .filter(isCompletionPathEntry)
    .filter((entry) => entry.name.length > 0 && entry.name.startsWith(target.base))
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, limit)
    .map((entry) => `${arg.prefix}${formatSlashPathCandidate(target.displayPrefix, entry.name, entry.kind, arg.atPrefix)}`);
  return [candidates, input];
}

function activeSlashPathArgument(
  input: string,
  commandNames: readonly string[]
): { readonly prefix: string; readonly path: string; readonly atPrefix: boolean } | undefined {
  const parsed = parseSlashCompletionInput(input);
  if (parsed === undefined || parsed.tokens.length === 0) {
    return undefined;
  }
  const command = parsed.tokens[0]!;
  if (!PATH_ARGUMENT_SLASH_COMMANDS.has(command) || !commandNames.includes(command)) {
    return undefined;
  }
  const restStart = input.indexOf(command) + command.length;
  const rest = input.slice(restStart);
  if (rest.length === 0) {
    return undefined;
  }
  const match = /(\S*)$/.exec(input);
  const rawToken = parsed.trailingSpace ? "" : match?.[1] ?? "";
  if (rawToken.startsWith("--")) {
    return undefined;
  }
  const atPrefix = command === "/mention" && rawToken.startsWith("@");
  const path = atPrefix ? rawToken.slice(1) : rawToken;
  const prefix = parsed.trailingSpace
    ? input
    : input.slice(0, input.length - rawToken.length);
  return { prefix, path, atPrefix };
}

function formatSlashPathCandidate(
  displayPrefix: string,
  entry: string,
  kind: "file" | "directory",
  atPrefix: boolean
): string {
  const candidate = `${displayPrefix}${entry}${kind === "directory" ? "/" : ""}`;
  return atPrefix ? `@${candidate}` : candidate;
}

export async function completeMentionPath(
  input: string,
  listFiles: ChatCompletionListFiles,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const mention = activeMentionToken(input);
  if (mention === undefined) {
    return [[], input];
  }
  if (!mention.completable) {
    return [[], mention.token];
  }
  const target = splitMentionPath(mention.path);
  let entries: readonly string[];
  try {
    entries = await listFiles(target.dir);
  } catch {
    return [[], mention.token];
  }

  const candidates: string[] = [];
  const limit = normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [candidates, mention.token];
  }
  const sorted = [...entries]
    .filter((entry) => entry.length > 0 && entry.startsWith(target.base))
    .sort((left, right) => left.localeCompare(right));

  for (const entry of sorted) {
    const relPath = joinCompletionPath(target.dir, entry);
    const kind = await classifyCompletionEntry(relPath, listFiles);
    if (kind === "denied" || (mention.lineRangeSuffix.length > 0 && kind === "directory")) {
      continue;
    }
    candidates.push(formatMentionCandidate(target.displayPrefix, entry, kind, mention.lineRangeSuffix));
    if (candidates.length >= limit) {
      break;
    }
  }
  return [candidates, mention.token];
}

export async function completeMentionPathFromEntries(
  input: string,
  listPathEntries: ChatCompletionListPathEntries,
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): Promise<ChatCompletionResult> {
  const mention = activeMentionToken(input);
  if (mention === undefined) {
    return [[], input];
  }
  if (!mention.completable) {
    return [[], mention.token];
  }
  const target = splitMentionPath(mention.path);
  let entries: readonly ChatCompletionPathEntry[];
  try {
    entries = await listPathEntries(target.dir);
  } catch {
    return [[], mention.token];
  }
  return completeMentionPathEntries(mention, entries, maxCandidates);
}

export function completeMentionPathEntries(
  mention: ActiveMentionToken,
  entries: readonly ChatCompletionPathEntry[],
  maxCandidates = DEFAULT_MAX_PATH_CANDIDATES
): ChatCompletionResult {
  if (!mention.completable) {
    return [[], mention.token];
  }
  const target = splitMentionPath(mention.path);
  const limit = normalizeCandidateLimit(maxCandidates);
  if (limit === 0) {
    return [[], mention.token];
  }
  const candidates = entries
    .filter(isCompletionPathEntry)
    .filter((entry) => entry.name.length > 0 && entry.name.startsWith(target.base))
    .filter((entry) => mention.lineRangeSuffix.length === 0 || entry.kind !== "directory")
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, limit)
    .map((entry) => formatMentionCandidate(target.displayPrefix, entry.name, entry.kind, mention.lineRangeSuffix));
  return [candidates, mention.token];
}

/**
 * List a directory's entries classified as file/directory for the `@`-mention dropdown (I4). Reuses the
 * sandbox-governed `listFiles` plus the SAME file/dir/denied classification as line-based completion, so the
 * picker can never surface a path the sandbox would refuse (denied entries are dropped). A throw from the
 * directory listing itself (denied / missing dir) propagates — the caller catches it and shows no menu. The
 * raw entry count is bounded by `MENTION_DIR_ENTRY_PROBE_LIMIT`; the composer fetches once per directory and
 * the pure `completeMentionPathEntries` filters by the typed prefix in-memory afterward.
 */
export async function listMentionPathEntries(
  dir: string,
  listFiles: ChatCompletionListFiles,
  maxEntries = MENTION_DIR_ENTRY_PROBE_LIMIT
): Promise<readonly ChatCompletionPathEntry[]> {
  const names = await listFiles(dir);
  const limit = Math.max(0, maxEntries);
  const out: ChatCompletionPathEntry[] = [];
  const sorted = [...names].filter((name) => name.length > 0).sort((left, right) => left.localeCompare(right));
  // Each entry is classified by probing it through the SAME sandbox `listFiles` (that probe is also
  // what drops denied paths, so it stays). The probes used to run one after another — up to a
  // thousand sequential directory reads before the dropdown could appear at the repo root or in
  // `node_modules/`. They now run in bounded batches, in order, stopping once the limit is filled.
  for (let at = 0; at < sorted.length && out.length < limit; at += MENTION_CLASSIFY_CONCURRENCY) {
    const batch = sorted.slice(at, at + MENTION_CLASSIFY_CONCURRENCY);
    const kinds = await Promise.all(batch.map((name) => classifyCompletionEntry(joinCompletionPath(dir, name), listFiles)));
    for (let index = 0; index < batch.length && out.length < limit; index += 1) {
      const kind = kinds[index];
      if (kind === undefined || kind === "denied") {
        continue;
      }
      out.push({ name: batch[index]!, kind });
    }
  }
  return out;
}

export interface ActiveMentionToken {
  readonly token: string;
  readonly path: string;
  readonly lineRangeSuffix: string;
  readonly completable: boolean;
}

export function activeMentionToken(input: string): ActiveMentionToken | undefined {
  const match = /(?:^|\s)(@[^\s@]*)$/.exec(input);
  const token = match?.[1];
  if (token === undefined) {
    return undefined;
  }
  const rawPath = token.slice(1).replace(/\\/g, "/");
  const lineRange = splitLineRangeSuffix(rawPath);
  if (lineRange !== undefined) {
    return {
      token,
      path: lineRange.path,
      lineRangeSuffix: lineRange.suffix,
      completable: true
    };
  }
  return {
    token,
    path: rawPath,
    lineRangeSuffix: "",
    completable: !rawPath.includes(":")
  };
}

export function splitMentionPath(rawPath: string): {
  readonly dir: string;
  readonly base: string;
  readonly displayPrefix: string;
} {
  const normalized = rawPath.replace(/\\/g, "/");
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex < 0) {
    return { dir: ".", base: normalized, displayPrefix: "" };
  }
  const dirPrefix = normalized.slice(0, slashIndex);
  const displayPrefix = normalized.slice(0, slashIndex + 1);
  return {
    dir: dirPrefix.length > 0 ? dirPrefix : ".",
    base: normalized.slice(slashIndex + 1),
    displayPrefix
  };
}

async function classifyCompletionEntry(
  relPath: string,
  listFiles: ChatCompletionListFiles
): Promise<"file" | "directory" | "denied"> {
  try {
    await listFiles(relPath);
    return "directory";
  } catch (error) {
    return isSandboxDenied(error) ? "denied" : "file";
  }
}

function joinCompletionPath(dir: string, entry: string): string {
  return dir === "." || dir.length === 0 ? entry : `${dir}/${entry}`;
}

function splitLineRangeSuffix(rawPath: string): { readonly path: string; readonly suffix: string } | undefined {
  const match = /^(.*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)$/i.exec(rawPath);
  if (match === null) {
    return undefined;
  }
  const pathPart = match[1] ?? "";
  const start = Number(match[2] ?? match[4]);
  const end = Number(match[3] ?? match[5] ?? start);
  if (pathPart.length === 0 || start < 1 || end < start) {
    return undefined;
  }
  return { path: pathPart, suffix: rawPath.slice(pathPart.length) };
}

function isCompletionPathEntry(entry: ChatCompletionPathEntry): boolean {
  return (entry.kind === "file" || entry.kind === "directory") && entry.name.length > 0;
}

function formatMentionCandidate(
  displayPrefix: string,
  entry: string,
  kind: "file" | "directory",
  lineRangeSuffix: string
): string {
  return `@${displayPrefix}${entry}${kind === "directory" ? "/" : ""}${lineRangeSuffix}`;
}

function normalizeCandidateLimit(maxCandidates: number | undefined): number {
  if (maxCandidates === undefined) {
    return DEFAULT_MAX_PATH_CANDIDATES;
  }
  if (!Number.isFinite(maxCandidates)) {
    return DEFAULT_MAX_PATH_CANDIDATES;
  }
  return Math.min(ABSOLUTE_MAX_PATH_CANDIDATES, Math.max(0, Math.floor(maxCandidates)));
}

function isSandboxDenied(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error);
  return /\b(anti-leak|forbidden|denied|not allowed|outside sandbox|outside root|permission)\b/i.test(detail) &&
    !/\b(ENOTDIR|not a directory|EISDIR)\b/i.test(detail);
}
