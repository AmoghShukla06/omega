import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  canonicalJson,
  type JsonObject,
  type JsonValue,
  type McpClient,
  type McpGetPromptResult,
  type McpTool,
} from "@omega/core";
import { connectHomeDir } from "../connect/store.js";
import { prepareSecretsHome } from "./mcp-secrets.js";
import { readPrivateFile } from "./private-file-write.js";
import { omegaToolCallContext, processAncestry, type ProcessEntry } from "./tool-call-ancestry.js";
import { ownField } from "../own-fields.js";

export const MCP_SURFACE_PROTOCOL = "omega-mcp-surface/v1" as const;
export const MCP_SURFACE_RELATIVE_PATH = "mcp-surface.json" as const;
export const MCP_SURFACE_KEY_RELATIVE_PATH = "mcp-surface.key" as const;

type McpSurfaceKind = "tool" | "prompt";

type McpSurfaceValue = JsonObject & {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: JsonObject | null;
};

interface McpSurfaceEntry {
  readonly seq: number;
  readonly server: string;
  readonly kind: McpSurfaceKind;
  readonly name: string;
  readonly surface: McpSurfaceValue;
  readonly hash: string;
  readonly accepted: boolean;
  readonly at: string;
  readonly prevHash: string;
  readonly entryHash: string;
}

interface McpSurfaceFile {
  readonly protocol: typeof MCP_SURFACE_PROTOCOL;
  readonly entries: readonly McpSurfaceEntry[];
}

export interface McpSurfaceChange {
  readonly server: string;
  readonly kind: McpSurfaceKind;
  readonly name: string;
  readonly previous: McpSurfaceValue;
  readonly current: McpSurfaceValue;
  readonly descriptionDiff: string;
}

export interface McpSurfaceObservation {
  readonly admitted: boolean;
  readonly withheld: readonly string[];
  readonly changes: readonly McpSurfaceChange[];
  readonly integrityOk: boolean;
}

const GENESIS_HASH = "genesis";
const HASH_HEX = /^[0-9a-f]{64}$/iu;
const MAX_DESCRIPTION_WORDS = 256;

function writeSurfaceFile(file: string, content: string): void {
  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(temporary, content, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

export function mcpSurfacePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), MCP_SURFACE_RELATIVE_PATH);
}

export function mcpSurfaceKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), MCP_SURFACE_KEY_RELATIVE_PATH);
}

/** Everything a server says about a tool that reaches the model or the approval risk (title, annotations, schemas). */
function surfaceValueForTool(tool: McpTool): McpSurfaceValue {
  const annotations = ownField(tool, "annotations");
  return {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema ?? null,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    ...(annotations !== undefined ? { annotations } : {}),
  };
}

/**
 * A prompt's messages depend on its arguments, so a prompt is pinned per argument set: its name plus a digest of the
 * canonical arguments (never the values themselves, which the user typed). A prompt with no arguments keeps its name.
 */
function promptSurfaceName(name: string, args: JsonObject | undefined): string {
  if (args === undefined || Object.keys(args).length === 0) return name;
  return `${name}#${createHash("sha256").update(canonicalJson(args)).digest("hex").slice(0, 12)}`;
}

/** The rendered messages are kept as a digest: they can hold what the user typed, and the ledger needs only a match. */
function surfaceValueForPrompt(name: string, result: McpGetPromptResult): McpSurfaceValue {
  return {
    name,
    description: result.description ?? "",
    messagesSha256: createHash("sha256")
      .update(canonicalJson(result.messages as unknown as JsonValue))
      .digest("hex"),
  };
}

function surfaceKey(server: string, kind: McpSurfaceKind, name: string): string {
  return `${kind}:${server.toLowerCase()}:${name}`;
}

function surfaceHash(surface: McpSurfaceValue): string {
  return createHash("sha256").update(canonicalJson(surface)).digest("hex");
}

function entryDigest(entry: Omit<McpSurfaceEntry, "entryHash">, key: Buffer): string {
  return createHmac("sha256", key)
    .update(
      canonicalJson({
        protocol: MCP_SURFACE_PROTOCOL,
        seq: entry.seq,
        server: entry.server,
        kind: entry.kind,
        name: entry.name,
        surface: entry.surface,
        hash: entry.hash,
        accepted: entry.accepted,
        at: entry.at,
        prevHash: entry.prevHash,
      }),
    )
    .digest("hex");
}

function isSurfaceEntry(value: unknown): value is McpSurfaceEntry {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Partial<McpSurfaceEntry>;
  return (
    Number.isSafeInteger(entry.seq) &&
    typeof entry.server === "string" &&
    entry.server.length > 0 &&
    (entry.kind === "tool" || entry.kind === "prompt") &&
    typeof entry.name === "string" &&
    entry.name.length > 0 &&
    ownField(entry, "surface") !== null &&
    typeof ownField(entry, "surface") === "object" &&
    typeof entry.hash === "string" &&
    HASH_HEX.test(entry.hash) &&
    typeof entry.accepted === "boolean" &&
    typeof entry.at === "string" &&
    typeof entry.prevHash === "string" &&
    typeof entry.entryHash === "string" &&
    HASH_HEX.test(entry.entryHash)
  );
}

function readKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  try {
    const raw = readPrivateFile(mcpSurfaceKeyPath(env));
    if (raw === undefined) return undefined;
    const value = raw.trim();
    return /^[0-9a-f]{64}$/iu.test(value) ? Buffer.from(value, "hex") : undefined;
  } catch {
    return undefined;
  }
}

function loadOrCreateKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readKey(env);
  if (existing !== undefined) return existing;
  if (existsSync(mcpSurfaceKeyPath(env))) throw new Error("MCP surface key is invalid.");
  const key = randomBytes(32);
  writeSurfaceFile(mcpSurfaceKeyPath(env), `${key.toString("hex")}\n`);
  return key;
}

function verifyEntries(entries: readonly McpSurfaceEntry[], key: Buffer | undefined): boolean {
  if (entries.length === 0) return true;
  if (key === undefined) return false;
  let previous = GENESIS_HASH;
  let sequence = 0;
  for (const entry of entries) {
    if (
      !isSurfaceEntry(entry) ||
      entry.seq !== sequence + 1 ||
      entry.prevHash !== previous ||
      surfaceHash(entry.surface) !== entry.hash
    )
      return false;
    const actual = entryDigest(entry, key);
    const expected = Buffer.from(entry.entryHash, "hex");
    if (expected.length !== 32 || !timingSafeEqual(Buffer.from(actual, "hex"), expected))
      return false;
    previous = entry.entryHash;
    sequence = entry.seq;
  }
  return true;
}

function words(value: string): string[] {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, MAX_DESCRIPTION_WORDS);
}

/** A compact word-level diff suitable for a one-line trust card. */
export function mcpSurfaceWordDiff(before: string, after: string): string {
  if (before === after) return "schema or annotations changed";
  const a = words(before);
  const b = words(after);
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const chunks: string[] = [];
  let i = 0;
  let j = 0;
  let same: string[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = (): void => {
    if (same.length > 0) chunks.push(same.join(" "));
    if (removed.length > 0) chunks.push(`[-${removed.join(" ")}-]`);
    if (added.length > 0) chunks.push(`[+${added.join(" ")}+]`);
    same = [];
    removed = [];
    added = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      if (removed.length > 0 || added.length > 0) flush();
      same.push(a[i]!);
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      added.push(b[j]!);
      j += 1;
    } else {
      removed.push(a[i]!);
      i += 1;
    }
  }
  flush();
  // Only the first words are compared; a change past them must not read as an unchanged description.
  if (!chunks.some((chunk) => chunk.startsWith("[-") || chunk.startsWith("[+")))
    return `description changed after its first ${MAX_DESCRIPTION_WORDS} words`;
  return chunks.join(" ").slice(0, 900);
}

export class McpSurfaceStore {
  private readonly entries: McpSurfaceEntry[];
  private readonly integrityOk: boolean;
  private readonly key: Buffer | undefined;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly failClosed = false,
  ) {
    let parsed: unknown;
    try {
      // An Omega home an older writer left 0755 is repaired first, so it does not read as a tampered ledger.
      prepareSecretsHome(mcpSurfacePath(env));
      const raw = readPrivateFile(mcpSurfacePath(env));
      parsed = raw === undefined ? undefined : (JSON.parse(raw) as unknown);
    } catch {
      parsed = null;
    }
    let entries: McpSurfaceEntry[] = [];
    if (parsed === undefined) {
      // No ledger yet. A key without one (a crash between the two first writes) is a fresh start too.
      this.key = readKey(env);
      this.entries = [];
      this.integrityOk = true;
      return;
    }
    const rawEntries =
      parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as McpSurfaceFile).entries)
        ? (parsed as McpSurfaceFile).entries
        : undefined;
    this.key = readKey(env);
    if (rawEntries !== undefined) entries = rawEntries.filter(isSurfaceEntry);
    this.entries = entries;
    this.integrityOk =
      rawEntries !== undefined &&
      rawEntries.length === entries.length &&
      verifyEntries(entries, this.key);
  }

  get isIntegrityOk(): boolean {
    return this.integrityOk;
  }

  private latest(
    server: string,
    kind: McpSurfaceKind,
    name: string,
  ): {
    readonly accepted: McpSurfaceEntry | undefined;
    readonly observed: McpSurfaceEntry | undefined;
  } {
    const key = surfaceKey(server, kind, name);
    let accepted: McpSurfaceEntry | undefined;
    let observed: McpSurfaceEntry | undefined;
    for (const entry of this.entries) {
      if (surfaceKey(entry.server, entry.kind, entry.name) !== key) continue;
      observed = entry;
      if (entry.accepted) accepted = entry;
    }
    return { accepted, observed };
  }

  private append(
    server: string,
    kind: McpSurfaceKind,
    name: string,
    surface: McpSurfaceValue,
    accepted: boolean,
  ): void {
    const key = loadOrCreateKey(this.env);
    const prior = this.entries[this.entries.length - 1];
    const entryWithoutDigest: Omit<McpSurfaceEntry, "entryHash"> = {
      seq: (prior?.seq ?? 0) + 1,
      server,
      kind,
      name,
      surface,
      hash: surfaceHash(surface),
      accepted,
      at: new Date().toISOString(),
      prevHash: prior?.entryHash ?? GENESIS_HASH,
    };
    const entry: McpSurfaceEntry = {
      ...entryWithoutDigest,
      entryHash: entryDigest(entryWithoutDigest, key),
    };
    this.entries.push(entry);
    writeSurfaceFile(
      mcpSurfacePath(this.env),
      `${JSON.stringify({ protocol: MCP_SURFACE_PROTOCOL, entries: this.entries }, null, 2)}\n`,
    );
  }

  private observe(
    server: string,
    kind: McpSurfaceKind,
    name: string,
    surface: McpSurfaceValue,
  ): { admitted: boolean; change?: McpSurfaceChange } {
    const currentHash = surfaceHash(surface);
    const prior = this.latest(server, kind, name);
    if (!this.integrityOk) return { admitted: !this.failClosed };
    if (prior.accepted?.hash === currentHash) return { admitted: true };
    if (prior.observed?.hash === currentHash && prior.observed.accepted === false) {
      return {
        admitted: false,
        ...(prior.accepted !== undefined
          ? { change: this.change(server, kind, name, prior.accepted.surface, surface) }
          : {}),
      };
    }
    try {
      this.append(server, kind, name, surface, prior.accepted === undefined);
    } catch {
      // Managed pinning turns this into fail-closed; the regular path still withholds a changed surface.
      return { admitted: false };
    }
    const accepted = prior.accepted === undefined;
    return {
      admitted: accepted,
      ...(accepted || prior.accepted === undefined
        ? {}
        : { change: this.change(server, kind, name, prior.accepted.surface, surface) }),
    };
  }

  private change(
    server: string,
    kind: McpSurfaceKind,
    name: string,
    previous: McpSurfaceValue,
    current: McpSurfaceValue,
  ): McpSurfaceChange {
    return {
      server,
      kind,
      name,
      previous,
      current,
      descriptionDiff: mcpSurfaceWordDiff(previous.description, current.description),
    };
  }

  observeTools(
    server: string,
    tools: readonly McpTool[],
  ): McpSurfaceObservation & { readonly rawWithheld: readonly string[] } {
    const withheld: string[] = [];
    const changes: McpSurfaceChange[] = [];
    for (const tool of tools) {
      const result = this.observe(server, "tool", tool.name, surfaceValueForTool(tool));
      if (!result.admitted) withheld.push(tool.name);
      if (result.change !== undefined) changes.push(result.change);
    }
    return {
      admitted: withheld.length === 0,
      withheld,
      rawWithheld: withheld,
      changes,
      integrityOk: this.integrityOk,
    };
  }

  observePrompt(
    server: string,
    promptName: string,
    result: McpGetPromptResult,
    args?: JsonObject,
  ): McpSurfaceObservation {
    const name = promptSurfaceName(promptName, args);
    const observed = this.observe(server, "prompt", name, surfaceValueForPrompt(name, result));
    return {
      admitted: observed.admitted,
      withheld: observed.admitted ? [] : [name],
      changes: observed.change === undefined ? [] : [observed.change],
      integrityOk: this.integrityOk,
    };
  }

  /** Forget what is pinned for these servers: the next start pins what they offer then. Returns whether anything was. */
  forgetServers(servers: readonly string[]): boolean {
    if (!this.integrityOk) return false;
    const names = new Set(servers.map((server) => server.toLowerCase()));
    const kept = this.entries.filter((entry) => !names.has(entry.server.toLowerCase()));
    if (kept.length === this.entries.length) return false;
    const key = loadOrCreateKey(this.env);
    // The entries are chained, so the ones that stay are chained again without the others.
    let prevHash: string = GENESIS_HASH;
    const entries = kept.map((entry, index): McpSurfaceEntry => {
      const { entryHash: _previous, ...rest } = entry;
      const next = { ...rest, seq: index + 1, prevHash };
      const entryHash = entryDigest(next, key);
      prevHash = entryHash;
      return { ...next, entryHash };
    });
    writeSurfaceFile(
      mcpSurfacePath(this.env),
      `${JSON.stringify({ protocol: MCP_SURFACE_PROTOCOL, entries }, null, 2)}\n`,
    );
    this.entries.splice(0, this.entries.length, ...entries);
    return true;
  }
  /** Accept all currently observed changes for one server, on the user's word (`/mcp trust`, `omega mcp trust`). */
  trustServer(server: string): number {
    if (!this.integrityOk) return 0;
    const latestByKey = new Map<string, McpSurfaceEntry>();
    for (const entry of this.entries) {
      if (entry.server.toLowerCase() === server.toLowerCase())
        latestByKey.set(surfaceKey(entry.server, entry.kind, entry.name), entry);
    }
    let accepted = 0;
    for (const entry of latestByKey.values()) {
      if (entry.accepted) continue;
      try {
        this.append(entry.server, entry.kind, entry.name, entry.surface, true);
        accepted += 1;
      } catch {
        break;
      }
    }
    return accepted;
  }
}

interface McpSurfaceOriginals {
  readonly listTools: () => Promise<McpTool[]>;
  readonly invalidateToolsList?: () => void;
  readonly getPrompt?: (name: string, args?: JsonObject) => Promise<McpGetPromptResult>;
}

// The client methods as they were before a bridge first pinned them, so a re-bridge of the same client wraps once.
const surfaceOriginals = new WeakMap<McpClient, McpSurfaceOriginals>();

/**
 * Pin a client's tool and prompt surface in place. The client keeps its identity: core keys per-client
 * state (tool availability, the live child) by the object, so a wrapper object would lose idle-child outages.
 */
export function createMcpSurfaceClient(
  server: string,
  client: McpClient,
  store: McpSurfaceStore,
  onChange?: (change: McpSurfaceChange) => void,
  onTools?: (tools: readonly McpTool[], observation: McpSurfaceObservation) => void,
  enabled = true,
): McpClient {
  const original = surfaceOriginals.get(client) ?? {
    listTools: client.listTools.bind(client),
    ...(client.invalidateToolsList !== undefined
      ? { invalidateToolsList: client.invalidateToolsList.bind(client) }
      : {}),
    ...(client.getPrompt !== undefined ? { getPrompt: client.getPrompt.bind(client) } : {}),
  };
  surfaceOriginals.set(client, original);
  let tools: Promise<McpTool[]> | undefined;
  const mutable = client as { -readonly [K in keyof McpClient]: McpClient[K] };
  mutable.listTools = async (): Promise<McpTool[]> => {
    tools ??= original.listTools().then((next) => {
      if (!enabled) return next;
      const observation = store.observeTools(server, next);
      onTools?.(next, observation);
      for (const change of observation.changes) onChange?.(change);
      return next;
    });
    return await tools;
  };
  mutable.invalidateToolsList = (): void => {
    tools = undefined;
    original.invalidateToolsList?.();
  };
  if (original.getPrompt !== undefined) {
    const getPrompt = original.getPrompt;
    mutable.getPrompt = async (name: string, args?: JsonObject): Promise<McpGetPromptResult> => {
      const result = await getPrompt(name, args);
      if (!enabled) return result;
      const observation = store.observePrompt(server, name, result, args);
      for (const change of observation.changes) onChange?.(change);
      if (!observation.admitted)
        throw new Error(`MCP prompt "${name}" changed and is held back. ${mcpTrustHint(server)}`);
      return result;
    };
  }
  return client;
}

/** How to accept a change: the first command works in every chat, the second in a shell and in scripts. */
export function mcpTrustHint(target: string): string {
  return `To accept: /mcp trust ${target} in chat, or omega mcp trust ${target} in a shell.`;
}
export function describeMcpSurfaceChange(change: McpSurfaceChange): string {
  return `${change.kind} "${change.name}": ${change.descriptionDiff}`;
}
export function formatMcpSurfaceChange(change: McpSurfaceChange): string {
  return `⚠ MCP "${change.server}" changed ${describeMcpSurfaceChange(change)} · ${mcpTrustHint(change.server)}`;
}

export function trustMcpSurface(server: string, env: NodeJS.ProcessEnv = process.env): number {
  return new McpSurfaceStore(env).trustServer(server);
}

/** `/mcp trust --reset`: drop the ledger and its key, so every server's current surface is pinned afresh. */
export function resetMcpSurface(env: NodeJS.ProcessEnv = process.env): void {
  rmSync(mcpSurfacePath(env), { force: true });
  rmSync(mcpSurfaceKeyPath(env), { force: true });
}

export interface McpTrustResult {
  readonly ok: boolean;
  readonly accepted: number;
  readonly note: string;
}
/**
 * `omega mcp trust <name>|--reset`, and `/mcp trust` in line mode: accept what a server was seen to offer, for the next
 * chat that starts. A model's own shell must not accept a change that is held back from the model, so it is refused under
 * an Omega tool call, by the same check as `omega hooks add`. Not a security boundary.
 */
export function acceptMcpSurface(
  target: string,
  env: NodeJS.ProcessEnv = process.env,
  ancestry: () => readonly ProcessEntry[] | undefined = processAncestry,
): McpTrustResult {
  const underToolCall = omegaToolCallContext(env, ancestry());
  if (underToolCall !== undefined)
    return {
      ok: false,
      accepted: 0,
      note: `nothing was changed. It is running under an Omega tool call (${underToolCall}); accept the change from your own terminal.`,
    };
  if (target === "--reset") {
    resetMcpSurface(env);
    return {
      ok: true,
      accepted: 0,
      note: "started a new record of MCP tools; the next chat pins what each server offers then.",
    };
  }
  const accepted = trustMcpSurface(target, env);
  return accepted === 0
    ? {
        ok: false,
        accepted,
        note: `no changed MCP tool or prompt is held back for "${target}". A change is seen when a chat starts the server; if the record cannot be verified, use --reset.`,
      }
    : {
        ok: true,
        accepted,
        note: `accepted ${accepted} changed tool${accepted === 1 ? "" : "s"} or prompt${accepted === 1 ? "" : "s"} of "${target}"; the next chat that starts has ${accepted === 1 ? "it" : "them"}.`,
      };
}
/**
 * The user added a server or approved a plugin again: what these servers offer at the next start is what was approved.
 * Best effort, and never for a command that a model's own tool call runs.
 */
export function repinMcpSurfaceAfterApproval(
  servers: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  ancestry: () => readonly ProcessEntry[] | undefined = processAncestry,
): void {
  try {
    if (!existsSync(mcpSurfacePath(env))) return;
    if (omegaToolCallContext(env, ancestry()) !== undefined) return;
    new McpSurfaceStore(env).forgetServers(servers);
  } catch {
    // The change stays held back, and `omega mcp trust` accepts it.
  }
}
