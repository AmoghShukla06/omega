/**
 * `omega store namespaces|get|search`: read a server's keyed store (packages/agent-server/src/serve/memory-store.ts), as the
 * SDK's `client.store.listNamespaces` and `getItem` do. `namespaces` sends one POST /studio/v1/store/namespaces (a
 * listing that changes nothing); `get` sends one GET /studio/v1/store/items with the namespace as JSON and the key,
 * and never `refresh_ttl`, so reading an item does not restart its TTL. `search` sends one POST /studio/v1/store/items/search
 * (a read that changes nothing, and never `refresh_ttl` either). Every option is checked against the server's
 * limits before any token read or request; nothing is retried.
 */
import { InvalidResponseError, RemoteError, RemoteStatusError, studioReadCommand, UsageError, wholeOption, type StudioReadCommand, type StudioReadContext, type StudioReadIo } from "./studio-read-remote.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";

const CONNECTION = "[--server <url> --token-file <path>]";
export const STORE_COMMAND_USAGE = [
  `omega store namespaces [--prefix <json array>] [--suffix <json array>] [--max-depth <n>] [--limit <n>] [--offset <n>] [--json] ${CONNECTION}`,
  `omega store get <key> --namespace <json array> [--json] ${CONNECTION}`,
  `omega store put <key> --namespace <json array> --value <json object> [--ttl-seconds <n>] [--json] ${CONNECTION}`,
  `omega store delete <key> --namespace <json array> [--json] ${CONNECTION}`,
  `omega store search --namespace-prefix <json array> [--query <text>] [--filter <json object>] [--limit <n>] [--offset <n>] [--json] ${CONNECTION}`
];
// The server's limits (memory-store.ts): a namespace has up to 8 nonempty strings of at most 128 bytes, a key 1 to 256
// bytes, a listing 1 to 100 namespaces (default 100) cut to 1 to 8 parts (default 8), and a request URL 8192 bytes.
const MAX_PARTS = 8, MAX_PART_BYTES = 128, MAX_KEY_BYTES = 256, MAX_LIMIT = 100, MAX_URL_BYTES = 8192, MAX_VALUE_BYTES = 1_048_576, MAX_TTL_SECONDS = 31_536_000;
// A search takes a query of up to 2048 bytes (the server's limit) and a filter this CLI bounds at 4096 bytes of JSON; a page is 1 to 100 items (default 10).
const MAX_QUERY_BYTES = 2048, MAX_FILTER_BYTES = 4096, SEARCH_DEFAULT_LIMIT = 10, PREVIEW_CHARS = 80;
const ITEMS = "/store/items", SEARCH = "/store/items/search", NAMESPACES = "/store/namespaces";

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function namespaceOf(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_PARTS
    && value.every((part) => typeof part === "string" && part.length > 0 && Buffer.byteLength(part) <= MAX_PART_BYTES);
}
/** A JSON array of up to 8 nonempty strings of at most 128 bytes, or undefined when the option was not given. */
function namespaceOption(options: ReadonlyMap<string, string>, name: string): string[] | undefined {
  const raw = options.get(name);
  if (raw === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { value = undefined; }
  if (!namespaceOf(value)) {
    throw new UsageError(`${name} is a JSON array of up to ${MAX_PARTS} nonempty strings of at most ${MAX_PART_BYTES} bytes, such as '["users","u1"]'.`);
  }
  return value;
}
/**
 * One segment as a shell word: as written when it is plain, else single-quoted (a dot is the separator, so it is
 * quoted). A segment with a control, format or separator character is a $'...' word with every such character escaped,
 * so the line stays printable as it is and still names exactly this segment.
 */
function shellWord(part: string): string {
  if (regExpTest(/^[A-Za-z0-9_@%+=:,/-]+(?![\s\S])/, part)) return part;
  if (!regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, part)) return `'${regExpReplace(part, /'/g, "'\\''")}'`;
  const escaped = [...part].map((ch) => {
    if (ch === "\\" || ch === "'") return `\\${ch}`;
    if (!regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, ch)) return ch;
    const code = ch.codePointAt(0)!;
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : code <= 0xffff ? `\\u${code.toString(16).padStart(4, "0")}` : `\\U${code.toString(16).padStart(8, "0")}`;
  }).join("");
  return `$'${escaped}'`;
}
/** A JSON object of at most 4096 bytes, or undefined when the option was not given. */
function filterOption(options: ReadonlyMap<string, string>): Record<string, unknown> | undefined {
  const raw = options.get("--filter");
  if (raw === undefined) return undefined;
  let value: unknown;
  try { value = Buffer.byteLength(raw) <= MAX_FILTER_BYTES ? JSON.parse(raw) : undefined; } catch { value = undefined; }
  if (!object(value)) throw new UsageError(`--filter is a JSON object of at most ${MAX_FILTER_BYTES} bytes, such as '{"theme":"dark"}'.`);
  return value;
}
/** A JSON object value for `store put`, bounded to 1 MiB. */
function valueOption(options: ReadonlyMap<string, string>): Record<string, unknown> {
  const raw = options.get("--value");
  if (raw === undefined) throw new UsageError("omega store put needs --value <json object>, such as '{\"theme\":\"dark\"}'.");
  let value: unknown;
  try { value = Buffer.byteLength(raw) <= MAX_VALUE_BYTES ? JSON.parse(raw) : undefined; } catch { value = undefined; }
  if (!object(value)) throw new UsageError(`--value is a JSON object of at most ${MAX_VALUE_BYTES} bytes, such as '{"theme":"dark"}'.`);
  return value;
}
function ttlOption(options: ReadonlyMap<string, string>): number | undefined {
  if (!options.has("--ttl-seconds")) return undefined;
  return wholeOption(options, "--ttl-seconds", 1, 1, MAX_TTL_SECONDS, `--ttl-seconds is a whole number from 1 to ${MAX_TTL_SECONDS}.`);
}
function queryOption(options: ReadonlyMap<string, string>): string | undefined {
  const raw = options.get("--query");
  if (raw !== undefined && Buffer.byteLength(raw) > MAX_QUERY_BYTES) throw new UsageError(`--query is at most ${MAX_QUERY_BYTES} bytes.`);
  return raw;
}
function sameNamespace(left: unknown, right: readonly string[]): boolean {
  return Array.isArray(left) && left.length === right.length && left.every((part, index) => part === right[index]);
}
function invalid(path: string): InvalidResponseError {
  return new InvalidResponseError(`${path} returned an invalid response. Check that the URL is an Omega agent server with a store.`);
}

const SEARCH_MODES = ["list", "lexical", "semantic"];
function searchItemValid(item: unknown): boolean {
  if (!object(item) || !namespaceOf(field(item, "namespace")) || typeof field(item, "key") !== "string" || !object(field(item, "value"))) return false;
  const expiresAt = field(item, "expiresAt");
  if (expiresAt !== undefined && expiresAt !== null && !(typeof expiresAt === "number" && Number.isFinite(expiresAt))) return false;
  return ["created_at", "updated_at", "createdAt", "updatedAt"].every((name) => { const value = field(item, name); return value === undefined || value === null || typeof value === "string"; });
}
async function search(context: StudioReadContext): Promise<string> {
  const { options } = context;
  const body: Record<string, unknown> = { namespace_prefix: namespaceOption(options, "--namespace-prefix") };
  const query = queryOption(options), filter = filterOption(options);
  if (query !== undefined) body.query = query;
  if (filter !== undefined) body.filter = filter;
  for (const [option, name] of [["--limit", "limit"], ["--offset", "offset"]] as const) {
    if (options.has(option)) body[name] = wholeOption(options, option, 0, 0, Number.MAX_SAFE_INTEGER, "");
  }
  const limit = wholeOption(options, "--limit", SEARCH_DEFAULT_LIMIT, 1, MAX_LIMIT, "");
  const answer = await context.post(SEARCH, body);
  const items = field(answer, "items"), mode = field(answer, "mode");
  if (!Array.isArray(items) || items.length > limit || !items.every(searchItemValid) || (mode !== undefined && !SEARCH_MODES.includes(mode as string))) {
    throw invalid(`POST /studio/v1${SEARCH}`);
  }
  if (options.has("--json")) return context.json(answer);
  if (!items.length) return "(no items)\n";
  const rows = items.map((item) => {
    const updated = [field(item, "updated_at"), field(item, "updatedAt"), field(item, "created_at"), field(item, "createdAt")].find((value) => typeof value === "string");
    return [(field(item, "namespace") as string[]).map(shellWord).join(".") || "''", context.clip(field(item, "key") as string, 64),
      typeof updated === "string" ? context.clip(updated, 32) : "-", context.clip(JSON.stringify(field(item, "value")), PREVIEW_CHARS)];
  });
  const widths = [0, 1, 2].map((column) => Math.max(...["namespace", "key", "updated"].slice(column, column + 1).map((head) => head.length), ...rows.map((row) => row[column]!.length)));
  const format = (cells: readonly string[]) => cells.map((cell, column) => column === 3 ? cell : cell.padEnd(widths[column]!)).join("  ");
  return [["namespace", "key", "updated", "value"], ...rows].map((cells) => context.line(format(cells), { cut: false })).join("");
}

const command: StudioReadCommand = {
  family: "store",
  noun: "Store",
  env: { server: "OMEGA_STORE_SERVER", tokenFile: "OMEGA_STORE_TOKEN_FILE" },
  usage: STORE_COMMAND_USAGE,
  actions: {
    namespaces: { values: ["--prefix", "--suffix", "--max-depth", "--limit", "--offset"], switches: [] },
    get: { values: ["--namespace"], switches: [], arguments: 1 },
    put: { values: ["--namespace", "--value", "--ttl-seconds"], switches: [], arguments: 1 },
    delete: { values: ["--namespace"], switches: [], arguments: 1 },
    search: { values: ["--namespace-prefix", "--query", "--filter", "--limit", "--offset"], switches: [] }
  },
  check(action, options, args) {
    if (action === "namespaces") {
      namespaceOption(options, "--prefix"); namespaceOption(options, "--suffix");
      wholeOption(options, "--max-depth", MAX_PARTS, 1, MAX_PARTS, `--max-depth is a whole number from 1 to ${MAX_PARTS} (default ${MAX_PARTS}).`);
      wholeOption(options, "--limit", MAX_LIMIT, 1, MAX_LIMIT, `--limit is a whole number from 1 to ${MAX_LIMIT} (default ${MAX_LIMIT}).`);
      wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "--offset is a whole number, 0 or more (default 0).");
      return;
    }
    if (action === "search") {
      if (namespaceOption(options, "--namespace-prefix") === undefined) {
        throw new UsageError("omega store search needs --namespace-prefix <json array>, such as '[\"users\"]' ('[]' for every namespace).");
      }
      filterOption(options); queryOption(options);
      wholeOption(options, "--limit", SEARCH_DEFAULT_LIMIT, 1, MAX_LIMIT, `--limit is a whole number from 1 to ${MAX_LIMIT} (default ${SEARCH_DEFAULT_LIMIT}).`);
      wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "--offset is a whole number, 0 or more (default 0).");
      return;
    }
    const key = args[0]!;
    if (key.length === 0 || Buffer.byteLength(key) > MAX_KEY_BYTES) throw new UsageError(`The key is 1 to ${MAX_KEY_BYTES} bytes.`);
    const namespace = namespaceOption(options, "--namespace");
    if (namespace === undefined) throw new UsageError(`omega store ${action} needs --namespace <json array>, such as '["users","u1"]'.`);
    if (action === "put") {
      valueOption(options);
      ttlOption(options);
      return;
    }
    const query = new URLSearchParams({ namespace: JSON.stringify(namespace), key }).toString();
    if (Buffer.byteLength(`/studio/v1${ITEMS}?${query}`) > MAX_URL_BYTES) {
      throw new UsageError(`The namespace and key make a request URL over the server's ${MAX_URL_BYTES} bytes.`);
    }
  },
  async run(action, context) {
    const { options } = context;
    if (action === "namespaces") {
      const body: Record<string, unknown> = {};
      const prefix = namespaceOption(options, "--prefix"), suffix = namespaceOption(options, "--suffix");
      if (prefix !== undefined) body.prefix = prefix;
      if (suffix !== undefined) body.suffix = suffix;
      for (const [option, name] of [["--max-depth", "max_depth"], ["--limit", "limit"], ["--offset", "offset"]] as const) {
        if (options.has(option)) body[name] = wholeOption(options, option, 0, 0, Number.MAX_SAFE_INTEGER, "");
      }
      const limit = wholeOption(options, "--limit", MAX_LIMIT, 1, MAX_LIMIT, "");
      const answer = await context.post(NAMESPACES, body);
      if (!Array.isArray(answer) || answer.length > limit || !answer.every(namespaceOf)) throw invalid(`POST /studio/v1${NAMESPACES}`);
      if (options.has("--json")) return context.json(answer);
      if (!answer.length) return "(no namespaces)\n";
      return answer.map((namespace: string[]) => context.line(namespace.length ? namespace.map(shellWord).join(".") : "''", { cut: false })).join("");
    }
    if (action === "search") return search(context);
    const key = context.arguments[0]!, namespace = namespaceOption(options, "--namespace")!;
    if (action === "put") {
      const value = valueOption(options), ttlSeconds = ttlOption(options);
      const body: Record<string, unknown> = { namespace, key, value, ...(ttlSeconds !== undefined ? { ttlSeconds } : {}) };
      const item = await context.put(ITEMS, body, { errorCode: true });
      const expiresAt = field(item, "expiresAt");
      const times = [["createdAt", "created_at"], ["updatedAt", "updated_at"]] as const;
      const when = (names: readonly string[]) => names.map((name) => field(item, name)).find((entry) => entry !== undefined && entry !== null);
      const valid = object(item) && sameNamespace(field(item, "namespace"), namespace) && field(item, "key") === key && object(field(item, "value"))
        && (expiresAt === null || (typeof expiresAt === "number" && Number.isFinite(expiresAt)))
        && times.flat().every((name) => { const entry = field(item, name); return entry === undefined || entry === null || typeof entry === "string"; });
      if (!valid) throw invalid(`PUT /studio/v1${ITEMS}`);
      if (options.has("--json")) return context.json(item);
      const label = namespace.length ? namespace.map(shellWord).join(".") : "''";
      const lines = [context.line(`Stored ${label} ${key}`), context.json(field(item, "value"))];
      for (const [heading, ...names] of times) {
        const entry = when([heading, ...names]);
        if (entry !== undefined) lines.push(context.line(`${heading}: ${entry as string}`));
      }
      return lines.join("");
    }
    const query = new URLSearchParams({ namespace: JSON.stringify(namespace), key }).toString();
    if (Buffer.byteLength(`${context.basePath}/studio/v1${ITEMS}?${query}`) > MAX_URL_BYTES) {
      throw new UsageError(`The namespace and key make a request URL over the server's ${MAX_URL_BYTES} bytes.`);
    }
    if (action === "delete") {
      let answer: unknown;
      try { answer = await context.delete(ITEMS, { namespace: JSON.stringify(namespace), key }, { errorCode: true }); }
      catch (error) {
        if (error instanceof RemoteStatusError && error.status === 404) throw new RemoteError("store item not found");
        throw error;
      }
      if (!object(answer) || field(answer, "deleted") !== true) throw invalid(`DELETE /studio/v1${ITEMS}`);
      if (options.has("--json")) return context.json(answer);
      const label = namespace.length ? namespace.map(shellWord).join(".") : "''";
      return context.line(`Deleted ${label} ${key}`);
    }
    let item: unknown;
    try { item = await context.get(ITEMS, { namespace: JSON.stringify(namespace), key }); }
    catch (error) {
      if (error instanceof RemoteStatusError && error.status === 404) throw new RemoteError("store item not found");
      throw error;
    }
    const expiresAt = field(item, "expiresAt");
    const times = [["createdAt", "created_at"], ["updatedAt", "updated_at"]] as const;
    const when = (names: readonly string[]) => names.map((name) => field(item, name)).find((value) => value !== undefined && value !== null);
    const valid = object(item) && sameNamespace(field(item, "namespace"), namespace) && field(item, "key") === key && object(field(item, "value"))
      && (expiresAt === null || (typeof expiresAt === "number" && Number.isFinite(expiresAt)))
      && times.flat().every((name) => { const value = field(item, name); return value === undefined || value === null || typeof value === "string"; });
    if (!valid) throw invalid(`GET /studio/v1${ITEMS}`);
    if (options.has("--json")) return context.json(item);
    const lines = [context.json(field(item, "value"))];
    for (const [label, ...names] of times) {
      const value = when([label, ...names]);
      if (value !== undefined) lines.push(context.line(`${label}: ${value as string}`));
    }
    return lines.join("");
  }
};

export function storeCommand(args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  return studioReadCommand(command, args, io);
}
