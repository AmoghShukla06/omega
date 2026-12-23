/**
 * `omega models add|edit|remove|import|hide|unhide|show|validate|compaction` and
 * `omega providers add --openai-compatible|discover|remove <custom id>`: the commands that edit the user-editable
 * model registry (connect/model-registry-overlay.ts). The TUI's `/model add`, `/models import` and `/provider add`
 * run these same functions, so both surfaces print the same receipts.
 *
 *   omega models add <id> --provider <id> [--context 200k] [--max-output 32k] [--input-price 3 --output-price 15]
 *                 [--name <text>] [--tools|--no-tools] [--vision|--no-vision] [--reasoning low,high,max|on|off]
 *                 [--fast-variant <id>] [--fast-tier <tier>] [--default-effort <level>]
 *                 [--compact-at <pct>] [--compact-forecast <pct>] [--compact-strategy <s>] [--keep-recent <n>]
 *                 [--project] [--json]
 *   omega models edit <id> [--provider <id>] <the same flags> [--price-unknown] [--visible|--hidden]
 *   omega models remove <id> [--provider <id>]          an overlay entry is removed; a catalog model is hidden
 *   omega models import <url|file> [--format openai|openrouter|models-dev|litellm] [--provider <id>]
 *                 [--source-provider <id>] [--only <glob,...>] [--dry-run]
 *   omega models hide|unhide <provider/model|glob>
 *   omega models show <id> · omega models validate · omega models compaction [--auto-compact <pct> ...]
 *   omega providers add --openai-compatible <base-url> [--id <id>] [--label <text>]
 *                 [--auth-env NAME | --key-stdin | --keyless] [--header Name=Value|Name=env:VAR]
 *                 [--default-model <id>] [--discover] [--project]
 *   omega providers edit <custom id> [--label <text>] [--openai-compatible <base-url>] [--header Name=Value] [--default-model <id>]
 *   omega providers discover <id> · omega providers remove <custom id>
 *   omega providers confirm <id> --base-url <address>      (a provider of the project's file)
 *
 * `--project` edits `<cwd>/.omega/models.json` (it wins over the global file); the default is the global file.
 *
 * Keys: `--key-stdin` stores the key in the existing provider secret store (providers.json under the Omega home,
 * 0600) and the overlay records only the account id; `--auth-env` records only a variable name. No command prints a
 * key, and `--discover` sends the key only to the provider's own base URL.
 */
import { mkdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { isConnectVendor } from "./connect/store.js";
import { catalogModelsForVendor } from "./chat/tui/model-catalog.js";
import { CONNECT_VENDORS } from "./connect/backend.js";
import { loadCustomProviders } from "./chat/custom-providers/load.js";
import { regExpReplace, regExpTest } from "./own-fields.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { isEnvironmentVariableName } from "./environment-variable-name.js";
import { readStdinBounded } from "./stdin-input.js";
import {
  COMPACTION_STRATEGIES,
  REASONING_EFFORTS,
  baseUrlCharacterProblem,
  baseUrlProblem,
  connectedAddress,
  withoutTrailingSlashes,
  effectiveCompactionSettings,
  findOverlayModel,
  formatTokenCount,
  isLoopbackHost,
  isReservedBackendName,
  RESERVED_BACKEND_NAMES,
  loadModelRegistry,
  modelKey,
  openOverlayForEdit,
  overlayDirectory,
  overlayUseOfStoredKey,
  readOverlayFile,
  writeOverlay,
  type CompactionSettings,
  type CompactionStrategy,
  type EditableOverlay,
  type MergedModelRegistry,
  type OverlayCapabilities,
  type OverlayLayer,
  type OverlayLocationOptions,
  type OverlayModel,
  type OverlayProvider,
  type ReasoningEffort,
} from "./connect/model-registry-overlay.js";
import {
  IMPORT_FORMATS,
  mapImport,
  mapOpenAIModels,
  readImportSource,
  type ImportFormat,
} from "./connect/model-registry-import.js";
import {
  overlayProviderInactiveReason,
  overlayProviderRefusal,
} from "./connect/model-registry-providers.js";
import {
  confirmProjectProviders,
  confirmSavedProjectProvider,
  keepProvidersOfEarlierRelease,
  PROJECT_PROVIDER_UNCONFIRMED,
  projectProviderConflict,
  projectProviderEntries,
  projectProviderLine,
  unconfirmedProjectProviders,
  providerVariables,
} from "./connect/project-provider-boundary.js";
import { omegaToolCallContext, processAncestry } from "./chat/tool-call-ancestry.js";

export interface ModelRegistryCommandIo {
  readonly stdout?: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  /** The project root whose `.omega/models.json` `--project` edits (default: the current directory). */
  readonly cwd?: string;
  readonly fetch?: typeof fetch;
  readonly store?: OmegaProviderStore;
  /** Injected for tests; defaults to reading stdin to EOF. */
  readonly readStdin?: () => Promise<string>;
  /** Override TTY detection for `--key-stdin` interactive masked prompting. */
  readonly isTty?: boolean;
  /** Injected masked prompt seam for tests when `--key-stdin` runs on a TTY. */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean }) => Promise<string>;
  /**
   * The provider the chat session runs on, when a TUI `/model edit|show|remove` runs this: a model id that names no
   * provider means that provider's model, and never another provider's. A session on a backend no entry is filed
   * under (gateway, vertex, echo, injected, claude-code) must name the provider. Absent for `omega models` in a shell.
   */
  readonly sessionProvider?: string;
}

/** `omega models <sub>` subcommands this module answers (the rest keep their catalog / smoke handlers). */
export const MODELS_REGISTRY_SUBCOMMANDS = [
  "add",
  "edit",
  "remove",
  "rm",
  "import",
  "hide",
  "unhide",
  "show",
  "validate",
  "compaction",
] as const;

export function isModelsRegistrySubcommand(sub: unknown): boolean {
  return (
    typeof sub === "string" && (MODELS_REGISTRY_SUBCOMMANDS as readonly string[]).includes(sub)
  );
}

export const MODELS_REGISTRY_USAGE = [
  "omega models <add|edit|remove|import|hide|unhide|show|validate|compaction> (the model registry overlay)",
  "",
  "  add <id> --provider <id> [--context 200k] [--max-output 32k] [--input-price <usd/1M> --output-price <usd/1M>]",
  "      [--name <text>] [--tools|--no-tools] [--vision|--no-vision] [--reasoning low,high,max|on|off]",
  "      [--fast-variant <id>] [--fast-tier <tier>] [--default-effort <level>]",
  "      [--compact-at <pct>] [--compact-forecast <pct>] [--compact-strategy summarize|keep-recent|tool-gist] [--keep-recent <n>]",
  "  edit <id> [--provider <id>] <the add flags> [--price-unknown] [--hidden|--visible]",
  "  remove <id> [--provider <id>]        removes an overlay entry; a catalog model is hidden instead",
  "  import <url|file> [--format openai|openrouter|models-dev|litellm] [--provider <id>] [--source-provider <id>]",
  "      [--only <glob,...>] [--dry-run]",
  "  hide <provider/model|glob> · unhide <provider/model|glob>",
  "  show <id> [--provider <id>] · validate · compaction [--auto-compact <pct>] [--forecast <pct>] [--strategy <s>] [--keep-recent <n>] [--reset]",
  "",
  "  --project edits ./.omega/models.json (it wins over ~/.omega/models.json); --json prints a receipt.",
  "  Files: ~/.omega/models.json (or .yaml) and <project>/.omega/models.json. Keys never go in them.",
  "",
].join("\n");

export const PROVIDERS_REGISTRY_USAGE = [
  "omega providers add --openai-compatible <base-url> [--id <id>] [--label <text>] [--auth-env NAME | --key-stdin | --keyless]",
  "    [--header Name=Value|Name=env:VAR] [--default-model <id>] [--discover] [--project] [--json]",
  "omega providers edit <id> [--openai-compatible <base-url>] [--label <text>] [--header Name=Value] [--default-model <id>]",
  "omega providers confirm <id> --base-url <address> [--json]",
  "    use a provider of this project's models.json; the address must be the one in the file",
  "omega providers discover <id> [--json]     list the provider's /models and add what it serves",
  "omega providers remove <id>                remove a custom provider (and its models) from models.json",
  "",
].join("\n");

// ---------------------------------------------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------------------------------------------

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) {
    const next = args[index + 1];
    return next !== undefined && !next.startsWith("--") ? next : "";
  }
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

function flagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  args.forEach((arg, index) => {
    if (arg === flag && args[index + 1] !== undefined && !args[index + 1]!.startsWith("--"))
      out.push(args[index + 1]!);
    else if (arg.startsWith(`${flag}=`)) out.push(arg.slice(flag.length + 1));
  });
  return out;
}

const VALUE_FLAGS = new Set([
  "--provider",
  "--name",
  "--context",
  "--max-output",
  "--input-price",
  "--output-price",
  "--reasoning",
  "--fast-variant",
  "--fast-tier",
  "--default-effort",
  "--compact-at",
  "--compact-forecast",
  "--compact-strategy",
  "--keep-recent",
  "--format",
  "--source-provider",
  "--only",
  "--id",
  "--label",
  "--auth-env",
  "--header",
  "--default-model",
  "--openai-compatible",
  "--base-url",
  "--auto-compact",
  "--forecast",
  "--strategy",
]);

/** Positional arguments after the subcommand (flags and their values skipped). */
function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      if (VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** `200k`, `1m`, `1.5M`, `131072` -> tokens. */
export function parseTokenCount(raw: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(raw.trim().replace(/_/g, ""));
  if (match === null) return undefined;
  const scale =
    match[2]!.toLowerCase() === "k" ? 1_000 : match[2]!.toLowerCase() === "m" ? 1_000_000 : 1;
  const value = Math.round(Number(match[1]) * scale);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function parsePercent(raw: string): number | undefined {
  const value = Number(raw.trim().replace(/%$/, ""));
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : undefined;
}

class UsageError extends Error {}

interface Out {
  readonly line: (text: string) => void;
  readonly warn: (text: string) => void;
  readonly json: boolean;
}

function outFor(io: ModelRegistryCommandIo, args: readonly string[]): Out {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? io.stdout ?? process.stderr;
  return {
    line: (text) => {
      stdout.write(`${text}\n`);
    },
    warn: (text) => {
      stderr.write(`${text}\n`);
    },
    json: args.includes("--json"),
  };
}

function locationOf(io: ModelRegistryCommandIo): OverlayLocationOptions {
  return { env: io.env ?? process.env, ...(io.cwd !== undefined ? { projectRoot: io.cwd } : {}) };
}

function layerOf(args: readonly string[]): OverlayLayer {
  return args.includes("--project") ? "project" : "global";
}

function openOrFail(
  layer: OverlayLayer,
  io: ModelRegistryCommandIo,
  out: Out,
): EditableOverlay | undefined {
  const opened = openOverlayForEdit(layer, locationOf(io));
  if (opened.ok) return opened.overlay;
  out.warn(
    `${opened.path} has errors, so it was not changed. Fix them first (omega models validate):`,
  );
  for (const error of opened.errors) out.warn(`  ${error}`);
  return undefined;
}

function save(overlay: EditableOverlay, out: Out): boolean {
  const written = writeOverlay(overlay);
  if (written.ok) return true;
  out.warn(`Not saved, so nothing changed:`);
  for (const error of written.errors) out.warn(`  ${error}`);
  return false;
}

/**
 * Read one layer's file, change it and save it while no other command does the same, so two commands at once keep both
 * changes. `change` gets the file as it is now, and returns undefined when it saved nothing (it has said why). Nothing
 * slow may run in it: no network, no stdin, and no second change, which would wait for this one.
 */
async function changeOverlay<T>(
  layer: OverlayLayer,
  io: ModelRegistryCommandIo,
  out: Out,
  change: (overlay: EditableOverlay) => T | undefined | Promise<T | undefined>,
  attempt = 1,
): Promise<T | undefined> {
  const dir = overlayDirectory(layer, locationOf(io));
  if (layer === "project") {
    // This write makes the file newer than an update, so what it may keep in use is settled first.
    const env = io.env ?? process.env;
    const kept = keepProvidersOfEarlierRelease(loadModelRegistry(locationOf(io)).projectRoot, env);
    if (kept !== undefined) out.warn(`omega: ${kept}`);
  }
  let started = false;
  let made: string | undefined;
  try {
    made = mkdirSync(dir, { recursive: true, ...(layer === "global" ? { mode: 0o700 } : {}) });
    const { withFileLock } = await import("./connect/core-file-lock.js");
    // One lock for the folder: the file in it is models.json or models.yaml. Its age limit is longer than the wait for
    // the key store's own lock. A change that takes longer still loses nothing: `writeOverlay` saves only over the file it
    // read.
    return await withFileLock(
      path.join(dir, "models.json.lock"),
      async () => {
        started = true;
        const overlay = openOrFail(layer, io, out);
        return overlay === undefined ? undefined : await change(overlay);
      },
      { timeoutMs: 10_000, staleMs: 30_000 },
    );
  } catch (error) {
    if (started) throw error;
    const { code, message } = error as NodeJS.ErrnoException;
    // A refused command that made the folder took it away again before this one had its lock in it.
    if (code === "ENOENT" && attempt < 5)
      return await changeOverlay(layer, io, out, change, attempt + 1);
    out.warn(`Not saved: could not lock the model registry in ${dir}: ${code ?? message}`);
    return undefined;
  } finally {
    // A refused change leaves no empty folder behind; one with a file in it stays.
    if (made !== undefined) {
      try {
        rmdirSync(dir);
      } catch {
        /* the change was saved in it */
      }
    }
  }
}

/** After a change to the project file: say so when this folder is not trusted, since nothing in it applies yet. */
function noteUntrustedProject(layer: OverlayLayer, io: ModelRegistryCommandIo, out: Out): void {
  if (layer !== "project" || out.json) return;
  const files = loadModelRegistry(locationOf(io)).files;
  if (files.some((file) => file.layer === "project" && file.untrusted === true))
    out.line(
      "  It applies once this folder is trusted (/trust in the TUI, or omega permissions trust-directory).",
    );
}

/** Every provider id a model may be filed under: built-in vendors, overlay providers, providers.json entries. */
function knownProviderIds(registry: MergedModelRegistry, env: NodeJS.ProcessEnv): Set<string> {
  const ids = new Set<string>(CONNECT_VENDORS.map((vendor) => vendor.toLowerCase()));
  for (const provider of registry.providers) {
    const id = provider.id.toLowerCase();
    if (!isReservedBackendName(id)) ids.add(id);
  }
  for (const provider of loadCustomProviders(env)) {
    const id = provider.id.toLowerCase();
    if (!isReservedBackendName(id)) ids.add(id);
  }
  return ids;
}

/**
 * The provider for a model id: `--provider`; in a chat session, the session's provider unless the id names another
 * (`local-vllm/tiny-ctx`), and never another provider's entry picked by a bare id: a session on a backend no entry
 * is filed under (gateway, vertex, echo, injected, claude-code) or on a provider no entry can name must name the provider. In a
 * shell: a `provider/id` spelling, the overlay entry, or the one catalog that lists it.
 */
function resolveProviderFor(
  id: string,
  args: readonly string[],
  registry: MergedModelRegistry,
  env: NodeJS.ProcessEnv,
  sessionProvider?: string,
): { provider: string; id: string } {
  const given = flagValue(args, "--provider");
  if (given !== undefined) {
    if (given === "")
      throw new UsageError("--provider needs a provider id after it, such as openai.");
    const provider = given.toLowerCase();
    if (isReservedBackendName(provider)) {
      throw new UsageError(
        `"${provider}" is reserved for one of Omega's own chat backends (${RESERVED_BACKEND_NAMES.join(", ")}); pick a provider with --provider.`,
      );
    }
    if (!knownProviderIds(registry, env).has(provider)) {
      throw new UsageError(
        `Unknown provider "${provider}". Built-in: ${CONNECT_VENDORS.join(", ")}; or add one: omega providers add --openai-compatible <base-url> --id ${provider}`,
      );
    }
    return { provider, id };
  }
  const session = sessionProvider?.trim().toLowerCase();
  if (session !== undefined && session !== "") {
    const known = knownProviderIds(registry, env);
    if (known.has(session) && !isReservedBackendName(session)) {
      const own = findOverlayModel(id, session, registry);
      if (own !== undefined) return { provider: own.provider, id: own.id };
      if (!namesAnotherProvider(id, session, registry, env)) return { provider: session, id };
    }
    const named = providerNamedIn(id, known);
    if (named !== undefined) return named;
    throw new UsageError(
      `"${id}" names no provider, and this session runs on ${session}, which has no model registry entries of its own. Name the provider: --provider <id> (a built-in vendor such as openai, or a custom provider), or spell it <provider>/${id}.`,
    );
  }
  const entry = findOverlayModel(id, undefined, registry);
  if (entry !== undefined) return { provider: entry.provider, id: entry.id };
  const slash = id.indexOf("/");
  if (slash > 0 && knownProviderIds(registry, env).has(id.slice(0, slash).toLowerCase())) {
    return { provider: id.slice(0, slash).toLowerCase(), id: id.slice(slash + 1) };
  }
  const listing = CONNECT_VENDORS.filter((vendor) => catalogModelsForVendor(vendor).includes(id));
  if (listing.length === 1) return { provider: listing[0]!, id };
  throw new UsageError(
    listing.length > 1
      ? `"${id}" is in more than one catalog (${listing.join(", ")}); name one with --provider.`
      : `Name the provider for "${id}" with --provider <id> (a built-in vendor such as openai, or a custom provider).`,
  );
}

/** The provider and id of a model id spelled `provider:id` or `provider/id` with a known provider, if it is. */
function providerNamedIn(
  id: string,
  known: ReadonlySet<string>,
): { provider: string; id: string } | undefined {
  for (const separator of [":", "/"]) {
    const at = id.indexOf(separator);
    if (at > 0 && at < id.length - 1 && known.has(id.slice(0, at).toLowerCase()))
      return { provider: id.slice(0, at).toLowerCase(), id: id.slice(at + 1) };
  }
  return undefined;
}

/** Whether a model id is spelled `provider/id` or `provider:id` with a known provider other than `session`. */
function namesAnotherProvider(
  id: string,
  session: string,
  registry: MergedModelRegistry,
  env: NodeJS.ProcessEnv,
): boolean {
  const known = knownProviderIds(registry, env);
  for (const separator of ["/", ":"]) {
    const at = id.indexOf(separator);
    if (at <= 0) continue;
    const prefix = id.slice(0, at).toLowerCase();
    if (prefix !== session && known.has(prefix)) return true;
  }
  return false;
}

/** Apply the add/edit flags to a model entry. */
function applyModelFlags(base: OverlayModel, args: readonly string[]): OverlayModel {
  const next: { -readonly [K in keyof OverlayModel]: OverlayModel[K] } = { ...base };
  const name = flagValue(args, "--name");
  if (name !== undefined) {
    if (name.trim() === "") throw new UsageError("--name needs a value.");
    next.name = name.trim();
  }
  for (const [flag, field] of [
    ["--context", "contextWindow"],
    ["--max-output", "maxOutputTokens"],
  ] as const) {
    const raw = flagValue(args, flag);
    if (raw === undefined) continue;
    const tokens = parseTokenCount(raw);
    if (tokens === undefined)
      throw new UsageError(
        `${flag} takes a token count such as 200000, 200k or 1m (got "${raw}").`,
      );
    next[field] = tokens;
  }
  const inputPrice = flagValue(args, "--input-price");
  const outputPrice = flagValue(args, "--output-price");
  if (args.includes("--price-unknown")) delete next.pricing;
  else if (inputPrice !== undefined || outputPrice !== undefined) {
    const input = Number(inputPrice ?? next.pricing?.input);
    const output = Number(outputPrice ?? next.pricing?.output);
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
      throw new UsageError(
        "Prices are USD per 1M tokens: pass both --input-price <usd> and --output-price <usd> (or --price-unknown).",
      );
    }
    next.pricing = { input, output };
  }
  const caps: { -readonly [K in keyof OverlayCapabilities]: OverlayCapabilities[K] } = {
    ...next.capabilities,
  };
  if (args.includes("--tools")) caps.tools = true;
  if (args.includes("--no-tools")) caps.tools = false;
  if (args.includes("--vision")) caps.vision = true;
  if (args.includes("--no-vision")) caps.vision = false;
  const reasoning = flagValue(args, "--reasoning");
  if (reasoning !== undefined) {
    if (reasoning === "on" || reasoning === "true") caps.reasoning = true;
    else if (reasoning === "off" || reasoning === "false") caps.reasoning = false;
    else {
      const levels = reasoning
        .split(",")
        .map((level) => level.trim())
        .filter((level) => level !== "");
      const unknown = levels.filter(
        (level) => !(REASONING_EFFORTS as readonly string[]).includes(level),
      );
      if (levels.length === 0 || unknown.length > 0)
        throw new UsageError(
          `--reasoning takes on, off or a list of ${REASONING_EFFORTS.join(", ")}.`,
        );
      caps.reasoning = levels as ReasoningEffort[];
    }
  }
  const fastVariant = flagValue(args, "--fast-variant");
  const fastTier = flagValue(args, "--fast-tier");
  if (fastVariant !== undefined || fastTier !== undefined) {
    const previous = typeof caps.fast === "object" ? caps.fast : {};
    caps.fast = {
      ...previous,
      ...(fastVariant ? { variant: fastVariant } : {}),
      ...(fastTier ? { tier: fastTier } : {}),
    };
  }
  if (Object.keys(caps).length > 0) next.capabilities = caps;
  const effort = flagValue(args, "--default-effort");
  if (effort !== undefined) {
    if (!(REASONING_EFFORTS as readonly string[]).includes(effort))
      throw new UsageError(`--default-effort takes one of ${REASONING_EFFORTS.join(", ")}.`);
    next.defaultEffort = effort as ReasoningEffort;
  }
  if (args.includes("--hidden")) next.hidden = true;
  if (args.includes("--visible")) next.hidden = false;
  const compaction = compactionFromFlags(args, next.compaction, {
    at: "--compact-at",
    forecast: "--compact-forecast",
    strategy: "--compact-strategy",
    keep: "--keep-recent",
  });
  if (compaction !== undefined) next.compaction = compaction;
  return next;
}

function compactionFromFlags(
  args: readonly string[],
  base: CompactionSettings | undefined,
  flags: {
    readonly at: string;
    readonly forecast: string;
    readonly strategy: string;
    readonly keep: string;
  },
): CompactionSettings | undefined {
  const at = flagValue(args, flags.at);
  const forecast = flagValue(args, flags.forecast);
  const strategy = flagValue(args, flags.strategy);
  const keep = flagValue(args, flags.keep);
  if (at === undefined && forecast === undefined && strategy === undefined && keep === undefined)
    return undefined;
  const next: { -readonly [K in keyof CompactionSettings]: CompactionSettings[K] } = { ...base };
  if (at !== undefined) {
    const pct = parsePercent(at);
    if (pct === undefined)
      throw new UsageError(
        `${flags.at} takes a percentage of the context window from 1 to 100 (got "${at}").`,
      );
    next.autoCompactPercent = pct;
  }
  if (forecast !== undefined) {
    const pct = parsePercent(forecast);
    if (pct === undefined)
      throw new UsageError(
        `${flags.forecast} takes a percentage from 1 to 100 (got "${forecast}").`,
      );
    next.forecastPercent = pct;
  }
  if (strategy !== undefined) {
    if (!(COMPACTION_STRATEGIES as readonly string[]).includes(strategy))
      throw new UsageError(`${flags.strategy} takes one of ${COMPACTION_STRATEGIES.join(", ")}.`);
    next.strategy = strategy as CompactionStrategy;
  }
  if (keep !== undefined) {
    const turns = Number(keep);
    if (!Number.isInteger(turns) || turns < 0 || turns > 1000)
      throw new UsageError(`${flags.keep} takes a number of turns from 0 to 1000.`);
    next.keepRecentTurns = turns;
  }
  if (
    next.autoCompactPercent !== undefined &&
    next.forecastPercent !== undefined &&
    next.forecastPercent >= next.autoCompactPercent
  ) {
    throw new UsageError(
      `The forecast (${next.forecastPercent}%) must be below the auto-compact threshold (${next.autoCompactPercent}%).`,
    );
  }
  return next;
}

/** One line describing a model entry: context, output, price, capabilities. */
export function describeOverlayModel(model: OverlayModel): string {
  const parts = [
    model.contextWindow !== undefined
      ? `${formatTokenCount(model.contextWindow)} ctx`
      : "ctx from catalog",
    ...(model.maxOutputTokens !== undefined
      ? [`${formatTokenCount(model.maxOutputTokens)} out`]
      : []),
    model.pricing !== undefined
      ? `$${model.pricing.input}/$${model.pricing.output} per 1M`
      : "price unknown",
  ];
  const caps = model.capabilities;
  if (caps !== undefined) {
    const flags = [
      ...(caps.tools === true ? ["tools"] : []),
      ...(caps.vision === true ? ["vision"] : []),
      ...(caps.reasoning === true
        ? ["reasoning"]
        : Array.isArray(caps.reasoning)
          ? [`reasoning ${caps.reasoning.join("/")}`]
          : []),
      ...(caps.fast === true
        ? ["fast"]
        : typeof caps.fast === "object"
          ? [`fast ${[caps.fast.variant, caps.fast.tier].filter(Boolean).join(" · ")}`]
          : []),
    ];
    if (flags.length > 0) parts.push(flags.join(", "));
  }
  if (model.defaultEffort !== undefined) parts.push(`effort ${model.defaultEffort}`);
  if (model.compaction !== undefined) {
    const c = model.compaction;
    parts.push(
      `compact ${[c.autoCompactPercent !== undefined ? `at ${c.autoCompactPercent}%` : "", c.strategy ?? "", c.keepRecentTurns !== undefined ? `keep ${c.keepRecentTurns}` : ""].filter(Boolean).join(" ")}`,
    );
  }
  if (model.hidden === true) parts.push("hidden");
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------------------------------------------
// omega models <sub>
// ---------------------------------------------------------------------------------------------------------------

export async function modelsRegistryCommand(
  args: readonly string[],
  io: ModelRegistryCommandIo = {},
): Promise<number> {
  const out = outFor(io, args);
  const sub = args[0];
  if (sub === undefined || args.includes("--help") || args.includes("-h")) {
    out.line(MODELS_REGISTRY_USAGE);
    return 0;
  }
  try {
    switch (sub) {
      case "add":
      case "edit":
        return await addOrEdit(sub, args, io, out);
      case "remove":
      case "rm":
        return await removeModel(args, io, out);
      case "hide":
      case "unhide":
        return await hideOrUnhide(sub, args, io, out);
      case "import":
        return await importModels(args, io, out);
      case "show":
        return showModel(args, io, out);
      case "validate":
        return validate(io, out);
      case "compaction":
        return await compaction(args, io, out);
      default:
        out.warn(`Unknown subcommand "${sub}".\n${MODELS_REGISTRY_USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      out.warn(error.message);
      return 2;
    }
    throw error;
  }
}

async function addOrEdit(
  sub: "add" | "edit",
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const raw = positionals(args)[0];
  if (raw === undefined)
    throw new UsageError(
      `Usage: omega models ${sub} <id> ${sub === "add" ? "--provider <id> " : ""}[flags] (omega models --help)`,
    );
  const env = io.env ?? process.env;
  if (sub === "add" && flagValue(args, "--provider") === undefined && !raw.includes("/")) {
    throw new UsageError(
      `Usage: omega models add ${raw} --provider <id>: name the provider (openai, anthropic, … or a custom provider id).`,
    );
  }
  const layer = layerOf(args);
  const saved = await changeOverlay(layer, io, out, (overlay) => {
    const registry = loadModelRegistry(locationOf(io));
    const { provider, id } = resolveProviderFor(raw, args, registry, env, io.sessionProvider);
    const models = [...(overlay.doc.models ?? [])];
    const index = models.findIndex(
      (model) => modelKey(model.provider, model.id) === modelKey(provider, id),
    );
    if (sub === "add" && index >= 0)
      throw new UsageError(
        `${provider}/${id} is already in ${overlay.path}; change it with omega models edit ${id} --provider ${provider}.`,
      );
    const base: OverlayModel = index >= 0 ? models[index]! : { id, provider };
    const next = applyModelFlags(base, args);
    if (index >= 0) models[index] = next;
    else models.push(next);
    overlay.doc = { ...overlay.doc, models };
    return save(overlay, out) ? { provider, id, index, next, path: overlay.path } : undefined;
  });
  if (saved === undefined) return 1;
  const { provider, id, index, next } = saved;
  if (out.json)
    out.line(
      JSON.stringify({ modelRegistry: { action: sub, layer, path: saved.path, model: next } }),
    );
  else {
    const verb = index >= 0 ? "Updated" : sub === "edit" ? "Saved an override for" : "Added";
    out.line(`${verb} ${provider}/${id} in ${saved.path}`);
    out.line(`  ${describeOverlayModel(next)}`);
    if (sub === "add" && !isConnectVendor(provider))
      out.line(`  Use it: omega chat --backend ${provider} --model ${id}  (or /model in the TUI)`);
  }
  noteUntrustedProject(layer, io, out);
  return 0;
}

async function removeModel(
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const raw = positionals(args)[0];
  if (raw === undefined)
    throw new UsageError("Usage: omega models remove <id> [--provider <id>] [--project]");
  const layer = layerOf(args);
  const saved = await changeOverlay(layer, io, out, (overlay) => {
    const { provider, id } = resolveProviderFor(
      raw,
      args,
      loadModelRegistry(locationOf(io)),
      io.env ?? process.env,
      io.sessionProvider,
    );
    const models = overlay.doc.models ?? [];
    const kept = models.filter(
      (model) => modelKey(model.provider, model.id) !== modelKey(provider, id),
    );
    const removed = kept.length < models.length;
    if (removed) overlay.doc = { ...overlay.doc, models: kept };
    else {
      // Not an overlay entry here: a catalog model is hidden instead (it cannot be deleted from the catalog).
      const pattern = `${provider}/${id}`;
      const hide = overlay.doc.hide ?? [];
      if (!hide.includes(pattern)) overlay.doc = { ...overlay.doc, hide: [...hide, pattern] };
    }
    return save(overlay, out) ? { provider, id, removed, path: overlay.path } : undefined;
  });
  if (saved === undefined) return 1;
  const { provider, id } = saved;
  if (saved.removed) {
    if (out.json)
      out.line(
        JSON.stringify({
          modelRegistry: { action: "remove", layer, path: saved.path, provider, id },
        }),
      );
    else out.line(`Removed ${provider}/${id} from ${saved.path}`);
    return 0;
  }
  const pattern = `${provider}/${id}`;
  if (out.json)
    out.line(
      JSON.stringify({ modelRegistry: { action: "hide", layer, path: saved.path, pattern } }),
    );
  else
    out.line(
      `${pattern} is a catalog model, so it is now hidden (${saved.path}). omega models unhide ${pattern} shows it again.`,
    );
  return 0;
}

async function hideOrUnhide(
  sub: "hide" | "unhide",
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const pattern = positionals(args)[0];
  if (pattern === undefined)
    throw new UsageError(`Usage: omega models ${sub} <provider/model|model|glob> [--project]`);
  const layer = layerOf(args);
  const saved = await changeOverlay(layer, io, out, (overlay) => {
    const hide = overlay.doc.hide ?? [];
    if (sub === "hide") {
      overlay.doc = { ...overlay.doc, hide: hide.includes(pattern) ? hide : [...hide, pattern] };
    } else {
      const models = (overlay.doc.models ?? []).map((model) =>
        (`${model.provider}/${model.id}` === pattern || model.id === pattern) &&
        model.hidden === true
          ? { ...model, hidden: false }
          : model,
      );
      overlay.doc = { ...overlay.doc, hide: hide.filter((entry) => entry !== pattern), models };
    }
    return save(overlay, out) ? overlay.path : undefined;
  });
  if (saved === undefined) return 1;
  if (out.json)
    out.line(JSON.stringify({ modelRegistry: { action: sub, layer, path: saved, pattern } }));
  else
    out.line(
      sub === "hide"
        ? `Hidden: ${pattern} (${saved})`
        : `Shown again: ${pattern} (${saved})`,
    );
  noteUntrustedProject(layer, io, out);
  return 0;
}

async function importModels(
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const source = positionals(args)[0];
  if (source === undefined)
    throw new UsageError(
      "Usage: omega models import <https-url|file> [--format openai|openrouter|models-dev|litellm] [--provider <id>] [--source-provider <id>] [--only <glob,...>] [--dry-run]",
    );
  const formatRaw = flagValue(args, "--format");
  if (formatRaw !== undefined && !(IMPORT_FORMATS as readonly string[]).includes(formatRaw))
    throw new UsageError(`--format takes one of ${IMPORT_FORMATS.join(", ")}.`);
  const provider = flagValue(args, "--provider")?.toLowerCase();
  const sourceProvider = flagValue(args, "--source-provider");
  const only = flagValues(args, "--only")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "");
  const read = await readImportSource(source, io.fetch !== undefined ? { fetch: io.fetch } : {});
  if (!read.ok) {
    out.warn(`Import failed: ${read.error}`);
    return 1;
  }
  const mapped = mapImport(read.body, formatRaw as ImportFormat | undefined, {
    ...(provider ? { provider } : {}),
    ...(sourceProvider ? { sourceProvider } : {}),
    ...(only.length > 0 ? { only } : {}),
  });
  if (!mapped.ok) {
    out.warn(`Import failed: ${mapped.error}`);
    return 1;
  }
  const env = io.env ?? process.env;
  const registry = loadModelRegistry(locationOf(io));
  if (!knownProviderIds(registry, env).has(mapped.provider.toLowerCase())) {
    out.warn(
      `Import failed: the models would go under "${mapped.provider}", which is not a built-in or custom provider. Pass --provider <id>, or add it first: omega providers add --openai-compatible <base-url> --id ${mapped.provider}`,
    );
    return 1;
  }
  if (mapped.models.length > 5000) {
    out.warn(
      `Import failed: ${mapped.models.length} models is more than one file should carry; narrow it with --only <glob>.`,
    );
    return 1;
  }
  const layer = layerOf(args);
  const dryRun = args.includes("--dry-run");
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  const merge = (overlay: EditableOverlay): string | undefined => {
    const models = [...(overlay.doc.models ?? [])];
    const places = new Map<string, number>();
    models.forEach((entry, index) => {
      const key = modelKey(entry.provider, entry.id);
      if (!places.has(key)) places.set(key, index);
    });
    for (const model of mapped.models) {
      const key = modelKey(model.provider, model.id);
      const index = places.get(key);
      if (index === undefined) {
        places.set(key, models.length);
        models.push(model);
        added += 1;
        continue;
      }
      // The import refreshes the fields its source states; what the person set and the source does not state stays.
      const current = models[index]!;
      const merged = {
        ...current,
        ...model,
        ...(current.compaction !== undefined ? { compaction: current.compaction } : {}),
        ...(current.hidden !== undefined ? { hidden: current.hidden } : {}),
      };
      if (JSON.stringify(merged) === JSON.stringify(current)) unchanged += 1;
      else {
        models[index] = merged;
        updated += 1;
      }
    }
    if (dryRun) return overlay.path;
    overlay.doc = { ...overlay.doc, models };
    return save(overlay, out) ? overlay.path : undefined;
  };
  // A dry run writes nothing, so it takes no lock.
  let saved: string | undefined;
  if (dryRun) {
    const overlay = openOrFail(layer, io, out);
    saved = overlay === undefined ? undefined : merge(overlay);
  } else saved = await changeOverlay(layer, io, out, merge);
  if (saved === undefined) return 1;
  const receipt = {
    action: "import",
    format: mapped.format,
    from: read.from,
    provider: mapped.provider,
    layer,
    path: saved,
    dryRun,
    added,
    updated,
    unchanged,
    skipped: mapped.skipped.length,
  };
  if (out.json) out.line(JSON.stringify({ modelRegistry: receipt }));
  else {
    out.line(
      `${dryRun ? "Would import" : "Imported"} ${mapped.models.length} ${mapped.format} model(s) under ${mapped.provider}: ${added} added, ${updated} updated, ${unchanged} unchanged, ${mapped.skipped.length} skipped${dryRun ? " (dry run: nothing written)" : ` (${saved})`}`,
    );
    for (const skip of mapped.skipped.slice(0, 5)) out.line(`  skipped ${skip.id}: ${skip.reason}`);
    if (mapped.skipped.length > 5) out.line(`  … ${mapped.skipped.length - 5} more skipped`);
  }
  if (!dryRun) noteUntrustedProject(layer, io, out);
  return 0;
}

function showModel(args: readonly string[], io: ModelRegistryCommandIo, out: Out): number {
  const raw = positionals(args)[0];
  if (raw === undefined) throw new UsageError("Usage: omega models show <id> [--provider <id>]");
  const registry = loadModelRegistry(locationOf(io));
  const { provider, id } = resolveProviderFor(
    raw,
    args,
    registry,
    io.env ?? process.env,
    io.sessionProvider,
  );
  const entry = findOverlayModel(id, provider, registry);
  const inCatalog = isConnectVendor(provider) && catalogModelsForVendor(provider).includes(id);
  const compactionSettings = effectiveCompactionSettings(id, provider, registry);
  if (out.json) {
    out.line(
      JSON.stringify({
        model: { provider, id, inCatalog, overlay: entry ?? null, compaction: compactionSettings },
      }),
    );
    return 0;
  }
  out.line(`${provider}/${id}${inCatalog ? "  (in the catalog)" : ""}`);
  out.line(
    entry !== undefined
      ? `  overlay (${entry.layer}): ${describeOverlayModel(entry)}`
      : "  overlay: none (catalog values apply)",
  );
  out.line(
    `  compaction: auto-compact at ${compactionSettings.autoCompactPercent}% (forecast ${compactionSettings.forecastPercent}%) · ${compactionSettings.strategy}${compactionSettings.keepRecentTurns !== undefined ? ` · keep last ${compactionSettings.keepRecentTurns} turns` : ""} · from ${compactionSettings.source}`,
  );
  return 0;
}

function validate(io: ModelRegistryCommandIo, out: Out): number {
  const location = locationOf(io);
  const files = [readOverlayFile("global", location), readOverlayFile("project", location)];
  const untrusted = loadModelRegistry(location).files.some(
    (file) => file.layer === "project" && file.untrusted === true,
  );
  const errors = files.reduce((sum, file) => sum + file.errors.length, 0);
  if (out.json) {
    out.line(
      JSON.stringify({
        modelRegistry: {
          valid: errors === 0,
          files: files.map((file) => ({
            layer: file.layer,
            path: file.path,
            exists: file.exists,
            format: file.format,
            errors: file.errors,
            ...(file.layer === "project" && untrusted
              ? { applied: false, reason: "not trusted" }
              : {}),
          })),
        },
      }),
    );
    return errors === 0 ? 0 : 1;
  }
  for (const file of files) {
    if (!file.exists) out.line(`${file.layer}: ${file.path} (none)`);
    else if (file.errors.length === 0)
      out.line(
        `${file.layer}: ${file.path} ok (${file.doc?.models?.length ?? 0} model(s), ${Object.keys(file.doc?.providers ?? {}).length} provider(s), ${file.doc?.hide?.length ?? 0} hidden pattern(s))${file.layer === "project" && untrusted ? "; not applied: this folder is not trusted (/trust)" : ""}`,
      );
    else {
      out.line(
        `${file.layer}: ${file.path} has ${file.errors.length} error(s), so it is not applied:`,
      );
      for (const error of file.errors) out.line(`  ${error}`);
    }
  }
  if (files[1]?.errors.length === 0)
    for (const line of projectProviderProblems(loadModelRegistry(location), io.env ?? process.env))
      out.line(`  ${line}`);
  return errors === 0 ? 0 : 1;
}

/** What `omega models validate` adds for a trusted project's providers that are not in use, one line each. */
function projectProviderProblems(registry: MergedModelRegistry, env: NodeJS.ProcessEnv): string[] {
  if (registry.files.some((file) => file.untrusted === true)) return [];
  const inactive = registry.providers.flatMap((provider) => {
    const why = overlayProviderRefusal(provider, registry, env);
    return why !== undefined ? [`not used: ${provider.id}: ${why}`] : [];
  });
  return [...ignoredFieldLines(registry), ...inactive];
}

async function compaction(
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const location = locationOf(io);
  const wantsChange =
    args.includes("--reset") ||
    ["--auto-compact", "--forecast", "--strategy", "--keep-recent"].some(
      (flag) => flagValue(args, flag) !== undefined,
    );
  if (wantsChange) {
    const layer = layerOf(args);
    const saved = await changeOverlay(layer, io, out, (overlay) => {
      const next = args.includes("--reset")
        ? undefined
        : compactionFromFlags(args, overlay.doc.compaction, {
            at: "--auto-compact",
            forecast: "--forecast",
            strategy: "--strategy",
            keep: "--keep-recent",
          });
      const rest: { -readonly [K in keyof typeof overlay.doc]: (typeof overlay.doc)[K] } = {
        ...overlay.doc,
      };
      delete rest.compaction;
      overlay.doc = next !== undefined ? { ...rest, compaction: next } : rest;
      return save(overlay, out) ? overlay.path : undefined;
    });
    if (saved === undefined) return 1;
    noteUntrustedProject(layer, io, out);
  }
  const registry = loadModelRegistry(location);
  const settings = effectiveCompactionSettings(undefined, undefined, registry);
  const perModel = registry.models.filter((model) => model.compaction !== undefined);
  if (out.json) {
    out.line(
      JSON.stringify({
        compaction: {
          ...settings,
          models: perModel.map((model) => ({
            provider: model.provider,
            id: model.id,
            ...effectiveCompactionSettings(model.id, model.provider, registry),
          })),
        },
      }),
    );
    return 0;
  }
  out.line(
    `compaction: auto-compact at ${settings.autoCompactPercent}% of the context window (forecast at ${settings.forecastPercent}%) · strategy ${settings.strategy}${settings.keepRecentTurns !== undefined ? ` · keep last ${settings.keepRecentTurns} turns` : ""} · from ${settings.source}`,
  );
  for (const model of perModel) {
    const own = effectiveCompactionSettings(model.id, model.provider, registry);
    out.line(
      `  ${model.provider}/${model.id}: at ${own.autoCompactPercent}% (forecast ${own.forecastPercent}%) · ${own.strategy}${own.keepRecentTurns !== undefined ? ` · keep ${own.keepRecentTurns}` : ""}`,
    );
  }
  out.line(
    "Change: omega models compaction --auto-compact 85 --strategy tool-gist · per model: omega models edit <id> --compact-at 80 · /compact <focus> folds now",
  );
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------
// omega providers add --openai-compatible | discover | remove <custom id>
// ---------------------------------------------------------------------------------------------------------------

/** Whether `omega providers <args>` is one of this module's forms (the rest go to the account commands). */
export function isProvidersRegistryInvocation(
  args: readonly string[],
  io: ModelRegistryCommandIo = {},
): boolean {
  const sub = args[0];
  if (sub === "add")
    return (
      args.includes("--openai-compatible") ||
      args.some((arg) => arg.startsWith("--openai-compatible="))
    );
  if (sub === "discover" || sub === "confirm") return true;
  if (sub === "edit") {
    const id = args[1];
    return id !== undefined && loadModelRegistry(locationOf(io)).providers.some((provider) => provider.id === id);
  }
  if (sub === "remove" || sub === "rm") {
    const id = args[1];
    return (
      id !== undefined &&
      loadModelRegistry(locationOf(io)).providers.some((provider) => provider.id === id)
    );
  }
  return false;
}

/** A provider id from a base URL: `api.together.xyz` -> `together`, `127.0.0.1:8000` -> `local-8000`. */
export function providerIdFromBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (isLoopbackHost(url.hostname))
    return `local-${url.port || (url.protocol === "https:" ? "443" : "80")}`;
  const labels = url.hostname
    .toLowerCase()
    .split(".")
    .filter((label) => label !== "" && label !== "api" && label !== "www");
  const core = labels.length > 1 ? labels.slice(0, -1) : labels;
  const id =
    core
      .join("-")
      .replace(/[^a-z0-9._-]/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "custom";
  return isConnectVendor(id) || isReservedBackendName(id) ? `${id}-custom` : id;
}

export async function providersRegistryCommand(
  args: readonly string[],
  io: ModelRegistryCommandIo = {},
): Promise<number> {
  const out = outFor(io, args);
  try {
    switch (args[0]) {
      case "add":
        return await addProvider(args, io, out);
      case "edit":
        return await editProvider(args, io, out, io.env ?? process.env);
      case "confirm":
        return confirmProvider(args, io, out);
      case "discover":
        return await discoverCommand(args, io, out);
      case "remove":
      case "rm":
        return await removeProvider(args, io, out);
      default:
        out.warn(PROVIDERS_REGISTRY_USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      out.warn(error.message);
      return 2;
    }
    throw error;
  }
}

async function readAllStdin(): Promise<string> {
  return readStdinBounded(process.stdin);
}

function parseHeaders(
  args: readonly string[],
): Record<string, string | { env: string }> | undefined {
  const values = flagValues(args, "--header");
  if (values.length === 0) return undefined;
  const headers: Record<string, string | { env: string }> = {};
  for (const value of values) {
    const eq = value.indexOf("=");
    if (eq <= 0)
      throw new UsageError(
        "--header takes Name=Value or Name=env:VARIABLE. The value given has no name before a =.",
      );
    const name = value.slice(0, eq).trim();
    const raw = value.slice(eq + 1);
    headers[name] = raw.startsWith("env:") ? { env: raw.slice(4) } : raw;
  }
  return headers;
}

const PROVIDER_ID_SHAPE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESERVED_PROVIDER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** What became of the stored key that a removed or replaced entry named. */
interface SettledKey {
  readonly removed: boolean;
  /** The account that stays, and why; `error` when the key file could not be read or changed. */
  readonly kept?: { readonly account: string; readonly why: string; readonly error?: string };
}

/**
 * Settle the stored key of an entry that is gone from `overlayPath`. One stored for the person's own file goes with its
 * entry: a stored key serves only the provider it was stored for, and a project's file cannot use one, so a project that
 * names it has no say. A project's entry only names a key, so nothing is deleted with it. Never throws: the entry is gone
 * by now, so a key file that is locked or broken is reported with the account that is still in it.
 */
async function settleStoredKey(
  input: {
    readonly id: string;
    readonly credential: string;
    readonly layer: OverlayLayer;
    readonly overlayPath: string;
    readonly store: OmegaProviderStore;
  },
  io: ModelRegistryCommandIo,
): Promise<SettledKey> {
  const { id, layer, store } = input;
  const failed = (account: string, error: unknown, why: (reason: string) => string): SettledKey => {
    const reason = printedText(error instanceof Error ? error.message : String(error));
    return { removed: false, kept: { account, why: why(reason), error: reason } };
  };
  let account: Awaited<ReturnType<OmegaProviderStore["account"]>>;
  try {
    account = await store.account(input.credential);
  } catch (error) {
    return failed(
      input.credential,
      error,
      (reason) => `the key file could not be read, so it may still be stored: ${reason}`,
    );
  }
  if (account === undefined || account.providerId !== id) return { removed: false };
  const { id: stored } = account;
  const kept = (why: string): SettledKey => ({ removed: false, kept: { account: stored, why } });
  const howToDelete = `omega providers remove ${stored} deletes it`;
  if (layer === "project") {
    const own = readOverlayFile("global", locationOf(io)).path;
    const use = overlayUseOfStoredKey(path.dirname(own), id, stored);
    if (use === "used") return kept(`your own provider ${id} uses it`);
    if (use === "unreadable")
      return kept(
        `your own ${printedText(own)} could not be read, so your own provider ${id} may still use it (omega models validate)`,
      );
  }
  const owner = account.meta?.overlayPath;
  if (owner !== undefined && path.resolve(owner) !== path.resolve(input.overlayPath)) {
    const use = overlayUseOfStoredKey(path.dirname(owner), id, stored);
    const storedFor = `it was stored for ${printedText(owner)}, which`;
    // Only a key that nothing names any more comes with the command that deletes it.
    if (use === "used") return kept(`${storedFor} still uses it`);
    if (use === "unreadable") return kept(`${storedFor} could not be read, so it may still be in use`);
    return kept(
      `${storedFor} ${use === "missing" ? "is not there any more" : "no longer uses it"}; ${howToDelete}`,
    );
  }
  if (layer === "project") return kept(`a project's entry only names a key; ${howToDelete}`);
  try {
    return { removed: await store.removeAccount(stored) };
  } catch (error) {
    return failed(
      stored,
      error,
      (reason) => `it is still stored, because it could not be deleted (${reason}); ${howToDelete}.`,
    );
  }
}

/** The kept key in a JSON receipt. */
function keptKeyFields({ kept }: SettledKey): Record<string, string> {
  return {
    ...(kept !== undefined ? { keptCredential: kept.account } : {}),
    ...(kept?.error !== undefined ? { credentialError: kept.error } : {}),
  };
}

/** A path or an error's text on a terminal line: no control, bidi or invisible characters. */
function printedText(text: string): string {
  return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " ");
}

function sayKeptKey({ kept }: SettledKey, out: Out): void {
  if (kept === undefined) return;
  const { account, why, error } = kept;
  if (error === undefined)
    out.line(`  The stored key of the entry was kept (account ${account}): ${why}.`);
  else out.warn(`  The stored key of the entry was not deleted (account ${account}): ${why}`);
}

async function addProvider(
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const env = io.env ?? process.env;
  const baseUrl = (flagValue(args, "--openai-compatible") ?? "").trim();
  if (baseUrl === "") throw new UsageError(`Usage: ${PROVIDERS_REGISTRY_USAGE.split("\n")[0]}`);
  const problem = baseUrlCharacterProblem(baseUrl) ?? baseUrlProblem(baseUrl);
  if (problem !== undefined) throw new UsageError(`--openai-compatible ${problem}.`);
  const host = new URL(baseUrl).hostname;
  const id = (flagValue(args, "--id") || providerIdFromBaseUrl(baseUrl)).toLowerCase();
  if (!regExpTest(PROVIDER_ID_SHAPE, id) || RESERVED_PROVIDER_KEYS.has(id))
    throw new UsageError(
      `Invalid provider id "${id}": use lower-case letters, digits, ".", "_" or "-" (at most 64 characters).`,
    );
  if (isReservedBackendName(id))
    throw new UsageError(
      `"${id}" is reserved for one of Omega's own chat backends (${RESERVED_BACKEND_NAMES.join(", ")}); pick another with --id.`,
    );
  if (isConnectVendor(id))
    throw new UsageError(`"${id}" is a built-in provider id; pick another with --id.`);
  if (
    loadCustomProviders(env).some(
      (provider) => provider.id.toLowerCase() === id && provider.source === undefined,
    )
  ) {
    throw new UsageError(`"${id}" is already defined in providers.json; pick another --id.`);
  }
  const authEnv = flagValue(args, "--auth-env");
  const keyStdin = args.includes("--key-stdin");
  const keyless = args.includes("--keyless");
  if ([authEnv !== undefined, keyStdin, keyless].filter(Boolean).length > 1)
    throw new UsageError("Pick one of --auth-env NAME, --key-stdin or --keyless.");
  if (authEnv !== undefined && !isEnvironmentVariableName(authEnv))
    throw new UsageError(
      "--auth-env takes an environment variable NAME such as MY_PROVIDER_API_KEY (never the key itself).",
    );
  if (authEnv === undefined && !keyStdin && !keyless && !isLoopbackHost(host)) {
    throw new UsageError(
      "Say how this provider authenticates: --auth-env NAME (the key stays in your environment), --key-stdin (stored in Omega's secret store), or --keyless.",
    );
  }
  const layer = layerOf(args);
  // Asked before a key is read, and again on the file as it is when the entry is saved.
  const existingIn = (overlay: EditableOverlay): OverlayProvider | undefined => {
    const existing = overlay.doc.providers?.[id];
    if (existing !== undefined && !args.includes("--replace"))
      throw new UsageError(
        `"${id}" is already in ${overlay.path}; pass --replace to redefine it, or pick another --id.`,
      );
    return existing;
  };
  const before = openOrFail(layer, io, out);
  if (before === undefined) return 1;
  existingIn(before);
  const headers = parseHeaders(args);
  if (layer === "project") {
    if (keyStdin)
      throw new UsageError(
        "A stored key is used only by a provider in your own models.json: drop --project, or name a variable with --auth-env NAME.",
      );
    const conflict = projectProviderConflict(
      id,
      {
        ...(authEnv !== undefined ? { auth: { env: authEnv } } : {}),
        ...(headers !== undefined ? { headers } : {}),
      },
      loadModelRegistry(locationOf(io)),
      env,
    );
    if (conflict !== undefined) throw new UsageError(`Not added to the project: ${conflict}.`);
  }
  const store = io.store ?? new OmegaProviderStore({ env });
  let key: string | undefined;
  let strippedBearer = false;
  if (keyStdin) {
    let raw: string;
    if (io.readStdin !== undefined) {
      raw = (await io.readStdin()).trim();
    } else if (io.prompt !== undefined || (io.isTty ?? Boolean(process.stdin.isTTY))) {
      const { readLine, closeInteractivePrompt, PromptInterruptedError } = await import("./auth-command.js");
      try {
        raw = (await (io.prompt ?? readLine)("Paste API key (input hidden): ", { masked: true })).trim();
      } catch (error) {
        if (error instanceof PromptInterruptedError) {
          out.warn("Cancelled; nothing stored.");
          return error.signal === "SIGINT" ? 130 : 1;
        }
        throw error;
      } finally {
        if (io.prompt === undefined) closeInteractivePrompt();
      }
    } else {
      raw = (await readAllStdin()).trim();
    }
    if (/^bearer\s+/iu.test(raw)) {
      raw = raw.replace(/^bearer\s+/iu, "").trim();
      strippedBearer = true;
    }
    if (raw === "")
      throw new UsageError(
        'No key on stdin. Pipe it in: printf %s "$KEY" | omega providers add --openai-compatible <url> --key-stdin',
      );
    key = raw;
  }
  const label = flagValue(args, "--label");
  const defaultModel = flagValue(args, "--default-model");
  let credential = undefined as string | undefined;
  const saved = await changeOverlay(layer, io, out, async (overlay) => {
    const existing = existingIn(overlay);
    if (key !== undefined) {
      const account = await store.addAccount({
        providerId: id,
        label: `${flagValue(args, "--label") || id} key`,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(key, `${id}-api-key`) },
        makeDefault: layer !== "project",
        meta: { overlayPath: path.resolve(overlay.path), layer },
      });
      credential = account.id;
    }
    const provider: OverlayProvider = {
      ...(label ? { label } : {}),
      baseUrl: withoutTrailingSlashes(baseUrl),
      ...(authEnv !== undefined
        ? { auth: { env: authEnv } }
        : credential !== undefined
          ? { auth: { credential } }
          : { auth: { none: true as const } }),
      ...(headers !== undefined ? { headers } : {}),
      ...(defaultModel ? { defaultModel } : {}),
    };
    overlay.doc = {
      ...overlay.doc,
      providers: { ...(overlay.doc.providers ?? {}), [id]: provider },
    };
    return save(overlay, out) ? { existing, provider, path: overlay.path } : undefined;
  });
  if (saved === undefined) {
    if (credential !== undefined) {
      try {
        await store.removeAccount(credential);
      } catch (error) {
        const reason = printedText(error instanceof Error ? error.message : String(error));
        out.warn(
          `  The new key is still stored, because it could not be deleted (${reason}); omega providers remove ${credential} deletes it.`,
        );
      }
    }
    return 1;
  }
  const { existing, provider } = saved;
  const changedSince = layer === "project" && !confirmOwnAddition(id, provider, io, env);
  if (changedSince)
    out.warn(
      `  The project's entry for ${id} changed after this command saved it, so it is not confirmed; Omega asks about it in chat.`,
    );
  const previousCredential =
    existing?.auth !== undefined && "credential" in existing.auth ? existing.auth.credential : undefined;
  const previousKey: SettledKey =
    previousCredential !== undefined && previousCredential !== credential
      ? await settleStoredKey(
          { id, credential: previousCredential, layer, overlayPath: saved.path, store },
          io,
        )
      : { removed: false };
  const switchedToKeyless =
    existing !== undefined &&
    existing.auth !== undefined &&
    !("none" in existing.auth) &&
    authEnv === undefined &&
    credential === undefined &&
    !keyless;
  const authText =
    authEnv !== undefined
      ? `key from $${authEnv}`
      : credential !== undefined
        ? `key stored as ${credential}`
        : "keyless";
  if (!out.json) {
    out.line(`Added provider ${id} (${connectedAddress(provider.baseUrl)}, ${authText}) to ${saved.path}`);
    if (strippedBearer) {
      out.warn("Note: stripped leading \"Bearer \" prefix from the pasted key.");
    }
    if (switchedToKeyless) {
      out.warn(
        `Warning: replaced ${id} without an auth flag, so it is now keyless (pass --key-stdin or --auth-env NAME to authenticate).`,
      );
    }
    if (credential !== undefined) {
      out.line(
        `  Key stored in plain text (mode 0600) in ${store.file}; pass --auth-env NAME to keep keys in your environment.`,
      );
    }
    sayKeptKey(previousKey, out);
    if (authEnv !== undefined && !env[authEnv]?.trim())
      out.line(`  Note: $${authEnv} is not set in this shell; set it before chatting.`);
    noteUntrustedProject(layer, io, out);
  }
  let discovered: DiscoverResult | undefined;
  if (args.includes("--discover")) {
    discovered = await discover(id, io, out, layer);
    if (discovered === undefined) {
      if (out.json)
        out.line(
          JSON.stringify({
            modelRegistry: {
              action: "provider-add",
              id,
              layer,
              path: saved.path,
              auth: authText,
              ...(changedSince ? { confirmed: false } : {}),
              ...keptKeyFields(previousKey),
              discover: { ok: false },
            },
          }),
        );
      return 1;
    }
  } else if (!out.json) {
    out.line(
      `  Next: omega providers discover ${id}  (or omega models add <model> --provider ${id} --context <tokens>)`,
    );
  }
  if (out.json)
    out.line(
      JSON.stringify({
        modelRegistry: {
          action: "provider-add",
          id,
          layer,
          path: saved.path,
          auth: authText,
          ...(changedSince ? { confirmed: false } : {}),
          ...keptKeyFields(previousKey),
          ...(discovered !== undefined ? { discover: discovered } : {}),
        },
      }),
    );
  return 0;
}

/**
 * `omega providers add --project` typed by the person is their confirmation of that one provider. Under an Omega tool
 * call it is a model's edit, so the provider waits for the person's answer like any other change to the file. False when
 * the file no longer holds the entry this command saved: nothing is confirmed then.
 */
function confirmOwnAddition(
  id: string,
  saved: OverlayProvider,
  io: ModelRegistryCommandIo,
  env: NodeJS.ProcessEnv,
): boolean {
  if (omegaToolCallContext(env, processAncestry()) !== undefined) return true;
  const workspaceRoot = loadModelRegistry(locationOf(io)).projectRoot;
  return confirmSavedProjectProvider({ workspaceRoot, id, saved, env });
}

async function editProvider(args: readonly string[], io: ModelRegistryCommandIo, out: Out, env: NodeJS.ProcessEnv): Promise<number> {
  const id = positionals(args)[0];
  if (id === undefined) throw new UsageError("Usage: omega providers edit <id> [--openai-compatible <base-url>] [--label <text>] [--header Name=Value] [--default-model <id>]");
  const layer = layerOf(args);
  const saved = await changeOverlay(layer, io, out, (overlay) => {
    const existing = overlay.doc.providers?.[id];
    if (existing === undefined) throw new UsageError(`No custom provider "${id}" in ${overlay.path}.`);
    const baseUrl = (flagValue(args, "--openai-compatible") ?? flagValue(args, "--base-url"))?.trim();
    if (baseUrl !== undefined && baseUrl !== "") {
      const problem = baseUrlCharacterProblem(baseUrl) ?? baseUrlProblem(baseUrl);
      if (problem !== undefined) throw new UsageError(`--openai-compatible ${problem}.`);
    }
    const label = flagValue(args, "--label");
    const headers = parseHeaders(args);
    const defaultModel = flagValue(args, "--default-model");
    if (baseUrl === undefined && label === undefined && headers === undefined && defaultModel === undefined) {
      throw new UsageError("Provide --openai-compatible, --label, --header or --default-model to change.");
    }
    if (label !== undefined && label.trim() === "") throw new UsageError("--label needs a value.");
    if (defaultModel !== undefined && defaultModel.trim() === "") throw new UsageError("--default-model needs a value.");
    const provider: OverlayProvider = {
      ...existing,
      ...(baseUrl !== undefined && baseUrl !== "" ? { baseUrl: withoutTrailingSlashes(baseUrl) } : {}),
      ...(label !== undefined ? { label: label.trim() } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(defaultModel !== undefined ? { defaultModel: defaultModel.trim() } : {}),
    };
    if (layer === "project") {
      const conflict = projectProviderConflict(id, provider, loadModelRegistry(locationOf(io)), env);
      if (conflict !== undefined) throw new UsageError(`Not changed in the project: ${conflict}.`);
    }
    overlay.doc = { ...overlay.doc, providers: { ...(overlay.doc.providers ?? {}), [id]: provider } };
    return save(overlay, out) ? { provider, path: overlay.path } : undefined;
  });
  if (saved === undefined) return 1;
  if (out.json) out.line(JSON.stringify({ modelRegistry: { action: "provider-edit", id, layer, path: saved.path, provider: saved.provider } }));
  else {
    out.line(`Updated provider ${id} in ${saved.path}`);
    // An edit confirms nothing: the entry may be one the person never answered for. One that connects otherwise now waits.
    if (layer === "project" && unconfirmedProjectProviders(loadModelRegistry(locationOf(io)).projectRoot, env).some((entry) => entry.id === id))
      out.line(`  It is not in use now: ${PROJECT_PROVIDER_UNCONFIRMED}.`);
    noteUntrustedProject(layer, io, out);
  }
  return 0;
}

/**
 * `omega providers confirm <id> --base-url <address>`: the person's yes to one provider of the project's file, for a
 * script that has no terminal to ask at. It is refused when the file has another address, and under a tool call.
 */
function confirmProvider(args: readonly string[], io: ModelRegistryCommandIo, out: Out): number {
  const env = io.env ?? process.env;
  const id = positionals(args)[0];
  const given = flagValue(args, "--base-url")?.trim() ?? "";
  if (id === undefined || given === "")
    throw new UsageError("Usage: omega providers confirm <id> --base-url <address> [--json]");
  const problem = baseUrlCharacterProblem(given) ?? baseUrlProblem(given);
  if (problem !== undefined) throw new UsageError(`--base-url ${problem}.`);
  const refuse = (reason: string): number => {
    if (out.json)
      out.line(
        JSON.stringify({ modelRegistry: { action: "provider-confirm", id, ok: false, reason } }),
      );
    out.warn(`Not confirmed: ${reason}.`);
    return 1;
  };
  const underToolCall = omegaToolCallContext(env, processAncestry());
  if (underToolCall !== undefined)
    return refuse(
      `this runs under an Omega tool call (${underToolCall}), and where a provider connects is for you to confirm, not a model`,
    );
  const workspaceRoot = loadModelRegistry(locationOf(io)).projectRoot;
  const entry = projectProviderEntries(workspaceRoot, env).find((candidate) => candidate.id === id);
  if (entry === undefined)
    return refuse(`this project's .omega/models.json asks to confirm no provider "${id}"`);
  if (entry.conflict !== undefined) return refuse(entry.conflict);
  if (connectedAddress(given) !== entry.baseUrl)
    return refuse(
      `${id} connects to ${entry.baseUrl} in this project's .omega/models.json, not to ${connectedAddress(given)}`,
    );
  if (!confirmProjectProviders({ workspaceRoot, entries: [entry], save: true, env }))
    return refuse("the Omega home could not be written");
  if (out.json)
    out.line(
      JSON.stringify({
        modelRegistry: {
          action: "provider-confirm",
          id,
          ok: true,
          baseUrl: entry.baseUrl,
          variables: entry.variables,
        },
      }),
    );
  else out.line(`Confirmed: ${projectProviderLine(entry)}`);
  noteUntrustedProject("project", io, out);
  return 0;
}

interface DiscoverResult {
  readonly ok: true;
  readonly models: number;
  readonly added: number;
  readonly updated: number;
}

/** GET `<baseUrl>/models` with the provider's own key and file what it serves. Returns undefined (and says why) on failure. */
async function discover(
  id: string,
  io: ModelRegistryCommandIo,
  out: Out,
  preferLayer?: OverlayLayer,
): Promise<DiscoverResult | undefined> {
  const env = io.env ?? process.env;
  const registry = loadModelRegistry(locationOf(io));
  const provider = registry.providers.find((entry) => entry.id === id);
  if (provider === undefined) {
    out.warn(
      `No custom provider "${id}" in models.json (omega providers list). Built-in providers are refreshed from their catalogs.`,
    );
    return undefined;
  }
  const refusal = overlayProviderRefusal(provider, registry, env);
  if (refusal !== undefined) {
    out.warn(`Not discovering ${id}: it is ${refusal}.`);
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(provider.headers ?? {})) {
    const resolved = typeof value === "string" ? value : env[value.env];
    if (resolved) headers[name] = resolved;
  }
  const auth = provider.auth;
  if (auth !== undefined && "env" in auth) {
    const key = env[auth.env]?.trim();
    if (!key) {
      out.warn(`Not discovering ${id}: $${auth.env} is not set.`);
      return undefined;
    }
    headers.authorization = `Bearer ${key}`;
  } else if (auth !== undefined && "credential" in auth) {
    const store = io.store ?? new OmegaProviderStore({ env });
    const account = await store.account(auth.credential);
    const material =
      account !== undefined && account.providerId === id
        ? await store.resolveSecret(auth.credential)
        : undefined;
    if (material === undefined || material.kind !== "api-key") {
      out.warn(
        `Not discovering ${id}: its stored credential ${auth.credential} was not found for this provider.`,
      );
      return undefined;
    }
    headers.authorization = `Bearer ${material.secret.reveal()}`;
  }
  const layer = preferLayer ?? provider.layer;
  const asked = readOverlayFile(layer, locationOf(io)).doc?.providers?.[id];
  const url = `${provider.baseUrl}/models`;
  const read = await readImportSource(url, {
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
    headers,
    allowLoopbackHttp: true,
  });
  if (!read.ok) {
    out.warn(`Discover failed for ${id} (GET ${url}): ${read.error}`);
    return undefined;
  }
  const mapped = mapOpenAIModels(read.body, { provider: id });
  if (!mapped.ok) {
    out.warn(`Discover failed for ${id}: ${mapped.error}`);
    return undefined;
  }
  const found = mapped.models;
  const saved = await changeOverlay(layer, io, out, (overlay) => {
    const own = overlay.doc.providers?.[id];
    if (own?.baseUrl !== asked?.baseUrl) {
      out.warn(
        `Not saved: ${id} was changed or removed in ${overlay.path} while its models were being read. Run it again.`,
      );
      return undefined;
    }
    const models = [...(overlay.doc.models ?? [])];
    let added = 0;
    let updated = 0;
    for (const model of found) {
      const index = models.findIndex(
        (entry) => modelKey(entry.provider, entry.id) === modelKey(id, model.id),
      );
      if (index < 0) {
        models.push(model);
        added += 1;
      } else if (model.contextWindow !== undefined && models[index]!.contextWindow === undefined) {
        models[index] = { ...models[index]!, contextWindow: model.contextWindow };
        updated += 1;
      }
    }
    const providers = { ...(overlay.doc.providers ?? {}) };
    if (own !== undefined && own.defaultModel === undefined && found[0] !== undefined)
      providers[id] = { ...own, defaultModel: found[0].id };
    overlay.doc = { ...overlay.doc, models, providers };
    return save(overlay, out) ? { added, updated, path: overlay.path } : undefined;
  });
  if (saved === undefined) return undefined;
  const { added, updated } = saved;
  if (!out.json)
    out.line(
      `Discovered ${mapped.models.length} model(s) at ${url}: ${added} added, ${updated} updated (${saved.path})`,
    );
  return { ok: true, models: mapped.models.length, added, updated };
}

async function discoverCommand(
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const id = positionals(args)[0];
  if (id === undefined) throw new UsageError("Usage: omega providers discover <id>");
  const result = await discover(id, io, out);
  if (out.json)
    out.line(
      JSON.stringify({ modelRegistry: { action: "discover", id, ...(result ?? { ok: false }) } }),
    );
  return result !== undefined ? 0 : 1;
}

async function removeProvider(
  args: readonly string[],
  io: ModelRegistryCommandIo,
  out: Out,
): Promise<number> {
  const id = positionals(args)[0];
  if (id === undefined) throw new UsageError("Usage: omega providers remove <id>");
  const registry = loadModelRegistry(locationOf(io));
  const provider = registry.providers.find((entry) => entry.id === id);
  if (provider === undefined) throw new UsageError(`No custom provider "${id}" in models.json.`);
  const layer = args.includes("--project")
    ? "project"
    : args.includes("--global")
      ? "global"
      : provider.layer;
  const saved = await changeOverlay(layer, io, out, (overlay) => {
    const own = overlay.doc.providers?.[id];
    if (own === undefined) throw new UsageError(`"${id}" is not in ${overlay.path}.`);
    const providers = { ...(overlay.doc.providers ?? {}) };
    delete providers[id];
    const models = (overlay.doc.models ?? []).filter(
      (model) => model.provider.toLowerCase() !== id,
    );
    const removedModels = (overlay.doc.models?.length ?? 0) - models.length;
    overlay.doc = { ...overlay.doc, providers, models };
    return save(overlay, out) ? { own, removedModels, path: overlay.path } : undefined;
  });
  if (saved === undefined) return 1;
  const { own, removedModels } = saved;
  const key: SettledKey =
    own.auth !== undefined && "credential" in own.auth
      ? await settleStoredKey(
          {
            id,
            credential: own.auth.credential,
            layer,
            overlayPath: saved.path,
            store: io.store ?? new OmegaProviderStore({ env: io.env ?? process.env }),
          },
          io,
        )
      : { removed: false };
  if (out.json)
    out.line(
      JSON.stringify({
        modelRegistry: {
          action: "provider-remove",
          id,
          layer,
          path: saved.path,
          removedModels,
          removedCredential: key.removed,
          ...keptKeyFields(key),
        },
      }),
    );
  else {
    out.line(
      `Removed provider ${id} and ${removedModels} model(s) from ${saved.path}${key.removed ? "; its stored key was deleted" : ""}.`,
    );
    sayKeptKey(key, out);
  }
  // The key had to go with the person's own entry; with a project's entry nothing was left to do.
  return layer === "global" && key.kept?.error !== undefined ? 1 : 0;
}

/** One line per part of a project entry that would have changed the person's own provider: theirs is used. */
function ignoredFieldLines(registry: MergedModelRegistry): string[] {
  return registry.ignoredCapabilities.map(
    ({ id, fields }) =>
      `not used: ${fields.join(", ")} in the project's entry for ${id}: only your own models.json sets ${fields.length === 1 ? "it" : "them"} for your provider`,
  );
}

/** The `omega providers list` section for custom providers (empty when the overlay defines none). */
export function customProvidersListLines(io: ModelRegistryCommandIo = {}): string[] {
  const env = io.env ?? process.env;
  const registry = loadModelRegistry(locationOf(io));
  if (registry.providers.length === 0 && registry.errors.length === 0) return [];
  const lines = ["", "Custom providers (models.json):"];
  for (const provider of registry.providers) {
    const auth =
      provider.auth === undefined || "none" in provider.auth
        ? "keyless"
        : "env" in provider.auth
          ? `env ${provider.auth.env}`
          : `stored ${provider.auth.credential}`;
    const models = registry.models.filter(
      (model) => model.provider.toLowerCase() === provider.id,
    ).length;
    const inactive = overlayProviderInactiveReason(provider, registry, env);
    const inHeaders =
      provider.headers !== undefined ? providerVariables({ headers: provider.headers }) : [];
    const headers = inHeaders.length > 0 ? `  headers read ${inHeaders.join(", ")}` : "";
    lines.push(
      `    ${provider.id}  ${connectedAddress(provider.baseUrl)}  ${auth}${headers}  ${models} model(s)  [${provider.layer}]${inactive !== undefined ? `  inactive: ${inactive}` : ""}`,
    );
  }
  for (const line of ignoredFieldLines(registry)) lines.push(`    ${line}`);
  for (const error of registry.errors) lines.push(`    error: ${error}`);
  return lines;
}

/** The JSON for `omega providers list --json` custom providers (undefined when there are none). */
export function customProvidersListJson(
  io: ModelRegistryCommandIo = {},
): readonly Record<string, unknown>[] | undefined {
  const env = io.env ?? process.env;
  const registry = loadModelRegistry(locationOf(io));
  if (registry.providers.length === 0) return undefined;
  return registry.providers.map((provider) => {
    const inactive = overlayProviderInactiveReason(provider, registry, env);
    return {
      id: provider.id,
      baseUrl: provider.baseUrl,
      auth:
        provider.auth === undefined || "none" in provider.auth
          ? { kind: "keyless" }
          : "env" in provider.auth
            ? { kind: "env", env: provider.auth.env }
            : { kind: "stored", credential: provider.auth.credential },
      layer: provider.layer,
      models: registry.models
        .filter((model) => model.provider.toLowerCase() === provider.id)
        .map((model) => model.id),
      ...(inactive !== undefined ? { inactive } : {}),
    };
  });
}
