/**
 * `omega assistants list|search|count`: the assistants on a Studio server. The server has no search, so, as the
 * SDK's `client.assistants.search` and `count` do, the CLI reads GET /studio/v1/entries (unless `--entry` names one)
 * and then GET /studio/v1/entries/<id>/presets for each entry, one after another, and filters, sorts and pages here.
 * Without `--entry`, an entries list longer than 1000 ids is refused before any presets read. A failure on any read
 * fails the whole command; nothing is retried.
 */
import { InvalidResponseError, RemoteError, RemoteStatusError, segment, studioReadCommand, UsageError, wholeOption, type StudioReadCommand, type StudioReadContext, type StudioReadIo } from "./studio-read-remote.js";

const CONNECTION = "[--server <url> --token-file <path>]";
const FILTERS = "[--entry <id>] [--name <text>] [--metadata <json>]";
export const ASSISTANTS_COMMAND_USAGE = [
  `omega assistants list [--entry <id>] [--json] ${CONNECTION}`,
  `omega assistants search ${FILTERS} [--sort-by id|entry|name|created|updated] [--sort-order asc|desc] [--limit <n>] [--offset <n>] [--json] ${CONNECTION}`,
  `omega assistants count ${FILTERS} [--json] ${CONNECTION}`,
  `omega assistants create --entry <id> [--id <id>] [--name <text>] [--description <text>] [--config <json>] [--metadata <json>] [--note <text>] [--if-exists raise|do_nothing] [--default] [--json] ${CONNECTION}`,
  `omega assistants update <id> [--name <text>] [--description <text>] [--config <json>] [--metadata <json>] [--note <text>] [--json] ${CONNECTION}`,
  `omega assistants delete <id> [--delete-threads] [--json] ${CONNECTION}`
];
const SORTS: Readonly<Record<string, string>> = { id: "id", entry: "entryId", name: "name", created: "createdAt", updated: "updatedAt" };
/** Without --entry, the most entries whose catalogs one command reads, one request each. */
const MAX_ENTRIES = 1000;
const FIELDS = ["id", "entryId", "name", "description", "activeVersion", "latestVersion", "default", "createdAt", "updatedAt"];

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function validAssistant(value: unknown): boolean {
  return text(field(value, "id")) && text(field(value, "entryId")) && typeof field(value, "name") === "string"
    && Number.isSafeInteger(field(value, "activeVersion")) && Array.isArray(field(value, "versions"));
}
/** Reduced preset view returned by Serve to callers without `assistants:read`: exact `{ id, entryId, name }`. */
function validReducedAssistant(value: unknown): boolean {
  return object(value) && Object.keys(value).length === 3
    && text(field(value, "id")) && text(field(value, "entryId")) && typeof field(value, "name") === "string";
}
function validAssistantResponse(value: unknown): boolean {
  return validAssistant(value) || validReducedAssistant(value);
}
function validDeleteAssistantResponse(value: unknown, id: string): boolean {
  if (!object(value)) return false;
  const presetId = field(value, "presetId");
  const rawId = field(value, "id");
  const entryId = field(value, "entryId");
  const deletedVersions = field(value, "deletedVersions");
  const deleted = field(value, "deleted");
  if (presetId !== undefined && presetId !== id) return false;
  if (rawId !== undefined && rawId !== id) return false;
  if (entryId !== undefined && typeof entryId !== "string") return false;
  if (deletedVersions !== undefined && (typeof deletedVersions !== "number" || !Number.isSafeInteger(deletedVersions) || deletedVersions < 0)) return false;
  if (deleted !== undefined && deleted !== true) return false;
  if (presetId === id && typeof entryId === "string" && typeof deletedVersions === "number") return true;
  return deleted === true || presetId === id || rawId === id;
}
function summary(assistant: unknown): Record<string, unknown> {
  return Object.fromEntries(FIELDS.filter((key) => object(assistant) && Object.hasOwn(assistant, key)).map((key) => [key, field(assistant, key)]));
}
/** Equal as JSON: same own keys in any order, arrays item by item. */
function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (!object(left) || !object(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}
function parseMetadata(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { value = undefined; }
  if (!object(value)) throw new UsageError("--metadata is a JSON object of keys and the values they must equal, such as '{\"tier\":\"gold\"}'.");
  return value;
}
/** A part of its name, and every metadata key given equal (as JSON) on its active version. */
function matches(assistant: unknown, name: string | undefined, metadata: Record<string, unknown> | undefined): boolean {
  const assistantName = field(assistant, "name");
  if (name !== undefined && !(typeof assistantName === "string" && assistantName.includes(name))) return false;
  if (metadata === undefined) return true;
  const versions = field(assistant, "versions"), activeNumber = field(assistant, "activeVersion");
  const active = Array.isArray(versions) ? versions.find((version) => field(version, "version") === activeNumber) : undefined;
  const owned = field(field(active, "config"), "metadata");
  const values = object(owned) ? owned : {};
  return Object.keys(metadata).every((key) => Object.hasOwn(values, key) && jsonEqual(values[key], metadata[key]));
}

async function catalogs(context: StudioReadContext): Promise<unknown[]> {
  const entry = context.options.get("--entry");
  let entryIds: string[];
  if (entry !== undefined) entryIds = [entry];
  else {
    const entries = field(await context.get("/entries"), "entries");
    const ids = Array.isArray(entries) ? entries.map((item) => field(item, "id")) : undefined;
    if (ids === undefined || !ids.every((id) => typeof id === "string" && segment(id) !== undefined)) {
      throw new InvalidResponseError("GET /studio/v1/entries answered without a list of entries. Check that the URL is an Omega agent server.");
    }
    if (ids.length > MAX_ENTRIES) throw new InvalidResponseError(`GET /studio/v1/entries answered more than ${MAX_ENTRIES} entries; pass --entry to read one.`);
    entryIds = ids as string[];
  }
  const found: unknown[] = [];
  for (const entryId of entryIds) {
    const path = `/entries/${segment(entryId)}/presets`;
    const presets = field(await context.get(path), "presets");
    if (!Array.isArray(presets) || !presets.every(validAssistantResponse)) {
      throw new InvalidResponseError(`GET /studio/v1${path} answered without a list of assistants. Check that the URL is an Omega agent server.`);
    }
    found.push(...presets);
  }
  return found;
}

function parseJsonObjectOption(raw: string | undefined, flag: string): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new UsageError(`${flag} must be a JSON object.`); }
  if (!object(parsed)) throw new UsageError(`${flag} must be a JSON object.`);
  return parsed;
}

const command: StudioReadCommand = {
  family: "assistants",
  noun: "Assistant",
  env: { server: "OMEGA_ASSISTANTS_SERVER", tokenFile: "OMEGA_ASSISTANTS_TOKEN_FILE" },
  usage: ASSISTANTS_COMMAND_USAGE,
  actions: {
    list: { values: ["--entry"], switches: [] },
    search: { values: ["--entry", "--name", "--metadata", "--sort-by", "--sort-order", "--limit", "--offset"], switches: [] },
    count: { values: ["--entry", "--name", "--metadata"], switches: [] },
    create: { values: ["--entry", "--id", "--name", "--description", "--config", "--metadata", "--note", "--if-exists"], switches: ["--default"] },
    update: { values: ["--name", "--description", "--config", "--metadata", "--note"], switches: [], arguments: 1 },
    delete: { values: [], switches: ["--delete-threads"], arguments: 1 }
  },
  check(action, options, args) {
    if (action === "create") {
      const entry = options.get("--entry");
      if (entry === undefined || segment(entry) === undefined) throw new UsageError("omega assistants create needs --entry <id> (one URL path segment).");
      const id = options.get("--id");
      if (id !== undefined && (id.trim() === "" || id.length > 200 || segment(id) === undefined)) throw new UsageError("--id must be a non-empty identifier of at most 200 characters.");
      const name = options.get("--name");
      if (name !== undefined && (name.trim() === "" || name.length > 200)) throw new UsageError("--name must be a non-empty string of at most 200 characters.");
      parseJsonObjectOption(options.get("--config"), "--config");
      parseJsonObjectOption(options.get("--metadata"), "--metadata");
      const ifExists = options.get("--if-exists");
      if (ifExists !== undefined && ifExists !== "raise" && ifExists !== "do_nothing") throw new UsageError("--if-exists is raise or do_nothing.");
      return;
    }
    if (action === "update") {
      const id = args[0];
      if (id === undefined || segment(id) === undefined) throw new UsageError("omega assistants update needs an assistant id that can be sent as one URL path segment.");
      const name = options.get("--name");
      if (name !== undefined && (name.trim() === "" || name.length > 200)) throw new UsageError("--name must be a non-empty string of at most 200 characters.");
      parseJsonObjectOption(options.get("--config"), "--config");
      parseJsonObjectOption(options.get("--metadata"), "--metadata");
      if (!["--name", "--description", "--config", "--metadata"].some((flag) => options.has(flag))) {
        throw new UsageError("omega assistants update needs at least one of --name, --description, --config or --metadata.");
      }
      return;
    }
    if (action === "delete") {
      const id = args[0];
      if (id === undefined || segment(id) === undefined) throw new UsageError("omega assistants delete needs an assistant id that can be sent as one URL path segment.");
      return;
    }
    const entry = options.get("--entry");
    if (entry !== undefined && segment(entry) === undefined) throw new UsageError("--entry is an entry id that can be sent as one URL path segment.");
    parseMetadata(options.get("--metadata"));
    const sortBy = options.get("--sort-by"), sortOrder = options.get("--sort-order");
    if (sortBy !== undefined && !Object.hasOwn(SORTS, sortBy)) throw new UsageError("--sort-by is id, entry, name, created or updated.");
    if (sortOrder !== undefined && sortOrder !== "asc" && sortOrder !== "desc") throw new UsageError("--sort-order is asc or desc.");
    wholeOption(options, "--limit", 10, 1, 1000, "--limit is a whole number from 1 to 1000 (default 10).");
    wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "--offset is a whole number, 0 or more (default 0).");
  },
  async run(action, context) {
    if (action === "create") {
      const { options } = context;
      const entry = options.get("--entry")!;
      const path = `/entries/${segment(entry)}/presets`;
      const config = parseJsonObjectOption(options.get("--config"), "--config") ?? {};
      const metadata = parseJsonObjectOption(options.get("--metadata"), "--metadata");
      const body: Record<string, unknown> = {
        config,
        ...(options.has("--id") ? { id: options.get("--id") } : {}),
        ...(options.has("--name") ? { name: options.get("--name") } : {}),
        ...(options.has("--description") ? { description: options.get("--description") } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(options.has("--note") ? { note: options.get("--note") } : {}),
        ...(options.has("--if-exists") ? { ifExists: options.get("--if-exists") } : {}),
        ...(options.has("--default") ? { default: true } : {})
      };
      const answer = await context.post(path, body, { acceptStatus: 201, errorCode: true });
      if (!validAssistantResponse(answer)) throw new InvalidResponseError(`POST /studio/v1${path} returned an invalid assistant response.`);
      if (options.has("--json")) return context.json(answer);
      const activeVersion = field(answer, "activeVersion");
      const versionSuffix = typeof activeVersion === "number" ? ` (version ${activeVersion})` : "";
      return context.line(`Created assistant ${field(answer, "id") as string} on entry ${field(answer, "entryId") as string}${versionSuffix}.`);
    }
    if (action === "update") {
      const { options } = context;
      const id = context.arguments[0]!;
      const path = `/presets/${segment(id)}`;
      const config = parseJsonObjectOption(options.get("--config"), "--config");
      const metadata = parseJsonObjectOption(options.get("--metadata"), "--metadata");
      const body: Record<string, unknown> = {
        ...(options.has("--name") ? { name: options.get("--name") } : {}),
        ...(options.has("--description") ? { description: options.get("--description") } : {}),
        ...(config !== undefined ? { config } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(options.has("--note") ? { note: options.get("--note") } : {})
      };
      let answer: unknown;
      try { answer = await context.patch(path, body, { errorCode: true }); }
      catch (error) {
        if (error instanceof RemoteStatusError && error.status === 404) throw new RemoteError("assistant not found");
        throw error;
      }
      if (!validAssistantResponse(answer)) throw new InvalidResponseError(`PATCH /studio/v1${path} returned an invalid assistant response.`);
      if (options.has("--json")) return context.json(answer);
      const activeVersion = field(answer, "activeVersion");
      const versionSuffix = typeof activeVersion === "number" ? ` (version ${activeVersion})` : "";
      return context.line(`Updated assistant ${field(answer, "id") as string}${versionSuffix}.`);
    }
    if (action === "delete") {
      const { options } = context;
      const id = context.arguments[0]!;
      const path = `/presets/${segment(id)}`;
      const query = options.has("--delete-threads") ? { deleteThreads: "true" } : undefined;
      let answer: unknown;
      try { answer = await context.delete(path, query, { acceptStatus: 204, errorCode: true }); }
      catch (error) {
        if (error instanceof RemoteStatusError && error.status === 404) throw new RemoteError("assistant not found");
        throw error;
      }
      if (answer === undefined) {
        if (options.has("--json")) return context.json({ presetId: id, deleted: true });
        return context.line(`Deleted assistant ${id}.`);
      }
      if (!validDeleteAssistantResponse(answer, id)) {
        throw new InvalidResponseError(`DELETE /studio/v1${path} returned an invalid assistant delete response.`);
      }
      if (options.has("--json")) return context.json(answer);
      const deletedVersions = field(answer, "deletedVersions");
      const versionSuffix = typeof deletedVersions === "number" ? ` (${deletedVersions} version(s))` : "";
      return context.line(`Deleted assistant ${id}${versionSuffix}.`);
    }
    const { options } = context;
    const name = options.get("--name"), metadata = parseMetadata(options.get("--metadata"));
    const found = (await catalogs(context)).filter((assistant) => matches(assistant, name, metadata));
    if (action === "count") return options.has("--json") ? context.json({ count: found.length }) : `${found.length}\n`;
    let shown = found;
    if (action === "search") {
      const sortBy = options.get("--sort-by");
      if (sortBy !== undefined) {
        const key = SORTS[sortBy]!, direction = options.get("--sort-order") === "desc" ? -1 : 1;
        const value = (assistant: unknown) => { const owned = field(assistant, key); return typeof owned === "string" ? owned : ""; };
        // Array.sort is stable; multiplying the comparison (not reversing the result) keeps ties in server order.
        shown = [...found].sort((a, b) => { const left = value(a), right = value(b); return (left < right ? -1 : left > right ? 1 : 0) * direction; });
      }
      const limit = wholeOption(options, "--limit", 10, 1, 1000, ""), offset = wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "");
      shown = shown.slice(offset, offset + limit);
    }
    if (options.has("--json")) return context.json({ assistants: shown.map(summary) });
    if (!shown.length) return "(no assistants)\n";
    const rows = shown.map((assistant) => context.line([field(assistant, "id"), field(assistant, "entryId"), field(assistant, "name"),
      field(assistant, "activeVersion") ?? "-", field(assistant, "default") === true ? "default" : "-"].join("  ")));
    return ["ID  ENTRY  NAME  VERSION  DEFAULT\n", ...rows].join("");
  }
};

export function assistantsCommand(args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  return studioReadCommand(command, args, io);
}
