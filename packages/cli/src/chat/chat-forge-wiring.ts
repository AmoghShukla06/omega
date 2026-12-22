/**
 * The persistent forge of `omega chat --forge-tools`, built by `createChatForgeWiring` for `createChatOmegaRuntime`.
 *
 * What the chat's forge has now:
 * - A store: `<workspace>/.omega/forged-tools.json`, or `--forged-tool-store <path>`. Tools adopted in one session
 *   are restored at the next start. The file is shared with the team-written tools of the full-screen terminal
 *   (forged-tools-store.ts): this store reads and writes only the forge's own records (their `protocol` field) and
 *   keeps every other entry as it is. A `--forged-tool-store` file that is already a versioned store
 *   (`omega code-worker`'s shared format) is opened as one, so it is never overwritten with another format.
 * - A tool-health ledger beside the store (`forged-tool-health.json`), with self-heal on: `improve_tool` repairs a
 *   forged tool whose recorded calls mostly failed (at least `CHAT_FORGE_UNHEALTHY_MIN_CALLS` of them) and saves the
 *   repaired version over the old one.
 * - An approval policy on every forged tool (`forgedToolApproval`, on-risk): risk high, destructive, open-world, so
 *   every call of a forged or restored tool reaches the chat's approval gate.
 * - `forge_tool` and `improve_tool` ask through the same high-risk chat gate in every directory: they write, test
 *   model-written code. Only explicit improve_tool calls repair or retire; forge() never runs a health pass.
 *   Explicit full access approves; nobody to answer refuses. Each improve_tool call names exactly one tool.
 * - `--forge-governed`: adoption through the promotion kernel (chat/forge-governed-wiring.ts), its ledger beside the
 *   store. A governed forge keeps plain bodies in this process, as `omega code-worker`'s does.
 * - `tool_search`: every tool the forge holds is added to the chat's search index at start and after each forge or
 *   repair (`attachToolSearch`).
 * - `/forge` reads `chatForgeStatusOf(forge)`.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatForgeRepairRecorder } from "./chat-forge-receipts.js";
import { chatForgeNameRefusal, type ChatForgeNameRegistry } from "./chat-forge-name-guard.js";
import { ChatForgeHealthLedger, createNamedChatImproveTool } from "./chat-forge-health.js";
import path from "node:path";
import {
  FileToolHealthStore,
  OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL,
  RuntimeToolForge,
  VersionedFileForgedToolStore,
  createDiagnoseFromProvider,
  createForgeTool,
  createIterativeCodegenFromProvider,
  forgedToolRecordFromJson,
  forgedToolRecordToJson,
  isUnhealthy,
  readJsonFileSoft,
  writeFileAtomicSync,
  type AgentSpec,
  type CorruptStoreFileError,
  type ForgedToolRecord,
  type ForgedToolStore,
  type MemoryEmbedder,
  type ModelProvider,
  type RuntimeToolForgeOptions,
  type ToolApprovalHandler,
  type ToolApprovalPolicy,
  type ToolCall,
  type ToolDefinition,
  type ToolForgeInput,
  type ToolForgeResult,
  type ToolHealthRecord
} from "@omega/core";
import { resolveForgeEmbedder } from "../forge-embedder-consent.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { chatForgeGovernedRequested, resolveChatForgeGovernedAdmission } from "./forge-governed-wiring.js";
import { chatForgeSandboxOptions, resolveChatForgeInProcess } from "./forge-sandbox.js";
import { workspaceOmegaStoresTrusted } from "./scheduler-store.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";
/** The store's file name under `<workspace>/.omega/`. */
export const CHAT_FORGED_TOOL_STORE_FILE = "forged-tools.json";
/** The tool-health ledger's file name, beside the store. */
export const CHAT_FORGED_TOOL_HEALTH_FILE = "forged-tool-health.json";
/** The fewest recorded calls before `improve_tool` acts on a tool (the core default is 5). */
export const CHAT_FORGE_UNHEALTHY_MIN_CALLS = 3;
/** Historical standalone refusal text; integrated chat uses the approval gate. */
export const CHAT_FORGE_REDUCED_REFUSAL = "forging is off in a reduced directory: it runs model-written code";
/** The forge controls that run model-written code when called. */
export const CHAT_FORGE_CONTROL_TOOL_NAMES: readonly string[] = Object.freeze(["forge_tool", "improve_tool"]);

/** `trusted` (the trust predicate allows relaxations) or `reduced` (every other state: decided reduced, undecided, or a log that does not verify). */
export type ChatForgeDirectoryPosture = "trusted" | "reduced";

/** The directory's trust posture as the forge reads it, fresh on every call, through the one trust predicate. */
export function chatForgeDirectoryPosture(input: { readonly workspaceRoot: string; readonly env?: NodeJS.ProcessEnv }): ChatForgeDirectoryPosture {
  return directoryTrustAllowsRelaxations(input) ? "trusted" : "reduced";
}

/** `--forged-tool-store <path>` (relative to the workspace), else `<workspace>/.omega/forged-tools.json`. */
export function resolveChatForgedToolStorePath(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env
): { readonly path: string; readonly explicit: boolean } {
  const at = args.indexOf("--forged-tool-store");
  const value = at >= 0 ? args[at + 1] : undefined;
  if (value !== undefined && value.trim().length > 0 && !value.startsWith("--")) {
    return { path: path.resolve(workspaceRoot, value.trim()), explicit: true };
  }
  const chatStateDir = env.OMEGA_CHAT_STATE_DIR?.trim();
  if (chatStateDir !== undefined && chatStateDir.length > 0) {
    return { path: path.join(path.resolve(chatStateDir), CHAT_FORGED_TOOL_STORE_FILE), explicit: false };
  }
  return { path: path.join(workspaceRoot, ".omega", CHAT_FORGED_TOOL_STORE_FILE), explicit: false };
}

/** The policy every tool the chat's forge attaches asks under (see `attachedToolAnnotations` in core). */
export function chatForgedToolApproval(inProcess: boolean): ToolApprovalPolicy {
  return {
    mode: "on-risk",
    reason: inProcess
      ? "A forged tool runs model-written code inside this chat process, in a context with no host environment or code generation from strings, so every call asks first."
      : "A forged tool runs model-written code as a node subprocess without this chat's environment; it can read files and reach the network, so every call asks first."
  };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A record written by a forge (`forgedToolRecordToJson` stamps the protocol); team-written records have none. */
function isForgeRecordJson(value: unknown): boolean {
  return isJsonObject(value) && value["protocol"] === OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL;
}

/**
 * The plain forged-tool store over a file the full-screen terminal's team-written tools may share: `load` returns
 * the forge's records only (every field, as core's `FileForgedToolStore` keeps them), and `save` rewrites those and
 * keeps every other entry of the file unchanged. Atomic writes; a corrupt file is moved aside (`lastCorruption`).
 */
export class ChatWorkspaceForgedToolStore implements ForgedToolStore {
  /** Set when a read found and quarantined a corrupt file (the data is kept in the quarantined copy). */
  lastCorruption?: CorruptStoreFileError;
  constructor(readonly filePath: string) {}
  private readEntries(): unknown[] {
    const { value, corruption } = readJsonFileSoft(this.filePath);
    if (corruption !== undefined) this.lastCorruption = corruption;
    return Array.isArray(value) ? value : [];
  }
  load(): ForgedToolRecord[] {
    return this.readEntries().filter(isForgeRecordJson).map(forgedToolRecordFromJson).filter((r): r is ForgedToolRecord => r !== undefined);
  }
  save(records: readonly ForgedToolRecord[]): void {
    const others = this.readEntries().filter((entry) => !isForgeRecordJson(entry));
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileAtomicSync(this.filePath, `${JSON.stringify([...others, ...records.map(forgedToolRecordToJson)], null, 2)}\n`);
  }
}

/**
 * A forge store for a folder that is not trusted: `load` returns only the records this session saved, so none of the
 * file's own records is restored, repaired or listed, and `save` writes this session's records beside the ones the file
 * already holds (they are kept as they are).
 */
export class SessionForgedRecordsStore implements ForgedToolStore {
  private readonly sessionNames = new Set<string>();
  constructor(private readonly inner: ForgedToolStore & { lastCorruption?: CorruptStoreFileError }) {}
  get lastCorruption(): CorruptStoreFileError | undefined {
    return this.inner.lastCorruption;
  }
  load(): ForgedToolRecord[] {
    return this.sessionNames.size === 0 ? [] : this.inner.load().filter((record) => this.sessionNames.has(record.name));
  }
  save(records: readonly ForgedToolRecord[]): void {
    const names = new Set(records.map((record) => record.name));
    const kept = this.inner.load().filter((record) => !names.has(record.name) && !this.sessionNames.has(record.name));
    for (const name of names) this.sessionNames.add(name);
    this.inner.save([...kept, ...records]);
  }
}

/** The names of the forge's saved, unretired records in `filePath`, read only (nothing is moved or written); [] when unreadable. */
export function readChatForgedToolNames(filePath: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isForgeRecordJson).map(forgedToolRecordFromJson)
      .filter((r): r is ForgedToolRecord => r !== undefined && r.retired !== true).map((r) => r.name).sort();
  } catch {
    return [];
  }
}

/** True when `filePath` holds a versioned store (`{ versions: [...] }`), which only `VersionedFileForgedToolStore` may write. */
function isVersionedStoreFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isJsonObject(parsed) && Array.isArray(parsed["versions"]);
  } catch {
    return false;
  }
}
export class ChatRuntimeToolForge extends RuntimeToolForge {
  onToolsChanged: (() => void) | undefined;
  governedLedgerPath: string | undefined;
  recordRepair: ChatForgeRepairRecorder | undefined;
  hasStoredTool: ((name: string) => boolean) | undefined;
  nameRegistry: ChatForgeNameRegistry | undefined;
  private readonly forging = new AsyncLocalStorage<boolean>(); // Per-call suppression, never a shared concurrent mode flag.
  override async forge(input: ToolForgeInput): Promise<ToolForgeResult> {
    const refusal = chatForgeNameRefusal(this, this.nameRegistry, input.capability); if (refusal !== undefined) return refusal;
    const result = await this.forging.run(true, () => super.forge(input));
    this.onToolsChanged?.();
    if (result.adopted && this.governedLedgerPath !== undefined && result.hint !== undefined) {
      const why = result.admission?.reason !== undefined ? `: ${result.admission.reason}` : "";
      return { ...result, hint: `${result.hint} Adopted by the governed promotion gate (--forge-governed; ledger ${this.governedLedgerPath})${why}.` };
    }
    return result;
  }
  override async runHealthPass(): ReturnType<RuntimeToolForge["runHealthPass"]> {
    if (this.forging.getStore() === true) return { repaired: [], retired: [], skipped: [], failed: [] };
    if (this.recordRepair === undefined) throw new Error("Chat repair requires a receipt and transcript sink.");
    const pass = await this.recordRepair(() => super.runHealthPass());
    this.onToolsChanged?.();
    return pass;
  }
}
/** The chat tool runtime's search index (`ChatToolRuntime.addSearchableTools` / `removeSearchableTools`). */
export interface ChatForgeToolSearchIndex {
  addSearchableTools(tools: readonly ToolDefinition[]): void;
  removeSearchableTools(names: readonly string[]): void;
}
/** The options `createChatOmegaRuntime` takes for its forge from the surface that hosts the chat. */
export interface ChatForgeHostOptions {
  /**
   * What the chat's forge needs from its surface (read only with `--forge-tools`): the directory the operator decided
   * trust for, under whose `.omega/` the default store lives (absent: `io.workspace`; with neither, no store unless
   * `--forged-tool-store` names one), the tool runtime's `tool_search` index, which then holds every tool the forge
   * holds (absent: forged tools are not searchable), and where its startup lines go.
   */
  readonly forgeHost?: {
    readonly workspaceRoot?: string;
    readonly toolSearch?: ChatForgeToolSearchIndex;
    /** Startup notes and line-mode receipts; absent: injected `io.stdout`. */
    readonly writeNote?: (text: string) => void;
    /** A separate receipt sink for the TUI transcript, without its startup notes. */ readonly writeReceipt?: (text: string) => void;
  };
}
/** One tool the forge holds, as `/forge` lists it. */
export interface ChatForgedToolRow {
  readonly name: string;
  readonly version: number;
  /** `restored`: loaded from the store at start; `forged`: adopted this session. */
  readonly origin: "restored" | "forged";
  readonly retired: boolean;
  /** The ledger's record; undefined when the tool has no recorded call yet. */
  readonly health?: ToolHealthRecord;
  readonly healthState: "no calls yet" | "healthy" | "unhealthy";
}
/** What `/forge` shows about the chat's forge. */
export interface ChatForgeStatus {
  /** Undefined: no store, so the forge's tools last for the session. */
  readonly storePath?: string;
  readonly healthPath?: string;
  readonly governed: boolean;
  readonly ledgerPath?: string;
  /** Plain forged bodies compile in this process (`--forge-tools-in-process`, or a governed forge). */
  readonly inProcess: boolean;
  readonly directory: ChatForgeDirectoryPosture;
  readonly tools: readonly ChatForgedToolRow[];
}
export interface ChatForgeWiringInput {
  /** The chat's resolved arguments (`cfgArgs`): the forge, store and governed flags. */
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /**
   * The directory the operator decided trust for; the default store lives under its `.omega/`. Undefined (a host that
   * names no workspace): no store unless `--forged-tool-store` names one, so the forge's tools last for the session,
   * and directory trust is read for the current directory.
   */
  readonly workspaceRoot?: string;
  /** The provider the code writer and the diagnoser call. */
  readonly provider: ModelProvider;
  readonly codegenAgent: AgentSpec;
  /** The skill library's embedder; undefined resolves an opted-in default, null keeps core's stub. */
  readonly embedder?: MemoryEmbedder | null;
}

export interface ChatForgeWiring {
  readonly forge: ChatRuntimeToolForge;
  readonly forgeTool: ToolDefinition;
  readonly improveTool: ToolDefinition;
  repairTarget(): string | undefined;
  readonly storePath?: string;
  readonly healthPath?: string;
  readonly ledgerPath?: string;
  /** Lines for the chat to print at start: the governed notice or warning, a store that was moved aside. */
  readonly startupNotes: readonly string[];
  /** `base`, preserving the chat gate’s consent and full-access decisions in a reduced directory. */
  approveTool(base: ToolApprovalHandler): ToolApprovalHandler;
  /** The runtime's `approvalRequired`: both forge controls ask in every directory; other tools keep `base`. */
  approvalRequired(base?: (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined;
  /** Index every tool the forge holds now, and again after each forge or repair. */
  attachToolSearch(index: ChatForgeToolSearchIndex | undefined): void;
  status(): ChatForgeStatus;
}

/** Backstop the lane inventory and denials at the point of execution. */
function foregroundOnlyForgeControl(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    execute(input, context) {
      if (insideBackgroundLane()) {
        return {
          ok: false,
          reason: "inside_background_lane",
          error: `${tool.name} is refused inside a background lane: it can change the shared tool registry.`
        };
      }
      return tool.execute(input, context);
    }
  };
}

const STATUS = new WeakMap<object, () => ChatForgeStatus>();

/** The status of a forge `createChatForgeWiring` built, or undefined for any other value. */
export function chatForgeStatusOf(forge: unknown): ChatForgeStatus | undefined {
  return typeof forge === "object" && forge !== null ? STATUS.get(forge)?.() : undefined;
}

/** Build the chat's forge from its flags (module comment). Call it only when `--forge-tools` is on. */
export function createChatForgeWiring(input: ChatForgeWiringInput): ChatForgeWiring {
  const location = resolveChatForgedToolStorePath(input.args, input.workspaceRoot ?? process.cwd(), input.env);
  // In a folder that is not trusted (reduced/undecided), withhold loading any forged-tool store — whether inside the
  // workspace or named via `--forged-tool-store` outside it — so nothing is restored, repaired or listed and no health
  // ledger is kept; tools this session forges are still saved beside any existing records.
  const storeWithheld = !workspaceOmegaStoresTrusted({ workspaceRoot: input.workspaceRoot ?? process.cwd(), env: input.env });
  const storePath = location.explicit || input.workspaceRoot !== undefined ? location.path : undefined;
  const fileStore: (ForgedToolStore & { lastCorruption?: CorruptStoreFileError }) | undefined = storePath === undefined
    ? undefined
    : location.explicit && isVersionedStoreFile(storePath)
      ? new VersionedFileForgedToolStore(storePath)
      : new ChatWorkspaceForgedToolStore(storePath);
  const store = fileStore !== undefined && storeWithheld ? new SessionForgedRecordsStore(fileStore) : fileStore;
  const healthPath = storePath !== undefined && !storeWithheld ? path.join(path.dirname(storePath), CHAT_FORGED_TOOL_HEALTH_FILE) : undefined;
  const health = new ChatForgeHealthLedger(healthPath !== undefined ? new FileToolHealthStore(healthPath) : undefined);
  const governedResolution = resolveChatForgeGovernedAdmission({
    args: input.args,
    env: input.env,
    forgedToolStore: store,
    forgedToolStorePath: storePath,
    mindDir: undefined,
    forgedByAgentId: input.codegenAgent.id
  });
  const governed = governedResolution.governedAdmission !== undefined;
  // A governed probe runs the candidate in this process, which core refuses to combine with pureBodiesInSandbox.
  const inProcess = governed || resolveChatForgeInProcess(input.args);
  const embedder = input.embedder === undefined ? resolveForgeEmbedder({ env: input.env, stderr: process.stderr }) : input.embedder ?? undefined;
  const options: RuntimeToolForgeOptions = {
    codegen: createIterativeCodegenFromProvider(input.provider, input.codegenAgent),
    diagnose: createDiagnoseFromProvider(input.provider, input.codegenAgent),
    ...(store !== undefined ? { store } : {}),
    health,
    // Self-heal saves a repair over the stored record, so it needs the store (core's canRepair).
    selfHeal: store !== undefined,
    unhealthyMinCalls: CHAT_FORGE_UNHEALTHY_MIN_CALLS,
    forgedToolApproval: chatForgedToolApproval(inProcess),
    ...(embedder !== undefined ? { embedder } : {}),
    ...(governedResolution.governedAdmission !== undefined ? { governedAdmission: governedResolution.governedAdmission } : {}),
    ...(governed ? {} : chatForgeSandboxOptions(input.args))
  };
  const forge = new ChatRuntimeToolForge(options);
  forge.governedLedgerPath = governedResolution.ledgerPath;
  forge.hasStoredTool = (name) => (store?.load() ?? []).some((record) => record.name === name);
  const restored = new Set(forge.registeredTools().map((tool) => tool.name));
  const startupNotes: string[] = [];
  if (store?.lastCorruption !== undefined) startupNotes.push(`⚠️  --forge-tools: ${store.lastCorruption.message}; the forge starts with no saved tools.\n`);
  if (governedResolution.warning !== undefined) startupNotes.push(`⚠️  ${governedResolution.warning}\n`);
  if (governed) {
    startupNotes.push(
      `🔒 --forge-governed: forged-tool adoption is decided by the promotion kernel (empowerment-probed, refusals durable at ${governedResolution.ledgerPath}). ` +
        "Its probe runs a forged body in this process, so governed tools compile here, not in the node subprocess; every call of one still asks first, except in full-access mode.\n"
    );
  }
  const posture = (): ChatForgeDirectoryPosture => chatForgeDirectoryPosture({ workspaceRoot: input.workspaceRoot ?? process.cwd(), env: input.env });
  const isControl = (name: string): boolean => CHAT_FORGE_CONTROL_TOOL_NAMES.includes(name);
  const status = (): ChatForgeStatus => {
    const records = new Map((store?.load() ?? []).map((record) => [record.name, record]));
    const rows: ChatForgedToolRow[] = [];
    const names = new Set([...forge.registeredTools().map((tool) => tool.name), ...[...records.values()].filter((r) => r.retired === true).map((r) => r.name)]);
    for (const name of [...names].sort()) {
      const record = records.get(name);
      const recorded = health.list().find((entry) => entry.name === name);
      rows.push({
        name,
        version: record?.version ?? 1,
        origin: restored.has(name) ? "restored" : "forged",
        retired: record?.retired === true,
        ...(recorded !== undefined ? { health: recorded } : {}),
        healthState: recorded === undefined || recorded.calls + recorded.emptyConsumedTrips === 0
          ? "no calls yet"
          : isUnhealthy(recorded, 0.5, CHAT_FORGE_UNHEALTHY_MIN_CALLS) ? "unhealthy" : "healthy"
      });
    }
    return {
      ...(storePath !== undefined ? { storePath } : {}),
      ...(healthPath !== undefined ? { healthPath } : {}),
      governed,
      ...(governedResolution.ledgerPath !== undefined ? { ledgerPath: governedResolution.ledgerPath } : {}),
      inProcess,
      directory: posture(),
      tools: rows
    };
  };
  STATUS.set(forge, status);

  return {
    forge,
    forgeTool: foregroundOnlyForgeControl(createForgeTool({ forge })),
    improveTool: foregroundOnlyForgeControl(createNamedChatImproveTool(forge, health, (name) => forge.hasStoredTool?.(name) === true)),
    repairTarget: () => health.selectedTool(),
    ...(storePath !== undefined ? { storePath } : {}),
    ...(healthPath !== undefined ? { healthPath } : {}),
    ...(governedResolution.ledgerPath !== undefined ? { ledgerPath: governedResolution.ledgerPath } : {}),
    startupNotes,
    // Ruling 333 / 99(4): the composed chat gate asks, refuses unattended, and approves full access.
    approveTool: (base) => async (request, context) => base(request, context),
    approvalRequired: (base) => (tool, call) => {
      if (isControl(call.name)) {
        const now = posture(); if (now === "trusted") return `${call.name} writes and tests model-written code, so it asks first even in a trusted directory.`;
        if (now === "reduced") return `${call.name} runs model-written code in a reduced directory, so it asks first.`;
      }
      return base?.(tool, call);
    },
    attachToolSearch: (index) => {
      if (index === undefined) return;
      const indexed = new Map<string, string>();
      const sync = (): void => {
        const live = forge.registeredTools();
        const gone = [...indexed.keys()].filter((name) => !live.some((tool) => tool.name === name));
        const changed = live.filter((tool) => indexed.get(tool.name) !== searchSignature(tool));
        const stale = [...gone, ...changed.map((tool) => tool.name).filter((name) => indexed.has(name))];
        if (stale.length > 0) index.removeSearchableTools(stale);
        for (const name of gone) indexed.delete(name);
        if (changed.length > 0) index.addSearchableTools(changed);
        for (const tool of changed) indexed.set(tool.name, searchSignature(tool));
      };
      forge.onToolsChanged = sync;
      sync();
    },
    status
  };
}

/** What the search index holds of a tool; a repaired tool whose text changed is indexed again. */
const searchSignature = (tool: ToolDefinition): string => JSON.stringify([tool.description, tool.inputSchema]);

/** A warning for `--forge-governed` without `--forge-tools`, or undefined (nothing to say). */
export function chatForgeGovernedWithoutForgeWarning(args: readonly string[], env: NodeJS.ProcessEnv, forgeEnabled: boolean): string | undefined {
  return !forgeEnabled && chatForgeGovernedRequested(args, env) ? "⚠️  --forge-governed needs --forge-tools: the forge is off this session, so there is nothing to govern.\n" : undefined;
}
