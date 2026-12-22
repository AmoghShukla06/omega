// The shared caller-guard boundary contract (design D2 PART-D2-API-CONTRACT, worker side; TRANSPORT-PIN-r1 packet).
// Types and constants only, plus the one typed refusal. Brands are nominal TypeScript markers; they never carry
// authority. Authority is real closure identity: the bootstrap-minted capability (private-runtime-bridge.ts) and
// lifecycle-issued tickets (lifecycle.ts). worker-main.ts may import this module for TYPES ONLY (erased).

export type GenerationId = string;
export type RequestId = string;
export type FileUrl = string;
export type Sha256 = string;
export type ModuleNamespace = Readonly<Record<string, unknown>>;
export type CanonicalPath = string;

export type SourceFormat = "module" | "commonjs" | "module-typescript" | "commonjs-typescript";
/** What the worker's load hook evaluates: a code format, or "json" for a `.json` file Node itself resolved as JSON. Load edges stay code-only. */
export type LoadFormat = SourceFormat | "json";
export type RouteClass = "runtime" | "entry" | "companion" | "project-core" | "transitive" | "require";
export type Phase = "bootstrap" | "project" | "cleanup";

export type State =
  | "UNBOUND" | "BOOTSTRAP_FENCED" | "START_PENDING_IF_OBSERVED" | "READY_NO_PROJECT" | "POLICY_PREPARING"
  | "POLICY_ACTIVE" | "PROJECT_LOADING" | "PROJECT_READY" | "CLOSING" | "CLOSED" | "FAILED";
export type BoundaryStatus = "PROTECTED" | "BOUNDARY_YIELDED";

declare const ticketBrand: unique symbol;
declare const closeBrand: unique symbol;
declare const capabilityBrand: unique symbol;
export interface BoundaryTicket { readonly [ticketBrand]: true }
export interface CloseTicket { readonly [closeBrand]: true }
/** Minted once by the worker bootstrap (worker-main.ts) and held only in closures; see private-runtime-bridge.ts. */
export interface BootstrapCapability { readonly [capabilityBrand]: true }

export interface AdmittedRoots {
  readonly projectRoot: CanonicalPath;
  readonly installedRuntimeRoot: CanonicalPath;
}
export interface Limits {
  readonly policyBytes: number;
  readonly sourceBytes: number;
  readonly loadCount: number;
}

export type AdmittedLocation =
  | { readonly kind: "file"; readonly canonicalFinalPath: CanonicalPath; readonly canonicalFileUrl: FileUrl; readonly rootKind: "project" | "installed-runtime" }
  | { readonly kind: "builtin"; readonly canonicalNodeSpecifier: `node:${string}` };

export interface LoadEdge {
  readonly generationId: GenerationId;
  readonly requestId: RequestId;
  readonly parentFileUrl: FileUrl;
  readonly targetFileUrl: FileUrl;
  readonly route: RouteClass;
  readonly phase: Phase;
  readonly format: SourceFormat;
}
export interface VerifiedSource {
  readonly format: LoadFormat;
  readonly source: Uint8Array;
  readonly sha256: Sha256;
  readonly byteLength: number;
  readonly canonicalFinalPath: CanonicalPath;
  readonly canonicalFileUrl: FileUrl;
  readonly shortCircuit: true;
}
export interface Broker {
  verifyResolved(ticket: BoundaryTicket, edge: LoadEdge): AdmittedLocation;
  supplySource(ticket: BoundaryTicket, edge: LoadEdge): VerifiedSource;
}

export interface StateView {
  readonly generationId: GenerationId;
  readonly epoch: number;
  readonly state: State;
  readonly boundaryStatus: BoundaryStatus;
  readonly executionDomainClosed: boolean;
}
export type StopCause = "shutdown" | "failure" | "disconnect" | "hook-yield";

export interface Lifecycle {
  view(): StateView;
  reserveLoad(request: RequestId): BoundaryTicket;
  assertLive(ticket: BoundaryTicket, states: readonly State[]): void;
  afterAwait<T>(ticket: BoundaryTicket, states: readonly State[], pending: Promise<T>): Promise<T>;
  activate(ticket: BoundaryTicket, packet: PolicyPacket): void;
  dispatch<T>(ticket: BoundaryTicket, action: () => T): T;
  commitLoaded<T>(ticket: BoundaryTicket, candidate: T): T;
  beginClose(cause: StopCause): CloseTicket;
  drain(ticket: CloseTicket): Promise<void>;
  yieldBoundary(surface: string): void;
  confirmExit(clean: boolean): void;
}

/** The D2 Lifecycle plus the worker-internal transitions worker-runtime.ts drives. LOADER may use ticketRequest. */
export interface WorkerLifecycle extends Lifecycle {
  startPending(observed: boolean): void;
  startReturned(): void;
  publishReady(): void;
  beginProjectLoad(ticket: BoundaryTicket): void;
  failLoad(ticket: BoundaryTicket): void;
  assertServing(): void;
  assertOpen(): void;
  assertDrained(ticket: CloseTicket): void;
  checkHookSurface(): void;
  ticketRequest(ticket: BoundaryTicket): RequestId;
}

export interface ProtectedImports {
  importFile(ticket: BoundaryTicket, edge: LoadEdge): Promise<ModuleNamespace>;
  callProject<T>(ticket: BoundaryTicket, action: () => T): T;
}
export interface GuardedPublication {
  beforeSuccess(request: RequestId, ticket: BoundaryTicket): void;
  beforeShutdownAck(ticket: CloseTicket): void;
  rejectPending(cause: StopCause): void;
}

export type BoundaryCode =
  | "NO_WORKER_AUTHORITY" | "POLICY_INVALID" | "POLICY_DENIED" | "SOURCE_CUSTODY_UNSUPPORTED" | "SOURCE_FORMAT_UNSUPPORTED"
  | "SOURCE_DIGEST_MISMATCH" | "BUDGET_EXCEEDED" | "STALE_GENERATION" | "DUPLICATE_LOAD" | "HOOK_PROFILE_UNSUPPORTED"
  | "BOUNDARY_YIELDED" | "STARTUP_PRELOAD_FORBIDDEN" | "STARTUP_OPTIONS_UNSUPPORTED" | "STARTUP_INPUT_AMBIGUOUS"
  | "TYPESCRIPT_PRELOAD_REQUIRED" | "AMBIGUOUS_TYPESCRIPT_PLAN" | "UNSUPPORTED_NODE_PROFILE" | "INSTALLED_RUNTIME_LOCATION_REFUSED"
  | "LAUNCH_GENERATION_REVOKED" | "B2-FD-SET-INVALID" | "B2-FD-PROFILE-UNSUPPORTED" | "B2-FD-SETUP-FAILED";
export interface BoundaryFailure {
  readonly kind: "StudioBoundaryRefusal";
  readonly code: BoundaryCode;
  readonly generationId: GenerationId;
  readonly phase: Phase;
}

export const BOUNDARY_CODES: readonly BoundaryCode[] = Object.freeze([
  "NO_WORKER_AUTHORITY", "POLICY_INVALID", "POLICY_DENIED", "SOURCE_CUSTODY_UNSUPPORTED", "SOURCE_FORMAT_UNSUPPORTED",
  "SOURCE_DIGEST_MISMATCH", "BUDGET_EXCEEDED", "STALE_GENERATION", "DUPLICATE_LOAD", "HOOK_PROFILE_UNSUPPORTED",
  "BOUNDARY_YIELDED", "STARTUP_PRELOAD_FORBIDDEN", "STARTUP_OPTIONS_UNSUPPORTED", "STARTUP_INPUT_AMBIGUOUS",
  "TYPESCRIPT_PRELOAD_REQUIRED", "AMBIGUOUS_TYPESCRIPT_PLAN", "UNSUPPORTED_NODE_PROFILE", "INSTALLED_RUNTIME_LOCATION_REFUSED",
  "LAUNCH_GENERATION_REVOKED", "B2-FD-SET-INVALID", "B2-FD-PROFILE-UNSUPPORTED", "B2-FD-SETUP-FAILED"
] as const);
export const SOURCE_FORMATS: readonly SourceFormat[] = Object.freeze(["module", "commonjs", "module-typescript", "commonjs-typescript"] as const);

/**
 * A typed boundary refusal. It names a code and a phase; it never carries env values, keys or source bytes. Local paths it
 * names (a refused file, the admitted directories) are in `details`, never in the message, which reaches crash telemetry.
 */
export class StudioBoundaryRefusal extends Error implements BoundaryFailure {
  override readonly name: string = "StudioBoundaryRefusal";
  readonly kind: "StudioBoundaryRefusal" = "StudioBoundaryRefusal";
  readonly code: BoundaryCode;
  readonly generationId: GenerationId;
  readonly phase: Phase;
  declare readonly details?: Readonly<Record<string, string>>;
  constructor(code: BoundaryCode, generationId: GenerationId, phase: Phase, message: string, details?: Readonly<Record<string, string>>) {
    super(message);
    this.code = code;
    this.generationId = generationId;
    this.phase = phase;
    if (details !== undefined) Object.defineProperty(this, "details", { value: details, enumerable: true });
  }
}

/** Classifies an already-caught value. Reads own data fields only, so no accessor on a hostile value runs. */
export function isBoundaryFailure(value: unknown): value is BoundaryFailure {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const kind: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(value, "kind");
  const code: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(value, "code");
  return kind !== undefined && "value" in kind && kind.value === "StudioBoundaryRefusal" &&
    code !== undefined && "value" in code && (BOUNDARY_CODES as readonly unknown[]).includes(code.value);
}

// ---- TRANSPORT-PIN-r1: the one argv packet (CORE owns this type; PARENT keeps an identical local type) ----
export const BOOTSTRAP_PACKET_SCHEMA = "omega-studio-bootstrap/v1" as const;
/** spawn.ts appends exactly one script argument `${BOOTSTRAP_ARGUMENT_PREFIX}${base64url(canonical JSON)}`. */
export const BOOTSTRAP_ARGUMENT_PREFIX = "--omega-studio-bootstrap=" as const;
/** Exit code of a bootstrap refusal (before any non-builtin module is evaluated). */
export const BOOTSTRAP_REFUSAL_EXIT_CODE = 3 as const;
/** Symbol.for key of the bootstrap's non-configurable process marker (a confirm-only closure, never the capability). */
export const PROTECTED_WORKER_MARKER = "omega.studio.protected-worker/v1" as const;
/** Finite budgets (L11). policyBytes bounds the encoded argv value; sourceBytes one module file; loadCount file loads per worker. */
export const WORKER_LIMITS: Limits = Object.freeze({ policyBytes: 65536, sourceBytes: 67108864, loadCount: 65536 });

export interface BootstrapPacket {
  readonly schema: typeof BOOTSTRAP_PACKET_SCHEMA;
  /** Host worker generation, an integer >= 1. */
  readonly generation: number;
  /** The canonical project root and the installed runtime directory (L01, RN03-2), or the runtime directory alone when the project root is that directory or has no real path; nothing else. */
  readonly admittedRoots: readonly CanonicalPath[];
  readonly installedRuntimeDir: CanonicalPath;
  /** The L06 non-executable startup tokens the parent validated. */
  readonly permittedStartupTokens: readonly string[];
  readonly hookFreeze: true;
  readonly inspect: boolean;
}
/** TRANSPORT-PIN-r1 calls the argv JSON the PolicyPacket; it supersedes the D2 {policy, canonicalBytes, sha256} shape. */
export type PolicyPacket = BootstrapPacket;

// ---- bootstrap -> runtime handoff (worker-main.ts builds it; private-runtime-bridge.ts opens it once) ----
/** Closures over the live broker installed by worker-main.ts. No method grants authority without the capability. */
export interface BootstrapBrokerControl {
  readonly generationId: GenerationId;
  readonly runtimeRoot: CanonicalPath;
  phase(): Phase;
  projectRoot(): CanonicalPath | undefined;
  /** One-way flip from bootstrap to project phase; the root must be the packet's project root. */
  activateProject(projectRoot: CanonicalPath): void;
  /** Permanent: every later file load is refused (STALE_GENERATION) through drain and exit. */
  deny(cause: StopCause): void;
  denied(): StopCause | undefined;
  /** The admission decision every hook load gets (throws the typed refusal). */
  locate(url: string): AdmittedLocation;
  /** Exact verified bytes for an admitted file location (re-checks admission). */
  readVerified(canonicalFinalPath: CanonicalPath, canonicalFileUrl: FileUrl, format: SourceFormat): VerifiedSource;
  /** L08 detection surface: the first changed CommonJS loader internal, or undefined. */
  hookSurfaceChange(): string | undefined;
  yieldBoundary(surface: string): void;
  boundaryStatus(): BoundaryStatus;
  loads(): number;
}
export interface BootstrapHandoff {
  readonly capability: BootstrapCapability;
  readonly packet: BootstrapPacket;
  readonly broker: BootstrapBrokerControl;
  readonly hookProfile: "freeze";
}
