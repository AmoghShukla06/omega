/**
 * Run-scoped prompt-injection taint: once a run has read a tool result that the untrusted-result screen
 * (`untrusted-tool-result-screen.ts`) flagged with `untrustedContent.taint`, its later high-risk tool calls need
 * approval. This is a small, deterministic form of CaMeL's provenance idea (arXiv 2503.18813): untrusted data the
 * model has read cannot drive a privileged call without a person or a policy saying yes.
 *
 * The ledger is a `WeakMap` keyed by the run's context object (the runtime's `RuntimeContext` for one run). It has no
 * size cap, so it evicts nothing, and nothing removes a note: a run that read flagged content stays tainted for the
 * rest of that run. A run that ends releases its entry with its context object. Another context object (another run)
 * is unaffected, except a child run linked to its parent with {@link linkRunInjectionTaint}, which shares the parent's
 * entry in both directions.
 *
 * {@link runInjectionEscalationReason} fails closed: after a note, every tool needs approval except one whose
 * annotations can be read and say `readOnly: true` with a risk below `high` (or none), and that is not destructive,
 * not `mutating` and not a URL fetcher. A tool with no annotations, a tool whose annotations cannot be read (a getter
 * or a Proxy), and `undefined` all need approval. The escalation overrides `approval.mode: "never"`: a covered tool
 * asks whatever its own policy says.
 * The URL fetchers (`fetch_url`, `web_fetch`, `web_fetch_many`, by built-in identity or by name) need approval because
 * a URL is the channel an injected instruction uses to send data out.
 *
 * The reason starts with {@link RUN_INJECTION_ESCALATION_PREFIX} and names the sources and the classes the screen
 * found. It holds no text of any result. Pure: no runtime import, no I/O.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import { builtInToolIdentity } from "./built-in-tool-identity.js";
import { UNDETERMINED, annotationRead, fieldOf, toolAnnotationsRead } from "./tool-annotation-reads.js";
import type { ToolAnnotations, ToolDefinition } from "./types.js";

/** The prefix of every escalation reason ({@link runInjectionEscalationReason}). */
export const RUN_INJECTION_ESCALATION_PREFIX = "injection-content:" as const;

/** One flagged result, as the untrusted-result screen's envelope describes it. It holds no text of the result. */
export interface RunInjectionFinding {
  /** The source the result was screened as (`fetch_url`, `web_search`, `web_fetch`, `web_fetch_many`, `mcp`, `undetermined`). */
  readonly source: string;
  /** The classes of the neutralised findings. */
  readonly classes: readonly string[];
  /** The detector ids of the neutralised findings. */
  readonly detectors: readonly string[];
  /** False when part of the result was past the screen's scan bound. */
  readonly complete: boolean;
  /** Workspace files whose returned text caused the finding, when known. */
  readonly paths?: readonly string[];
}

/** What a run has noted so far ({@link runInjectionTaint}). Every list is sorted, each entry once. */
export interface RunInjectionTaint {
  /** The sources of every noted finding. */
  readonly sources: readonly string[];
  /** The classes of every noted finding. */
  readonly classes: readonly string[];
  /** The detector ids of every noted finding. */
  readonly detectors: readonly string[];
  /** Workspace files whose returned text caused a finding, when known. */
  readonly paths?: readonly string[];
  /** False once any noted finding was incomplete. */
  readonly complete: boolean;
  /** How many findings were noted. */
  readonly findings: number;
}

interface LedgerEntry {
  readonly sources: Set<string>;
  readonly classes: Set<string>;
  readonly detectors: Set<string>;
  readonly paths: Set<string>;
  complete: boolean;
  findings: number;
}

// Keyed by the run's context object: no cap, no eviction, no removal.
const ledger = new WeakMap<object, LedgerEntry>();

/** The longest name, class or detector id the ledger keeps (they come from the screen, so this only bounds a misuse). */
const LABEL_MAX_CHARS = 120;
const PATH_MAX_CHARS = 240;

function emptyEntry(): LedgerEntry {
  return { sources: new Set(), classes: new Set(), detectors: new Set(), paths: new Set(), complete: true, findings: 0 };
}

function entryOf(context: object): LedgerEntry {
  let entry = ledger.get(context);
  if (entry === undefined) {
    entry = emptyEntry();
    ledger.set(context, entry);
  }
  return entry;
}

function label(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[^\w.:/-]/gu, "_").slice(0, LABEL_MAX_CHARS);
  return cleaned === "" ? undefined : cleaned;
}

function labels(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value) => {
    const cleaned = label(value);
    return cleaned === undefined ? [] : [cleaned];
  });
}

function filePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/gu, "_").slice(0, PATH_MAX_CHARS);
  return cleaned.length > 0 ? cleaned : undefined;
}

function filePaths(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value) => {
    const cleaned = filePath(value);
    return cleaned === undefined ? [] : [cleaned];
  });
}

function requireContext(context: unknown, fn: string): asserts context is object {
  if ((typeof context !== "object" && typeof context !== "function") || context === null) {
    throw new TypeError(`${fn} needs the run's context object.`);
  }
}

/**
 * Notes that the run of `context` read a flagged result. It cannot be undone: the run stays tainted for as long as
 * `context` lives. Only the finding's labels are kept (source, classes, detector ids, completeness), never text.
 */
export function noteRunInjection(context: object, finding: RunInjectionFinding): void {
  requireContext(context, "noteRunInjection");
  const entry = entryOf(context);
  entry.sources.add(label(finding?.source) ?? "undetermined");
  for (const cls of labels(finding?.classes)) entry.classes.add(cls);
  for (const detector of labels(finding?.detectors)) entry.detectors.add(detector);
  for (const path of filePaths(finding?.paths)) entry.paths.add(path);
  if (finding?.complete !== true) entry.complete = false;
  entry.findings += 1;
}

/** What the run of `context` has noted, or `undefined` when it has noted nothing. */
export function runInjectionTaint(context: object): RunInjectionTaint | undefined {
  requireContext(context, "runInjectionTaint");
  const entry = ledger.get(context);
  if (entry === undefined || entry.findings === 0) return undefined;
  return {
    sources: [...entry.sources].sort(),
    classes: [...entry.classes].sort(),
    detectors: [...entry.detectors].sort(),
    ...(entry.paths.size > 0 ? { paths: [...entry.paths].sort() } : {}),
    complete: entry.complete,
    findings: entry.findings
  };
}

/**
 * Makes `child` share the ledger entry of `parent`: a taint either run notes is seen by both. A child run started
 * from inside a parent's tool call (an agent-as-tool delegate) reads content the parent chose to send it, and its
 * answer returns to the parent as a tool result, so the two are one provenance domain. A `child` that already
 * has an entry of its own keeps its notes: they are merged into the parent's entry first.
 */
export function linkRunInjectionTaint(child: object, parent: object): void {
  requireContext(child, "linkRunInjectionTaint");
  requireContext(parent, "linkRunInjectionTaint");
  if (child === parent) return;
  const shared = entryOf(parent);
  const own = ledger.get(child);
  if (own !== undefined && own !== shared) {
    for (const source of own.sources) shared.sources.add(source);
    for (const cls of own.classes) shared.classes.add(cls);
    for (const detector of own.detectors) shared.detectors.add(detector);
    for (const path of own.paths) shared.paths.add(path);
    if (!own.complete) shared.complete = false;
    shared.findings += own.findings;
  }
  ledger.set(child, shared);
}

/** The run whose tool call is executing in this async context (set by the runtime around tool execution). */
const executingRun = new AsyncLocalStorage<object>();

/**
 * Runs `fn` with `context` as the run whose tool call is executing, so a run started inside it (an agent-as-tool
 * child) can link to it ({@link executingRunInjectionParent}).
 */
export function withRunInjectionParent<T>(context: object, fn: () => T): T {
  return executingRun.run(context, fn);
}

/**
 * Runs `fn` as one chain of runs that share a taint: every run started inside it links to one shared entry, which is
 * itself linked to the run whose tool call is executing, if any. An app run's handoff hops use it, so a hop whose
 * route passes no transcript (`contextMode` `"last"` or `"none"`) still carries the taint of the hops before it.
 */
export function withRunInjectionChain<T>(fn: () => T): T {
  const chain = {};
  const outer = executingRun.getStore();
  if (outer !== undefined) linkRunInjectionTaint(chain, outer);
  return executingRun.run(chain, fn);
}

/** The run whose tool call is executing in this async context, if any ({@link withRunInjectionParent}). */
export function executingRunInjectionParent(): object | undefined {
  return executingRun.getStore();
}

const URL_FETCHERS: ReadonlySet<string> = new Set(["fetch_url", "web_fetch", "web_fetch_many"]);
const LOW_RISKS: ReadonlySet<unknown> = new Set([undefined, "low", "medium"]);

/**
 * Why a call of `tool` needs approval because the run of `context` read flagged content, or `undefined` when the run
 * has noted nothing or the tool is exempt (read-only, risk below `high`, not destructive, not `mutating`, not a URL
 * fetcher, annotations readable). See the module header.
 */
export function runInjectionEscalationReason(context: object, tool: ToolDefinition | undefined): string | undefined {
  const taint = runInjectionTaint(context);
  if (taint === undefined) return undefined;
  const why = escalationCause(tool);
  if (why === undefined) return undefined;
  return escalationText(taint, toolName(tool), why);
}

function toolName(tool: ToolDefinition | undefined): string {
  if (tool == null) return "an unknown tool";
  try {
    const name = annotationRead(tool, "name");
    return typeof name === "string" ? label(name) ?? "an unnamed tool" : "an unnamed tool";
  } catch {
    return "an unnamed tool";
  }
}

/**
 * The cause of escalation for `tool`, or `undefined` when it is exempt: annotations readable, `readOnly: true`, risk
 * below `high`, not destructive, not `mutating`, not a URL fetcher. `approval.mode: "never"` exempts nothing: a tool the
 * escalation covers asks whatever its own policy says, and a read-only low-risk tool is exempt whatever it says. Any
 * read that fails or is undetermined escalates.
 */
function escalationCause(tool: ToolDefinition | undefined): string | undefined {
  if (tool == null) return "unknown tool";
  try {
    const name = annotationRead(tool, "name");
    if (name === UNDETERMINED) return "unreadable tool";
    if (!plainField(tool, "annotations") || !plainField(tool, "mutating")) return "unreadable annotations";
    const annotations = toolAnnotationsRead(tool);
    if (annotations === UNDETERMINED) return "unreadable annotations";
    if (annotations == null || (typeof annotations !== "object" && typeof annotations !== "function")) return "no annotations";
    for (const key of ["approval", "risk", "destructive", "readOnly"]) {
      if (!plainField(annotations, key)) return "unreadable annotations";
    }
    const policy = annotationRead(annotations, "approval");
    if (policy != null && !plainField(policy, "mode")) return "unreadable approval policy";
    const identity = builtInToolIdentity(annotations as ToolAnnotations);
    if ((identity !== undefined && URL_FETCHERS.has(identity)) || (typeof name === "string" && URL_FETCHERS.has(name))) {
      return "URL fetcher";
    }
    const mode = fieldOf(fieldOrUndefined(annotations, "approval"), "mode");
    const never = mode === "never" ? ", approval mode never" : "";
    if (mode === UNDETERMINED) return "unreadable approval policy";
    const risk = annotationRead(annotations, "risk");
    if (risk === UNDETERMINED || !LOW_RISKS.has(risk)) return `risk ${risk === UNDETERMINED ? "unreadable" : String(risk)}${never}`;
    const destructive = annotationRead(annotations, "destructive");
    if (destructive === UNDETERMINED || destructive === true) return `destructive${never}`;
    const mutating = annotationRead(tool, "mutating");
    if (mutating === UNDETERMINED || mutating === true) return `mutating${never}`;
    const readOnly = annotationRead(annotations, "readOnly");
    if (readOnly !== true) return `not read-only${never}`;
    return undefined;
  } catch {
    return "unreadable tool";
  }
}

/**
 * Whether a flagged result would make calls of `tool` need approval ({@link runInjectionEscalationReason}), read from
 * the tool alone. The runtime runs such calls serially, so one the model put after a flagged call in the same turn is
 * checked after that call's result was noted.
 */
export function runInjectionEscalationApplies(tool: ToolDefinition | undefined): boolean {
  return escalationCause(tool) !== undefined;
}

/**
 * Whether the runtime runs calls of `tool` serially for the escalation: a read-only tool that declares a risk of `high`
 * or more, `destructive`, `mutating`, or is a URL fetcher. It reads the annotations as the concurrency rule does (a
 * class, a base or a Proxy that answers `readOnly` counts), so a tool whose only reason to escalate is that its
 * annotations are not plain data keeps its fan-out; once the run is tainted, {@link runInjectionEscalationReason}
 * still asks for it. A tool that is not read-only is serial already.
 */
export function runInjectionEscalationOrdersSerially(tool: ToolDefinition | undefined): boolean {
  if (tool == null) return true;
  try {
    const name = annotationRead(tool, "name");
    const annotations = toolAnnotationsRead(tool);
    if (annotations === UNDETERMINED || annotations == null || (typeof annotations !== "object" && typeof annotations !== "function")) return true;
    const identity = builtInToolIdentity(annotations as ToolAnnotations);
    if ((identity !== undefined && URL_FETCHERS.has(identity)) || (typeof name === "string" && URL_FETCHERS.has(name))) return true;
    const risk = annotationRead(annotations, "risk");
    const destructive = annotationRead(annotations, "destructive");
    const mutating = annotationRead(tool, "mutating");
    return risk === UNDETERMINED || !LOW_RISKS.has(risk) || destructive === UNDETERMINED || destructive === true ||
      mutating === UNDETERMINED || mutating === true;
  } catch {
    return true;
  }
}

/**
 * Whether `holder[key]` is a plain read: `holder` is not a Proxy and its own `key`, if any, is a data property. A getter
 * could answer this read one way and the approval policy's read another, so the escalation does not trust it.
 */
function plainField(holder: unknown, key: string): boolean {
  if ((typeof holder !== "object" && typeof holder !== "function") || holder === null) return true;
  if (types.isProxy(holder)) return false;
  const descriptor = Object.getOwnPropertyDescriptor(holder, key);
  return descriptor === undefined || Object.hasOwn(descriptor, "value");
}

/** `holder[key]` for a holder whose field may be absent: `{}` stands for a missing policy so `fieldOf` reads `undefined`. */
function fieldOrUndefined(holder: object, key: string): unknown {
  const value = annotationRead(holder, key);
  if (value === UNDETERMINED) return UNDETERMINED;
  return value == null ? {} : value;
}

/** An untrusted-result envelope as a transcript holds it (JSON text of a tool message); its arrays hold no objects. */
const ENVELOPE_IN_TEXT = /"untrustedContent"\s*:\s*(\{[^{}]*\})/gu;

/**
 * Notes, for the run of `context`, every flagged result a transcript holds: each tool message whose text carries an
 * untrusted-result envelope with `taint: true`. A run resumed from a checkpoint, or continued from the caller's history,
 * has read those results, so it starts tainted. An envelope whose labels cannot be read is noted as `undetermined`.
 */
export function noteRunInjectionFromMessages(context: object, messages: unknown): void {
  requireContext(context, "noteRunInjectionFromMessages");
  if (!Array.isArray(messages)) return;
  for (const message of messages as unknown[]) {
    if (message === null || typeof message !== "object") continue;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== "tool") continue;
    const texts = typeof content === "string" ? [content]
      : Array.isArray(content) ? content.flatMap((part: unknown) =>
        part !== null && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : [])
      : [];
    for (const text of texts) {
      if (!text.includes("\"untrustedContent\"")) continue;
      for (const match of text.matchAll(ENVELOPE_IN_TEXT)) {
        let envelope: unknown;
        try { envelope = JSON.parse(match[1]!); } catch { envelope = undefined; }
        if (envelope === null || typeof envelope !== "object") continue;
        const fields = envelope as { taint?: unknown; source?: unknown; classes?: unknown; detectors?: unknown; complete?: unknown; paths?: unknown };
        if (fields.taint !== true) continue;
        noteRunInjection(context, {
          source: typeof fields.source === "string" ? fields.source : "undetermined",
          classes: labels(fields.classes),
          detectors: labels(fields.detectors),
          complete: fields.complete === true,
          paths: filePaths(fields.paths)
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Carrying a taint across a suspension: a resumed tool turn and a resumed handoff are new runs, so the
// ledger entry of the run that suspended does not reach them. They carry a value-free record of it instead.
// ---------------------------------------------------------------------------------------------

/** The protocol of a {@link RunInjectionTaintRecord}. */
export const RUN_INJECTION_TAINT_RECORD_PROTOCOL = "omega-run-injection-taint/v1" as const;

/**
 * The key under which a pending tool turn's checkpoint ({@link runInjectionTaintCheckpointMessages}) keeps the run's
 * taint, in the metadata of its last (assistant) message.
 */
export const RUN_INJECTION_TAINT_CHECKPOINT_KEY = "omegaRunInjectionTaint" as const;

/**
 * A run's taint as a checkpoint or a `handoffPending` record carries it: the labels only (sources and classes), never
 * the text of a result. Plain JSON.
 */
export interface RunInjectionTaintRecord {
  /** The record format ({@link RUN_INJECTION_TAINT_RECORD_PROTOCOL}). */
  readonly protocol: "omega-run-injection-taint/v1";
  /** The sources of every noted finding, sorted. */
  readonly sources: readonly string[];
  /** The classes of every noted finding, sorted. */
  readonly classes: readonly string[];
  /** False once any noted finding was incomplete. */
  readonly complete: boolean;
  /** Workspace files whose returned text caused a finding, when known. */
  readonly paths?: readonly string[];
  /** How many findings were noted. */
  readonly findings: number;
}

/** The record of what the run of `context` has noted ({@link RunInjectionTaintRecord}), or `undefined` when nothing. */
export function runInjectionTaintRecord(context: object): RunInjectionTaintRecord | undefined {
  const taint = runInjectionTaint(context);
  if (taint === undefined) return undefined;
  return {
    protocol: RUN_INJECTION_TAINT_RECORD_PROTOCOL,
    sources: [...taint.sources],
    classes: [...taint.classes],
    ...(taint.paths !== undefined ? { paths: [...taint.paths] } : {}),
    complete: taint.complete,
    findings: taint.findings
  };
}

/** The most sources, or classes, a {@link RunInjectionTaintRecord} may list; a longer list fails closed. */
const RECORD_LABELS_MAX = 64;

/**
 * Notes, for the run of `context`, the taint a {@link RunInjectionTaintRecord} carries. `undefined` notes nothing.
 * Anything else that is not a record of this protocol fails closed: it is noted as one finding of source
 * `undetermined`, so a damaged record taints the run rather than clearing it.
 */
export function noteRunInjectionFromRecord(context: object, record: unknown): void {
  requireContext(context, "noteRunInjectionFromRecord");
  if (record === undefined) return;
  const field = (key: string): unknown => {
    if (record === null || typeof record !== "object" || Array.isArray(record) || types.isProxy(record)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  const sources = labels(field("sources"));
  const classes = labels(field("classes"));
  const paths = filePaths(field("paths"));
  const findings = field("findings");
  if (field("protocol") !== RUN_INJECTION_TAINT_RECORD_PROTOCOL || sources.length === 0 ||
    sources.length > RECORD_LABELS_MAX || classes.length > RECORD_LABELS_MAX) {
    noteRunInjection(context, { source: "undetermined", classes: [], detectors: [], complete: false });
    return;
  }
  const entry = entryOf(context);
  for (const source of sources) entry.sources.add(source);
  for (const cls of classes) entry.classes.add(cls);
  for (const path of paths) entry.paths.add(path);
  if (field("complete") !== true) entry.complete = false;
  entry.findings += typeof findings === "number" && Number.isSafeInteger(findings) && findings > 0 ? findings : 1;
}

/**
 * `messages` (a pending tool turn's checkpoint, ending with the assistant tool-call message) with the taint of the run
 * of `context` kept in that message's metadata under {@link RUN_INJECTION_TAINT_CHECKPOINT_KEY}. A host that saves
 * only `{ index, messages }` keeps it, so the resumed run starts tainted even when the flagged result is not in the
 * transcript (it was read by an agent-as-tool child, or by a call of the same turn). `messages` as they are when the
 * run has noted nothing or `context` is `undefined`.
 */
export function runInjectionTaintCheckpointMessages<M extends { readonly metadata?: object }>(
  context: object | undefined,
  messages: readonly M[]
): readonly M[] {
  const record = context === undefined ? undefined : runInjectionTaintRecord(context);
  const last = messages.at(-1);
  if (record === undefined || last === undefined) return messages;
  return [...messages.slice(0, -1), { ...last, metadata: { ...last.metadata, [RUN_INJECTION_TAINT_CHECKPOINT_KEY]: record } }];
}

/**
 * Notes, for the run of `context`, the taint a pending tool turn's checkpoint kept in its last message
 * ({@link runInjectionTaintCheckpointMessages}). A message with no such entry notes nothing; a damaged entry fails
 * closed ({@link noteRunInjectionFromRecord}).
 */
export function noteRunInjectionFromCheckpoint(context: object, pendingMessage: unknown): void {
  requireContext(context, "noteRunInjectionFromCheckpoint");
  if (pendingMessage === null || typeof pendingMessage !== "object") return;
  const descriptor = types.isProxy(pendingMessage) ? undefined : Object.getOwnPropertyDescriptor(pendingMessage, "metadata");
  // A Proxy message, or metadata behind a getter, may answer other readers differently: it fails closed.
  if (types.isProxy(pendingMessage) || (descriptor !== undefined && !Object.hasOwn(descriptor, "value"))) return noteRunInjectionFromRecord(context, null);
  const metadata: unknown = descriptor?.value;
  if (metadata === null || typeof metadata !== "object" || !Object.hasOwn(metadata, RUN_INJECTION_TAINT_CHECKPOINT_KEY)) return;
  noteRunInjectionFromRecord(context, Object.getOwnPropertyDescriptor(metadata, RUN_INJECTION_TAINT_CHECKPOINT_KEY)?.value ?? null);
}

/**
 * Runs `fn` as one chain of runs ({@link withRunInjectionChain}) that starts with the taint `record` carries
 * ({@link noteRunInjectionFromRecord}). `app.resumeHandoff` runs the approved target in it, so a handoff that waited
 * for a person keeps the taint of the hops before it. `fn()` as it is when `record` is `undefined`.
 */
export function withRunInjectionRecord<T>(record: unknown, fn: () => T): T {
  if (record === undefined) return fn();
  return withRunInjectionChain(() => {
    noteRunInjectionFromRecord(executingRun.getStore()!, record);
    return fn();
  });
}

/**
 * Why a remote MCP call (one a provider runs, asked through `ModelRequest.mcpApprover`) needs approval because the
 * run of `context` read flagged content, or `undefined` when the run has noted nothing. `toolName` is the call's
 * `mcp:<server>/<tool>` name. Every remote MCP call asks already; this tells the approver that the run is tainted.
 */
export function runInjectionRemoteEscalationReason(context: object, toolName: string): string | undefined {
  const taint = runInjectionTaint(context);
  if (taint === undefined) return undefined;
  return escalationText(taint, label(toolName) ?? "an unnamed tool", "remote MCP tool");
}

function escalationText(taint: RunInjectionTaint, name: string, why: string): string {
  const paths = taint.paths === undefined || taint.paths.length === 0 ? "" : `; file ${taint.paths.join(", ")}`;
  return `${RUN_INJECTION_ESCALATION_PREFIX} this run read a tool result flagged for prompt injection ` +
    `(source ${taint.sources.join(", ")}; classes ${taint.classes.length === 0 ? "none" : taint.classes.join(", ")}${paths}), ` +
    `so a call of ${name} (${why}) needs approval.`;
}
