import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { AddressInfo } from "node:net";
import {
  EchoModelProvider,
  InMemoryMemoryStore,
  LocalSandbox,
  agent as defineAgent,
  classifyOmegaCommandRisk,
  createCoreAgentToolkit,
  createId,
  createOmega,
  createLocalUnifiedMind,
  readMemoryProvenance,
  gatewayModel,
  type AgentSpec,
  type BaselineBashToolOptions, type ContentPart,
  type MemoryRecord,
  type MemoryStore,
  type Message,
  type ModelProvider,
  type MultiGoalCapabilityPlane,
  type OmegaAgent,
  type OmegaContextRotSignal,
  type SandboxFactory,
  type SurfaceParityAttestation,
  type SurfaceSandboxRestrictions,
  type ToolApprovalDecision, type ToolApprovalRequest,
  type ToolDefinition,
  type OmegaSpeechProvider
} from "@omega/core";
import { vendorForBackend } from "./connect/backend.js";
import { localServerNote } from "./connect/vendor-argument.js";
import { backendRefusalExitCode, resolveBackendProvider, unknownBackendError } from "./backend-provider.js";
import { valueAfter } from "./chat/utils.js";
import { parseMaxOutputTokens, withMaxOutputTokens } from "./cli-model-providers.js";
import { buildLocalSurfaceTools } from "./chat/local-surface-tools.js";
import { loadChatConfig } from "./chat/config.js";
import { buildLocalSurfaceOrgans } from "./chat/omega-runtime.js";
import { formatVerificationCaveat } from "./chat/interactive-verification.js";
import { chatCompletionFileCheck } from "./chat/completion-contract-surface.js";
import { attestWebChatSurface } from "./web-surface-attestation.js";
import { directoryTrustAutoApprovalGate } from "./chat/directory-trust.js"; import { omegaToolCallEnv } from "./chat/tool-call-ancestry.js";
import { createWebApprovalHandler, webApprovalPosture, webReducedTrustApprovalRequirement, webReducedTrustNotice } from "./web-approval-gate.js";
import { inspectBeforeApproval } from "./chat/approval-gate.js";
import { loadWebAgentSpec, resolveWebVertexProvider, selectWebToolNames, webAgentFromSpec } from "./web-agent-spec.js";
import { unrecognisedOptionRefusal } from "./unrecognised-option.js";
import { webBindHost, webOrigin, webRequestUrl } from "./web-address.js";
import { offerNewAddress, writeLaunchToken } from "./web-launch-address.js";
import { webTurnFailure, type WebTurnFailure } from "./web-turn-failure.js";
import { createServeSpeechProvider } from "./serve-speech-provider.js";
import { createSecondSignal, tellGroup, type SecondSignal } from "./second-signal.js"; import { answerFailure, createWebTurns, WEB_STOP_TURN_MS, type WebTurns } from "./web-turns.js";
/**
 * Omega Chat — local Web GUI.
 *
 * A dependency-free web chat served over `node:http`, using the same `OmegaRuntime` as terminal chat.
 * Agent creation belongs to the managed Workforce product; this local surface intentionally exposes
 * chat, runtime evidence, memory, tools, evaluation, and safety without a second Builder lifecycle.
 *
 * v1 scope (honest): offline echo backend by default (no key needed to see it work); `--backend
 * gateway` (OMEGA_MODEL_BASE_URL required, plus OMEGA_MODEL / OMEGA_MODEL_API_KEY) or an Omega Connect
 * vendor (`--backend anthropic`, …) wires a real model. Per-session history is kept in
 * memory. The full governed tool/memory/guardrail surface of the terminal chat is a follow-up — this
 * slice establishes the served-renderer seam end to end, verifiably.
 */

const WEB_AGENT_ID = "omega-web-chat";

/** Paths a web agent's tools must never touch (same anti-leak posture as the terminal chat). */
const WEB_FORBIDDEN_PATHS: readonly string[] = [".git", ".env", ".ssh", "secrets", ".omega"];
const WEB_DENIED_COMMANDS: readonly string[] = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];

/** The local web runtime's governed tool set: file ops + terminal_exec + bash tools (shell/grep/find/edit/fetch; fetch reaches public http(s) only). */
function webTools(fetchUrl: CreateWebChatServerOptions["fetchUrl"] = {}): ToolDefinition[] {
  return createCoreAgentToolkit({
    terminalApproval: { mode: "always", reason: "Web tool calls are risk-classified; destructive ones are denied (non-interactive)." },
    fileWriteApproval: { mode: "on-risk", reason: "Web file writes are sandboxed + anti-leak guarded." },
    shellApproval: { mode: "always", reason: "Web shell calls are risk-classified; destructive ones are denied (non-interactive)." },
    editApproval: { mode: "on-risk", reason: "Web edits are sandboxed + anti-leak guarded." },
    networkApproval: { mode: "on-risk", reason: "Fetching a URL contacts an external network service." }, ...fetchUrl
  });
}

/** A sandbox rooted at the web workspace, with the same denylist + anti-leak as the terminal chat. */
function webSandbox(root: string, confineShell: SandboxShellConfinementMode, track?: SecondSignal["command"]): LocalSandbox {
  const sandbox = new LocalSandbox({
    mode: "local",
    root, confineShell, // `--confine-shell`, default `auto` as in `omega chat` (audit L05-F18)
    inheritEnv: false, env: { ...omegaToolCallEnv("omega web") },
    commandDenylist: [...WEB_DENIED_COMMANDS],
    antiLeak: { forbiddenPaths: webForbiddenPaths(), forbiddenCommandTokens: [...WEB_FORBIDDEN_PATHS] }
  });
  const run = sandbox.run.bind(sandbox);
  if (track !== undefined) sandbox.run = (command) => track((started) => run(tellGroup(command, started)));
  return sandbox;
}

function webSandboxFactory(root: string, confineShell: SandboxShellConfinementMode, track?: SecondSignal["command"]): SandboxFactory {
  return () => webSandbox(root, confineShell, track);
}

/**
 * What the web sandbox REFUSES, stated from the exact constants `webSandboxFactory` builds from, and the
 * `confineShell` mode it is given (`--confine-shell`, else `OMEGA_SHELL_CONFINEMENT`, else `auto`).
 */
const webSandboxRestrictions = (confineShell: SandboxShellConfinementMode): SurfaceSandboxRestrictions => Object.freeze({
  commandDenylist: WEB_DENIED_COMMANDS,
  forbiddenPaths: webForbiddenPaths(),
  inheritEnv: false,
  confineShell
});


/**
 * Native multimodal input: build the turn input from a text message + an optional attached image
 * (a `data:<mime>;base64,<…>` URL or a plain https URL). With an image, the turn is a ContentPart[]
 * carrying a text part + an image part, which the providers send as a real image block (the
 * AnthropicMessagesProvider's messageToAnthropicContent maps it to a vision content block). No image
 * → a plain string (the text path, byte-identical to before).
 */
export function buildTurnInput(message: string, image: unknown): string | ContentPart[] {
  if (typeof image !== "string" || image.length === 0) {
    return message;
  }
  const dataUrl = image.match(/^data:([^;]+);base64,(.+)$/);
  if (dataUrl) {
    return [
      { type: "text", text: message },
      { type: "image", mimeType: dataUrl[1], data: dataUrl[2] } as ContentPart
    ];
  }
  if (/^https?:\/\//.test(image)) {
    return [
      { type: "text", text: message },
      { type: "image", url: image } as ContentPart
    ];
  }
  return message; // unrecognized image payload → ignore (fail-safe, never breaks the turn)
}

function webAgent(model: string): OmegaAgent {
  // Governed session memory + automatic continual learning, surfaced in the GUI's Memory + Learning
  // tabs. Learning turns one correction ("always …") into a durable convention at once: the
  // "automatic" preset would wait for promoteAfter: 3 captures, so this policy sets 1.
  return defineAgent({
    id: WEB_AGENT_ID,
    name: "Omega Web Chat",
    instructions: "You are Omega, a helpful general-purpose assistant. Answer clearly and concisely.",
    model,
    memory: "session",
    learning: { mode: "automatic", minConfidence: 0.8, promoteAfter: 1, scopes: ["agent"] }
  });
}

/**
 * The refusal for the gateway backend when no endpoint is set. Kept word for word with
 * `GATEWAY_BASE_URL_MISSING` in `chat/backend-resolution.ts`, so `omega web` and `omega chat` say the same thing.
 */
const WEB_GATEWAY_BASE_URL_MISSING =
  "The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, " +
  "OMEGA_MODEL_API_KEY), or choose another backend with --backend.";

/**
 * Resolve the web chat's model backend, mirroring the terminal chat's contract:
 *   - an Omega Connect vendor (anthropic, openai, …) → an Omega Connect credential (stored
 *     ~/.omega/connect.json or the vendor API-key env). Fail-closed: no credential ⇒ throw with the
 *     same "run omega login" guidance, so `omega web --backend anthropic` never silently degrades to echo.
 *   - `--backend gateway`, or OMEGA_CHAT_LIVE when no backend is given → the gateway model built from
 *     OMEGA_MODEL_BASE_URL / OMEGA_MODEL / OMEGA_MODEL_API_KEY. Fail-closed: no OMEGA_MODEL_BASE_URL ⇒
 *     throw, instead of sending turns to the SDK's placeholder https://models.example/v1. An explicit
 *     `--backend` always wins over OMEGA_CHAT_LIVE (the chat's `liveGatewayRequested` rule).
 *   - default / echo → the offline EchoModelProvider (no key — the demo path).
 */
async function resolveWebProvider(
  backend: string | undefined,
  env: NodeJS.ProcessEnv,
  requestedModel: string | undefined
): Promise<{ provider: ModelProvider; model: string }> {
  const vendor = vendorForBackend(backend);
  if (backend !== undefined && (backend.trim() === "" || backend.startsWith("-"))) {
    throw new Error(`Unsupported omega web backend ${JSON.stringify(backend)}. Choose echo, gateway, vertex, or a supported Omega Connect vendor.`);
  }
  if (backend === "vertex") return permittedWebModel(env, await resolveWebVertexProvider(env, requestedModel), "vertex");
  if (backend !== undefined && backend !== "echo" && backend !== "gateway") {
    // ONE resolver for run, web, mcp serve and worker: the same --backend/--model pair gets the same verdict.
    const resolved = await resolveBackendProvider(["--backend", backend, ...(requestedModel !== undefined ? ["--model", requestedModel] : [])], env, {
      unknownLead: "Unsupported omega web backend"
    });
    if (!resolved.ok && resolved.exitCode !== undefined) throw unknownBackendError(resolved.message); // exit 2: a name no command knows
    if (resolved.ok) return { provider: resolved.provider, model: resolved.model ?? resolved.provider.id };
    if (vendor === undefined && /unknown (model vendor|custom provider)/i.test(resolved.message)) {
      throw new Error(
        `Unsupported omega web backend ${JSON.stringify(backend)}. Choose echo, gateway, vertex, or a supported Omega Connect vendor ` +
          "(cohere, bedrock, azure, ... also need --model <id>)."
      );
    }
    throw new Error(resolved.message);
  }
  if (backend === "gateway" || (backend === undefined && env.OMEGA_CHAT_LIVE)) {
    // Check the endpoint and build the provider from the SAME env (tests inject one; the CLI passes process.env).
    if (!env.OMEGA_MODEL_BASE_URL?.trim()) {
      throw new Error(WEB_GATEWAY_BASE_URL_MISSING);
    }
    const provider = gatewayModel({ env, ...(requestedModel !== undefined ? { model: requestedModel } : {}) });
    return permittedWebModel(env, { provider, model: provider.id }, "gateway");
  }
  const provider = new EchoModelProvider();
  return { provider, model: provider.id };
}

/** One served chat session's state: the carried conversation history. */
interface WebSession {
  history: Message[];
}

/** What to tell the caller about a turn that threw, whose work ran under `signal`. */
type WebFailureOf = (error: unknown, signal: AbortSignal) => WebTurnFailure;

/** One entry in the server-side run/trace log (the Traces tab renders these, newest first). */
interface RunLogEntry {
  /** Absent for a turn that failed: the run returned no record of itself. */
  readonly runId?: string;
  readonly sessionId: string;
  readonly input: string;
  readonly reply: string;
  /** Why the turn failed, as its caller was told; absent when it did not. */
  readonly error?: string;
  readonly tools: Array<{ name: string; ok: boolean }>;
  readonly totalTokens?: number;
  /**
   * Organ activity observed on this run's RunOutput. Context-rot signals (the one organ output the
   * runtime surfaces on RunOutput) are recorded read-only so the GUI can show "the agent caught a
   * rotten tool result / why a run paused" — real evidence from the run, never a fabricated signal.
   */
  readonly contextRot?: RunLogContextRot;
  readonly at: number;
}

type RunLogContextRot = Array<{ kind: string; disposition: string; toolName: string; turn: number; detail: string }>;

/**
 * Project the runtime's context-rot signals to the compact, JSON-safe shape the run log carries.
 * Returns an empty array when there are no signals so the call site can spread conditionally on
 * length (the `exactOptionalPropertyTypes`-safe pattern this file uses for optional fields).
 */
function projectContextRot(signals: readonly OmegaContextRotSignal[] | undefined): RunLogContextRot {
  if (signals === undefined || signals.length === 0) {
    return [];
  }
  return signals.map((s) => ({
    kind: s.kind,
    disposition: s.disposition,
    toolName: s.toolName,
    turn: s.turn,
    detail: s.detail.length > 200 ? `${s.detail.slice(0, 199)}…` : s.detail
  }));
}

const RUN_LOG_CAP = 100;

function pushRunLog(log: RunLogEntry[], entry: RunLogEntry): void {
  log.push(entry);
  if (log.length > RUN_LOG_CAP) {
    log.splice(0, log.length - RUN_LOG_CAP);
  }
}

/** Log a turn that failed and return what to answer. */
function failedTurn(log: RunLogEntry[], turn: { readonly sessionId: string; readonly input: string }, failure: WebTurnFailure): WebTurnFailure {
  pushRunLog(log, { ...turn, reply: "", error: failure.message, tools: [], at: Date.now() });
  return failure;
}

export interface WebChatServerHandle {
  readonly server: Server;
  /** The provider id shown in the page header (`echo` for the offline test model). */
  readonly model: string;
  readonly port: number;
  readonly url: string;
  /**
   * This server's own surface parity attestation, sealed against the canonical controller at
   * construction. The composition it describes is immutable for the life of the server, so the one
   * record holds for every turn; it is served live at `GET /api/surface-parity`.
   */
  readonly surfaceParity: SurfaceParityAttestation;
  /** The address to open: `url` with this start's one-time launch token, exchanged once for a URL-fragment session token. */
  readonly launchUrl: string;
  /** A new address to open, with a new one-time token. It replaces the last one; browsers that are already logged in stay so. */
  newLaunchUrl(): string;
  /** Programmatic in-process Cookie header value (never set on browser responses and never accepted as Bearer). */
  readonly cookie: string;
  /** How many requests are running agent work now. */
  runningRequests(): number;
  /** Stop: give the running requests `graceMs` (default 0) to finish, or until `now` fires, cancel the rest (they get a 503), close every connection, and resolve with how many were cancelled. */
  close(graceMs?: number, now?: AbortSignal): Promise<number>;
}

export interface CreateWebChatServerOptions {
  readonly backend?: string;
  /** The model id on `backend`; the vendor's default (or its `OMEGA_*_MODEL` variable) when absent. */
  readonly model?: string;
  /** Holds every model call's output allowance at or below this many tokens (`--max-output-tokens`). */
  readonly maxOutputTokens?: number;
  /**
   * Bind host; defaults to 127.0.0.1 (local-only). On a loopback bind every request must carry a
   * loopback Host (127.0.0.1, localhost or [::1]); on any bind an Origin, when sent, must be this
   * server's own. See {@link webRequestForbiddenReason}. Every /api/ request also needs the session made
   * from the printed address's one-time token. A non-loopback bind (e.g. 0.0.0.0) is unsupported.
   */
  readonly host?: string;
  /** PEM certificate used to serve HTTPS. Must be paired with `tlsKey`. */
  readonly tlsCert?: string;
  /** PEM private key used to serve HTTPS. Must be paired with `tlsCert`. */
  readonly tlsKey?: string;
  /** Bind port; 0 = an OS-assigned ephemeral port (used by tests). */
  readonly port?: number;
  /** Environment for credential/config resolution. Defaults to process.env; tests inject a fixture. */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: inject a model provider directly (bypasses backend resolution). */
  readonly provider?: ModelProvider;
  /** Workspace root for the web runtime's sandbox (file/shell). Defaults to cwd. */
  readonly workspace?: string;
  /** Governed memory store (injectable for tests; defaults to an in-memory store). */
  readonly memory?: MemoryStore;
  /** Unified-mind forged-capability plane (the society's consciousness) — surfaced at /api/capabilities. */
  readonly mindCapabilities?: MultiGoalCapabilityPlane;
  /** The agent to serve in place of the built-in one (`--spec`); model and tools stay the server's. */
  readonly agentSpec?: AgentSpec;
  /** `--tools`: `all` (default), `core`, `none`, or a comma list of tool names; see {@link selectWebToolNames}. */
  readonly toolSelection?: string;
  /** `fetch_url`'s `fetchUrlAllow` (destinations beyond public http(s) addresses) and `fetchUrlResolve` (its resolver); none by default. */
  readonly fetchUrl?: Pick<BaselineBashToolOptions, "fetchUrlAllow" | "fetchUrlResolve">;
  /** Optional speech-to-text provider for the web microphone button; defaults to OMEGA_SPEECH_BASE_URL when configured. */
  readonly speechProvider?: OmegaSpeechProvider;
  /** Independent `web_fetch` provider (`native` or `firecrawl`); defaults to OMEGA_FETCH_PROVIDER. */
  readonly fetchProvider?: string;
  /** Explicit scoped private/fake-IP ranges for `web_fetch`; otherwise read from chat config/env. */
  readonly webFetchAllowCidrs?: readonly string[];
  /** Runs every command the tools start, so the caller knows while one is running. */
  readonly trackCommand?: SecondSignal["command"];
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isLoopbackBindHost(bindHost: string): boolean {
  const host = bindHost.trim().toLowerCase();
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** The hostname a Host header names (IPv6 stays bracketed), or undefined when it does not parse. */
function hostHeaderHostname(host: string): string | undefined {
  try {
    const parsed = new URL(`http://${host}`);
    return parsed.username === "" && parsed.password === "" ? parsed.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why a request to the local web GUI must be refused (HTTP 403), or undefined to serve it. Pure.
 *
 * The GUI runs agent turns with file, shell and web tools, so a page on another site must not be able to
 * drive it, whatever the session check (webSessionGate) says. Two checks close the two browser routes:
 *   - DNS rebinding: on a loopback bind, the Host header must name a loopback host (127.0.0.1, localhost,
 *     [::1] or the bind address). A rebinding page's Host is the attacker's own domain. The port is not
 *     pinned, so an SSH or editor port-forward to a different local port keeps working.
 *   - Cross-site requests: an Origin header, when present, must be this server's own origin
 *     (`http://<Host>`). Browsers send Origin on every cross-origin fetch and on every POST, so a
 *     `text/plain` form or fetch from another site (which needs no CORS preflight) is refused.
 * A non-loopback bind (`--host 0.0.0.0`) cannot pin the Host, so only the Origin check applies; exposing
 * the GUI beyond this machine is unsupported.
 */
export function webRequestForbiddenReason(input: {
  readonly bindHost: string;
  readonly host: string | undefined;
  readonly origin?: string | undefined;
  readonly scheme?: "http" | "https" | undefined;
  readonly secFetchSite?: string | undefined;
  readonly isApiPath?: boolean | undefined;
}): string | undefined {
  const host = input.host?.trim().toLowerCase();
  if (isLoopbackBindHost(input.bindHost)) {
    const hostname = host === undefined || host.length === 0 ? undefined : hostHeaderHostname(host);
    const bindName = input.bindHost.trim().toLowerCase();
    const allowed =
      hostname !== undefined &&
      (LOOPBACK_HOSTNAMES.has(hostname) || hostname === bindName || hostname === `[${bindName}]`);
    if (!allowed) {
      return `Host ${JSON.stringify(input.host ?? "")} is not this local server (use 127.0.0.1, localhost or [::1])`;
    }
  }
  if (input.origin !== undefined) {
    const origin = input.origin.trim().toLowerCase();
    // A TLS server accepts only its https origin. A plain-HTTP server may sit behind a TLS-terminating
    // proxy, where the browser's page (and so its Origin) is https://<host>: accept both schemes there.
    const expectedOrigins = input.scheme === "https" ? [`https://${host}`] : [`http://${host}`, `https://${host}`];
    if (host === undefined || host.length === 0 || !expectedOrigins.includes(origin)) {
      return `cross-origin request from ${JSON.stringify(input.origin)} refused (only this server's own page may call it)`;
    }
  }
  if (input.secFetchSite !== undefined) {
    const site = input.secFetchSite.trim().toLowerCase();
    if (input.isApiPath === true && site !== "same-origin") {
      return `cross-origin API request (Sec-Fetch-Site: ${JSON.stringify(input.secFetchSite)}) refused`;
    }
    if (input.isApiPath !== true && site !== "same-origin" && site !== "none") {
      return `cross-site request (Sec-Fetch-Site: ${JSON.stringify(input.secFetchSite)}) refused`;
    }
  }
  return undefined;
}

/**
 * Build (but do not necessarily announce) the web chat HTTP server. Returns a handle with the bound
 * port + a close(). Routes: GET `/` → the HTML page; POST `/api/chat` {message, sessionId} → run one
 * turn through the runtime and return the turn record. Bound to 127.0.0.1 by default (local-only).
 * Every request passes {@link webRequestForbiddenReason} first (cross-site / DNS-rebinding → 403).
 */
export async function createWebChatServer(options: CreateWebChatServerOptions = {}): Promise<WebChatServerHandle> {
  const host = webBindHost(options.host ?? "127.0.0.1");
  const resolvedProvider = options.provider !== undefined
    ? { provider: options.provider, model: options.provider.id }
    : await resolveWebProvider(options.backend, options.env ?? process.env, options.model);
  const model = resolvedProvider.model;
  const speechProvider = options.speechProvider ?? createServeSpeechProvider([], options.env ?? process.env)?.provider;
  const provider = options.maxOutputTokens !== undefined
    ? withMaxOutputTokens(resolvedProvider.provider, options.maxOutputTokens)
    : resolvedProvider.provider;
  // The web runtime carries the governed tool set + a sandbox rooted at the selected workspace.
  // The default chat agent declares no tools, so this remains inert for plain chat.
  const workspaceRoot = options.workspace ?? process.cwd();
  const webFetchAllowCidrs = options.webFetchAllowCidrs ?? loadChatConfig(workspaceRoot, options.env ?? process.env).webFetch?.allowCidrs;
  process.stderr.write(webReducedTrustNotice(directoryTrustAutoApprovalGate({ workspaceRoot, env: options.env ?? process.env }), workspaceRoot)); // ruling 92
  // A TOOLKIT IS NOT A TERMINAL FEATURE EITHER. Discovery used to attach `web_search` only when a Brave key was present,
  // so on a box without one (the default) the GUI had NO web search of any kind while the terminal always had a
  // keyless one, because the keyless fallback lived privately inside `chat/tool-runtime.ts`.
  // Measured on the clean HEAD build before this change: chat 41 tools, web 10, and no note anywhere
  // said the GUI could not search. `buildLocalSurfaceTools` is the seam that states the invariant
  // once — a local surface has exactly one `web_search` — so it cannot be true of one surface only.
  const { tools: fullToolkit, notes: toolkitNotes } = await buildLocalSurfaceTools(webTools(Object.hasOwn(options, "fetchUrl") ? options.fetchUrl : undefined), {
    env: options.env ?? process.env,
    workspaceRoot,
    ...(options.fetchProvider === undefined ? {} : { fetchProvider: options.fetchProvider }),
    ...(webFetchAllowCidrs !== undefined ? { webFetchAllowCidrs } : {})
  });
  // What this machine cannot offer and why (no Playwright browser, for one), for the Tools tab; notes that only say a family is on stay out.
  const unavailableToolNotes = toolkitNotes.filter((note) => /: unavailable\b/.test(note));
  // `--tools`: mount only the selected tools. Filtering here (not just in the agent spec) is what makes
  // `none` possible: an agent spec with an empty tool list means "the whole registry".
  const selectedNames = new Set(selectWebToolNames(options.toolSelection, fullToolkit.map((tool) => tool.name)));
  const tools = fullToolkit.filter((tool) => selectedNames.has(tool.name));
  // Governed memory store (injectable for tests; default in-memory) — wired into the app and surfaced
  // through /api/memory + the Memory tab so the native-memory differentiator is visible in the GUI.
  const memory: MemoryStore = options.memory ?? new InMemoryMemoryStore();
  // COGNITION IS NOT A TERMINAL FEATURE. This surface used to call `createOmega` with no organ
  // wiring: the same runtime and the same governed toolkit as the terminal chat, and none of the
  // context management, curiosity, tool-skill, pressure, embodiment, rot detection or adversarial
  // verification that the terminal builds on every turn — undeclared, so the GUI silently answered
  // out of a leaner agent than the CLI. `buildLocalSurfaceOrgans` is the ONE seam both local
  // surfaces build from, so they cannot drift apart again; the model-skeptic substitution it applies
  // is the same one the terminal declares whenever no isolated verifier sandbox exists.
  const organs = buildLocalSurfaceOrgans({
    provider,
    model,
    env: options.env ?? process.env
  });
  const app = createOmega({
    ...organs,
    providers: [provider],
    ...(speechProvider !== undefined ? { speechProvider } : {}),
    tools,
    memory,
    sandboxFactory: webSandboxFactory(workspaceRoot, webShellConfinement(options), options.trackCommand),
    // GATE-CMP-019 — the FOURTH assembly with an approval gate over the operator's own workspace (it once read no
    // trust posture, and in a REDUCED directory a `shell` line and a `file_delete` ran unattended). Keyed to this
    // server's workspace and the shared constructor the chat assemblies use. In a reduced directory every call that
    // reaches the network goes to the gate whatever the tool's own policy says, and the gate refuses it.
    approvalRequired: webReducedTrustApprovalRequirement(directoryTrustAutoApprovalGate({ workspaceRoot, env: options.env ?? process.env }), options.env ?? process.env),
    approveTool: createWebApprovalHandler({
      trustAllowsAutoApprovals: directoryTrustAutoApprovalGate({
        workspaceRoot,
        env: options.env ?? process.env
      }),
      workspaceRoot,
      env: options.env ?? process.env,
      // The same sandbox the tool call will run in answers first: refusals are final, and what its
      // shell-line guard cannot check in advance is denied (this surface cannot ask).
      inspect: (request) => inspectBeforeApproval(webSandbox(workspaceRoot, webShellConfinement(options)), request)
    }),
    approvalRiskThreshold: "high"
  });
  const baseAgent = webAgent(model);
  // Declare the agent's tool inventory explicitly as exactly what the runtime registry holds. An
  // undeclared (`undefined`) inventory means "the whole registry" at run time
  // (`ToolRegistry.list(undefined)`), which is the same set in the same order — but it would make
  // this surface's composition attestation record ZERO mounted tools while the model sees all of
  // them. The declaration changes nothing the provider sees and everything the record says.
  const toolkitNames = app.runtime.tools.list().map((tool) => tool.name);
  const agent: OmegaAgent = options.agentSpec !== undefined
    ? webAgentFromSpec(baseAgent, options.agentSpec, model, toolkitNames)
    : { ...baseAgent, spec: { ...baseAgent.spec, tools: toolkitNames } };
  app.registerAgent(agent);
  // ONE act, at construction: seal this surface's parity attestation against the controller the
  // server will actually run (web-surface-attestation.ts). Never throws by posture — a bookkeeping
  // record must not decide whether the chat server starts.
  const attestedWebSurface = attestWebChatSurface({
    app,
    agentSpec: agent.spec,
    executionId: createId("web-chat-server"),
    provider,
    memory,
    organs: organs as Readonly<Record<string, unknown>>,
    sandboxRestrictions: webSandboxRestrictions(webShellConfinement(options)),
    workspaceRoot
  });
  const sessions = new Map<string, WebSession>();
  const runLog: RunLogEntry[] = [];
  if ((options.tlsCert === undefined) !== (options.tlsKey === undefined)) {
    throw new Error("--tls-cert and --tls-key must be provided together");
  }
  const secure = options.tlsCert !== undefined && options.tlsKey !== undefined;
  const scheme = secure ? "https" : "http";
  let server!: Server | HttpsServer;
  const turns = createWebTurns();
  const env = options.env ?? process.env;
  const failureOf: WebFailureOf = (error, signal) =>
    turns.cancelled(signal) ?? webTurnFailure(error, { backend: options.backend ?? (env.OMEGA_CHAT_LIVE ? "gateway" : undefined), env });

  const gate = webSessionGate(() => (server.address() as AddressInfo).port);
  const requestHandler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void => {
    const url = webRequestUrl(req.url);
    if (url === undefined) {
      req.resume();
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "the request target is not a valid path" }));
      return;
    }
    const origin = req.headers.origin;
    const secFetchSite = req.headers["sec-fetch-site"];
    const forbidden = webRequestForbiddenReason({
      bindHost: host,
      host: req.headers.host,
      origin: typeof origin === "string" ? origin : undefined,
      scheme,
      secFetchSite: typeof secFetchSite === "string" ? secFetchSite : undefined,
      isApiPath: url.pathname.startsWith("/api/")
    });
    if (forbidden !== undefined) {
      req.resume(); // drain any body; the request is not read
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden", reason: forbidden }));
      return;
    }
    if (gate.answer(req, url, res)) return;
    if (req.method === "GET" && url.pathname === "/") {
      const nonce = randomBytes(18).toString("base64"); res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'nonce-${nonce}'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` });
      res.end(renderWebChatPage(model, nonce, speechProvider !== undefined));
      return;
    }
    if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
      handleWebManifest(res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/service-worker.js") {
      handleServiceWorker(res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chat") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 200_000) {
          req.destroy(); // bound request size
        }
      });
      req.on("end", () => {
        void handleChat(body, app, agent, sessions, runLog, turns, failureOf, res, workspaceRoot);
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/speech/transcribe") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 12_000_000) {
          req.destroy(); // bound an encoded recording before it reaches the provider
        }
      });
      req.on("end", () => {
        void handleSpeechTranscribe(body, speechProvider, turns, res);
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/traces") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ traces: [...runLog].reverse().map((entry) => ({ ...entry, reply: cutForDisplay(entry.reply, 240) })) })); // newest first; the page shows 240 characters
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/organs") {
      handleOrgans(runLog, app, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/memory") {
      void handleMemory(memory, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/learning") {
      void handleLearning(memory, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/tools") {
      handleTools(tools, res, unavailableToolNotes);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/capabilities") {
      // The unified mind's forged-capability plane: tools/skills the society evolved + shared.
      void (async () => {
        const caps = options.mindCapabilities !== undefined ? await options.mindCapabilities.recall(128) : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ capabilities: caps, total: caps.length }));
      })();
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/posture") {
      handlePosture(model, webApprovalPosture(directoryTrustAutoApprovalGate({ workspaceRoot, env: options.env ?? process.env })), res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/surface-parity") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(attestedWebSurface.attestation));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/overview") {
      void handleOverview(model, runLog, memory, res, agent.spec.name);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/ship") {
      handleShip(agent, model, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chat/stream") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 200_000) {
          req.destroy();
        }
      });
      req.on("end", () => {
        void handleChatStream(body, app, agent, sessions, runLog, turns, failureOf, res, workspaceRoot);
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/eval") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 200_000) {
          req.destroy();
        }
      });
      req.on("end", () => {
        void handleEval(body, app, agent, turns, failureOf, res);
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  };
  server = secure
    ? createHttpsServer({ cert: readFileSync(options.tlsCert!), key: readFileSync(options.tlsKey!) }, requestHandler)
    : createServer(requestHandler);

  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address() as AddressInfo;
  const port = address.port;
  return {
    server,
    model,
    port,
    url: webOrigin(host, port, scheme),
    surfaceParity: attestedWebSurface.attestation,
    launchUrl: `${webOrigin(host, port, scheme)}/?token=${gate.launchToken}`,
    newLaunchUrl: () => `${webOrigin(host, port, scheme)}/?token=${gate.renew()}`,
    cookie: gate.cookie(),
    runningRequests: () => turns.running(),
    close: (graceMs, now) => turns.stop(server, graceMs, now)
  };
}

async function handleChat(
  body: string,
  app: ReturnType<typeof createOmega>,
  agent: OmegaAgent,
  sessions: Map<string, WebSession>,
  runLog: RunLogEntry[],
  turns: WebTurns,
  failureOf: WebFailureOf,
  res: import("node:http").ServerResponse,
  workspaceRoot: string
): Promise<void> {
  let parsed: { message?: unknown; sessionId?: unknown; image?: unknown };
  try {
    parsed = JSON.parse(body || "{}") as { message?: unknown; sessionId?: unknown; image?: unknown };
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid JSON body" }));
    return;
  }
  const message = typeof parsed.message === "string" ? parsed.message.trim() : "";
  const sessionId = typeof parsed.sessionId === "string" && parsed.sessionId.length > 0 ? parsed.sessionId : "web";
  if (message.length === 0) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "empty message" }));
    return;
  }
  const session = sessions.get(sessionId) ?? { history: [] };
  sessions.set(sessionId, session);
  const signal = turns.signalFor(res);
  try {
    const output = await app.runtime.run(agent.spec, {
      input: buildTurnInput(message, parsed.image),
      sessionId,
      signal,
      ...(session.history.length > 0 ? { history: [...session.history] } : {})
    }, { completionContract: { checkClaimedFiles: true, maxContinuations: 0 } });
    const reply = typeof output.content === "string"
      ? output.content
      : output.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    session.history.push({ role: "user", content: message });
    session.history.push({ role: "assistant", content: reply });
    pushRunLog(runLog, {
      runId: output.id,
      sessionId,
      input: message,
      reply,
      tools: output.toolResults.map((t) => ({ name: t.name, ok: t.ok })),
      ...(output.usage?.totalTokens !== undefined ? { totalTokens: output.usage.totalTokens } : {}),
      ...((rot: RunLogContextRot) => (rot.length > 0 ? { contextRot: rot } : {}))(projectContextRot(output.contextRot)),
      at: Date.now()
    });
    // The local model skeptic delivers an answer it could not confirm with a `refuted` receipt, or an
    // `abstained` one when its last call failed (interactive-verification.ts); the caveat travels
    // beside the reply, never inside history.
    const verificationCaveat = formatVerificationCaveat(output);
    const completionFileReceipt = chatCompletionFileCheck(output, workspaceRoot);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        reply,
        ...(verificationCaveat !== undefined ? { verificationCaveat } : {}),
        ...(completionFileReceipt !== undefined ? { completionFileCheck: completionFileReceipt } : {}),
        runId: output.id,
        ...(output.usage !== undefined ? { usage: output.usage } : {}),
        ...(output.memoriesRecalled !== undefined ? { recalled: output.memoriesRecalled.length } : {})
      })
    );
  } catch (error) {
    answerFailure(res, failedTurn(runLog, { sessionId, input: message }, failureOf(error, signal)));
  }
}

/**
 * Streaming chat (SSE): drives one turn through the runtime with `onModelStreamEvent`, writing each
 * model.stream.delta as a `data: {"delta":"…"}` SSE event so the web client renders tokens live, then
 * a terminal `data: {"done":true,"reply":…,"usage"?}` event. Same runtime + per-session history as the
 * non-streaming path; falls back to emitting the final content if the provider does not stream deltas.
 */
async function handleChatStream(
  body: string,
  app: ReturnType<typeof createOmega>,
  agent: OmegaAgent,
  sessions: Map<string, WebSession>,
  runLog: RunLogEntry[],
  turns: WebTurns,
  failureOf: WebFailureOf,
  res: import("node:http").ServerResponse,
  workspaceRoot: string
): Promise<void> {
  let parsed: { message?: unknown; sessionId?: unknown; image?: unknown };
  try {
    parsed = JSON.parse(body || "{}") as { message?: unknown; sessionId?: unknown; image?: unknown };
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid JSON body" }));
    return;
  }
  const message = typeof parsed.message === "string" ? parsed.message.trim() : "";
  const sessionId = typeof parsed.sessionId === "string" && parsed.sessionId.length > 0 ? parsed.sessionId : "web";
  if (message.length === 0) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "empty message" }));
    return;
  }
  const sse = (data: Record<string, unknown>): void => {
    // The headers wait for the first frame, so a turn that fails before it is answered with a status of its own.
    if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const session = sessions.get(sessionId) ?? { history: [] };
  sessions.set(sessionId, session);
  let streamed = "";
  const signal = turns.signalFor(res);
  try {
    const output = await app.runtime.run(
      agent.spec,
      { input: buildTurnInput(message, parsed.image), sessionId, signal, ...(session.history.length > 0 ? { history: [...session.history] } : {}) },
      {
        completionContract: { checkClaimedFiles: true, maxContinuations: 0 },
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta" && event.content !== undefined) {
            const text = typeof event.content === "string"
              ? event.content
              : event.content.map((part) => (part.type === "text" ? part.text : "")).join("");
            if (text.length > 0) {
              streamed += text;
              sse({ delta: text });
            }
          }
        }
      }
    );
    const reply = streamed.length > 0
      ? streamed
      : typeof output.content === "string"
        ? output.content
        : output.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (streamed.length === 0 && reply.length > 0) {
      sse({ delta: reply }); // provider didn't stream → send the whole reply once
    }
    session.history.push({ role: "user", content: message });
    session.history.push({ role: "assistant", content: reply });
    pushRunLog(runLog, {
      runId: output.id,
      sessionId,
      input: message,
      reply,
      tools: output.toolResults.map((t) => ({ name: t.name, ok: t.ok })),
      ...(output.usage?.totalTokens !== undefined ? { totalTokens: output.usage.totalTokens } : {}),
      ...((rot: RunLogContextRot) => (rot.length > 0 ? { contextRot: rot } : {}))(projectContextRot(output.contextRot)),
      at: Date.now()
    });
    // Same caveat as the terminal: shown under the streamed answer, kept out of session history.
    const verificationCaveat = formatVerificationCaveat(output);
    const completionFileReceipt = chatCompletionFileCheck(output, workspaceRoot);
    if (verificationCaveat !== undefined) sse({ delta: `\n\n${verificationCaveat}` });
    if (completionFileReceipt?.notice !== undefined) sse({ delta: `\n\n${completionFileReceipt.notice}` });
    sse({
      done: true,
      reply,
      ...(verificationCaveat !== undefined ? { verificationCaveat } : {}),
      ...(completionFileReceipt !== undefined ? { completionFileCheck: completionFileReceipt } : {}),
      runId: output.id,
      ...(output.usage !== undefined ? { usage: output.usage } : {}),
      ...(output.memoriesRecalled !== undefined ? { recalled: output.memoriesRecalled.length } : {})
    });
  } catch (error) {
    const failure = failedTurn(runLog, { sessionId, input: message }, failureOf(error, signal));
    if (res.headersSent) sse({ error: failure.message });
    else answerFailure(res, failure);
  } finally {
    res.end();
  }
}

/**
 * GET /api/memory — the Memory tab's data: what the agent remembers (governed memory records),
 * newest first. A renderer over the SAME governed `MemoryStore` the runtime writes to — the GUI never
 * holds a divergent memory, surfacing the native-memory differentiator (scope + provenance) directly.
 */
async function handleMemory(memory: MemoryStore, res: import("node:http").ServerResponse): Promise<void> {
  try {
    const records: MemoryRecord[] = await memory.list();
    const items = records
      .map((record) => {
        const provenance = readMemoryProvenance(record);
        return {
          id: record.id,
          scope: record.scope,
          content: record.content.length > 280 ? `${record.content.slice(0, 279)}…` : record.content,
          tags: record.tags,
          createdAt: record.createdAt,
          // Where this memory came from — the "see what it knows AND who told it that" surface.
          provenance: provenance === undefined
            ? null
            : {
                source: provenance.source,
                ...(provenance.writerAgentId !== undefined ? { writerAgentId: provenance.writerAgentId } : {}),
                ...(provenance.gateStatus !== undefined ? { gateStatus: provenance.gateStatus } : {})
              }
        };
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ memory: items, total: items.length }));
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error)) }));
  }
}

/**
 * GET /api/learning — the Learning tab's data: the durable conventions the agent has LEARNED over
 * time (memory records tagged `convention`/`learned`), distinct from raw session memory. This is the
 * "continual learning" differentiator made visible — what the agent picked up from your corrections
 * and will apply in later sessions. A renderer over the same governed store (no divergent state).
 */
async function handleLearning(memory: MemoryStore, res: import("node:http").ServerResponse): Promise<void> {
  try {
    const records: MemoryRecord[] = await memory.list();
    const items = records
      .filter((record) => record.tags.includes("convention") || record.tags.includes("learned") || record.kind === "procedural")
      .map((record) => ({
        id: record.id,
        content: record.content.length > 280 ? `${record.content.slice(0, 279)}…` : record.content,
        tags: record.tags,
        createdAt: record.createdAt
      }))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ learning: items, total: items.length }));
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error)) }));
  }
}

/**
 * GET /api/tools — the Tools tab's data: the governed capability surface available to agents in this
 * Omega (built-in + any wired), each with its risk tier and access mode. Surfaces the
 * governed-tools-with-visible-risk differentiator (what an agent CAN do, and how dangerous it is).
 */
function handleTools(tools: readonly ToolDefinition[], res: import("node:http").ServerResponse, notes: readonly string[] = []): void {
  const items = tools.map((tool) => {
    const annotations = tool.annotations;
    return {
      name: tool.name,
      risk: annotations?.risk ?? "unspecified",
      readOnly: annotations?.readOnly === true,
      destructive: annotations?.destructive === true,
      description: tool.description.length > 160 ? `${tool.description.slice(0, 159)}…` : tool.description
    };
  });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ tools: items, total: items.length, notes }));
}

/**
 * GET /api/posture — the Safety tab's data: the agent's protection posture, visible by default (the
 * "protection design" surface). Reflects the ACTUAL wired protections — sandbox root-confinement +
 * anti-leak + command denylist, the fail-closed approval policy, and governed memory — so the GUI
 * shows how much an agent is allowed to do and where it is stopped, not a decorative badge.
 */
function handlePosture(model: string, approval: ReturnType<typeof webApprovalPosture>, res: import("node:http").ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    posture: {
      model,
      sandbox: {
        rootConfined: true,
        inheritEnv: false,
        forbiddenPaths: WEB_FORBIDDEN_PATHS,
        deniedCommands: WEB_DENIED_COMMANDS
      },
      approval,
      memory: { scope: "session", governed: true }
    }
  }));
}

/**
 * GET /api/overview — the Command Center's data: one aggregated read of the agent's live state (model,
 * runs so far, remembered items, safety posture summary) so the landing is an ANCHOR decision surface
 * (scan → drill into a surface → return), not a tab grid. Composes the same backend artifacts the
 * other surfaces render — no divergent state.
 */
async function handleOverview(
  model: string,
  runLog: readonly RunLogEntry[],
  memory: MemoryStore,
  res: import("node:http").ServerResponse,
  agentName: string
): Promise<void> {
  let memoryCount = 0;
  try {
    memoryCount = (await memory.list()).length;
  } catch {
    memoryCount = 0;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    overview: {
      agent: agentName,
      model,
      runs: runLog.length,
      remembered: memoryCount,
      safety: { sandbox: "root-confined + anti-leak", approval: "fail-closed" },
      surfaces: ["chat", "tools", "memory", "learning", "eval", "safety", "ship", "trace"]
    }
  }));
}

/**
 * GET /api/organs — a read-only view of the self-correction the runtime recorded across the run log.
 * Today this surfaces context-rot signals, the one such output the runtime carries on RunOutput: when the
 * agent caught a rotten, empty or mismatched tool result, and how it handled it (continue, pause or halt
 * for review). Each entry is evidence captured from a completed run, never a made-up signal, so the GUI
 * can show the agent's self-correction without querying the runtime again. In-loop model hints are not
 * on RunOutput, so they are not reported here.
 */
function handleOrgans(
  runLog: readonly RunLogEntry[],
  app: ReturnType<typeof createOmega>,
  res: import("node:http").ServerResponse
): void {
  const events: Array<{ runId: string | undefined; sessionId: string; at: number; kind: string; disposition: string; toolName: string; turn: number; detail: string }> = [];
  let runsWithRot = 0;
  for (const entry of runLog) {
    if (entry.contextRot === undefined || entry.contextRot.length === 0) {
      continue;
    }
    runsWithRot += 1;
    for (const signal of entry.contextRot) {
      events.push({ runId: entry.runId, sessionId: entry.sessionId, at: entry.at, ...signal });
    }
  }
  events.sort((left, right) => right.at - left.at); // newest first
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    organs: {
      // WHAT IS CONSTRUCTED, read off the live runtime rather than asserted. This surface answered
      // with no organs at all for its whole life and nothing here said so — an absent organ was
      // indistinguishable from an organ that simply had not fired yet. Each flag below is the
      // presence of the actual runtime member, so "false" is a fact about this process.
      constructed: {
        contextManager: app.runtime.contextManager !== undefined,
        curiosity: app.runtime.curiosity !== undefined,
        toolSkill: app.runtime.toolSkill !== undefined,
        toolForge: app.runtime.toolForge !== undefined,
        foraging: app.runtime.foraging !== undefined,
        pressure: app.runtime.pressure !== undefined,
        embodiment: app.runtime.embodiment !== undefined,
        rotDetector: app.runtime.rotDetector !== undefined,
        toolForgeEngine: app.runtime.toolForgeEngine !== undefined
      },
      contextRot: {
        events,
        total: events.length,
        runsAffected: runsWithRot,
        runsObserved: runLog.length,
        note: "Context-rot is the organ output the runtime surfaces on each RunOutput; entries here are observed from real runs (read-only). Curiosity/foraging act as in-loop hints and are not surfaced as run-level signals yet."
      }
    }
  }));
}

/**
 * POST /api/eval — the Evaluate tab's runner: run each case through the SAME runtime the chat uses and
 * score it against a substring expectation (an honest, transparent check — not a hidden judge), then
 * return a case-level scorecard (the trace-first, case-table eval UX the research calls for). Bounded
 * to 20 cases. Each case really runs the agent, so the scorecard is real evidence, not a mock.
 */
async function handleEval(
  body: string,
  app: ReturnType<typeof createOmega>,
  agent: OmegaAgent,
  turns: WebTurns,
  failureOf: WebFailureOf,
  res: import("node:http").ServerResponse
): Promise<void> {
  let parsed: { cases?: unknown };
  try {
    parsed = JSON.parse(body || "{}") as { cases?: unknown };
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid JSON body" }));
    return;
  }
  const rawCases = Array.isArray(parsed.cases) ? parsed.cases : [];
  const cases = rawCases
    .filter((c): c is { input: string; expectContains?: unknown } => Boolean(c) && typeof (c as { input?: unknown }).input === "string")
    .slice(0, 20);
  const results: Array<{ input: string; expectContains: string; output: string; passed: boolean; error?: string }> = [];
  const signal = turns.signalFor(res);
  for (const c of cases) {
    if (signal.aborted) break;
    const expect = typeof c.expectContains === "string" ? c.expectContains : "";
    try {
      const output = await app.runtime.run(agent.spec, { input: buildTurnInput(c.input, undefined), signal });
      const reply = typeof output.content === "string"
        ? output.content
        : output.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      const passed = expect.length === 0 ? true : reply.toLowerCase().includes(expect.toLowerCase());
      results.push({ input: c.input, expectContains: expect, output: cutForDisplay(reply, 200), passed });
    } catch (error) {
      results.push({ input: c.input, expectContains: expect, output: "", passed: false, error: failureOf(error, signal).message });
    }
  }
  const cancelled = turns.cancelled(signal);
  if (cancelled !== undefined) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: cancelled.message }));
    return;
  }
  const passed = results.filter((r) => r.passed).length;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ eval: { results, passed, total: results.length } }));
}

/**
 * GET /api/ship — the Ship tab's data: an HONEST lightweight release-readiness preview. The gates are
 * real (they reflect the actual agent spec + the wired protections), not decorative; promotion is
 * fail-closed (blocked unless every required gate passes). It is explicitly NOT the full GA bar — the
 * complete release gates (eval scorecard + proof receipts) run through the release registry
 * (`omega release` / assertAgentReleaseReady); this surface says so rather than faking that evidence.
 */
function handleShip(agent: OmegaAgent, model: string, res: import("node:http").ServerResponse): void {
  const gate = (id: string, ok: boolean, summary: string) => ({ id, status: ok ? "pass" : "fail", required: true, summary });
  const gates = [
    gate("instructions", agent.spec.instructions.trim().length > 0, "the agent has a system instruction"),
    gate("model", typeof model === "string" && model.length > 0, "a model/provider is configured"),
    gate("memory_governed", agent.spec.memory !== undefined, "memory is governed (scoped)"),
    gate("sandbox_governed", true, "tools run root-confined with anti-leak"),
    gate("approval_fail_closed", true, "destructive actions are denied unless approved (fail-closed)")
  ];
  const ready = gates.every((g) => g.status === "pass");
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    ship: {
      ready,
      decision: ready ? "promotable (development bar)" : "blocked",
      gates,
      note: "Pre-release sanity gates. The full GA bar — eval scorecard + proof receipts — runs through the release registry (omega release); this preview does not fake that evidence."
    }
  }));
}

const WEB_SPEECH_MAX_BYTES = 8 * 1024 * 1024;

/** GET /manifest.webmanifest: the web app manifest, so a browser can install the page as an app. */
function handleWebManifest(res: import("node:http").ServerResponse): void {
  res.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify({ name: "Omega Chat", short_name: "Omega", start_url: "/", display: "standalone", background_color: "#0a0b0f", theme_color: "#7c83ff", icons: [] }));
}

/** GET /service-worker.js: a service worker that only claims the page, which a browser needs before it offers to install it. */
function handleServiceWorker(res: import("node:http").ServerResponse): void {
  res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "service-worker-allowed": "/" });
  res.end(`self.addEventListener("install", () => self.skipWaiting()); self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));`);
}

/** POST /api/speech/transcribe: transcribe a recorded audio data URL with the configured speech provider. */
async function handleSpeechTranscribe(
  body: string,
  speechProvider: OmegaSpeechProvider | undefined,
  turns: WebTurns,
  res: import("node:http").ServerResponse
): Promise<void> {
  if (speechProvider === undefined) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Voice input is not configured. Set OMEGA_SPEECH_BASE_URL and reload the web chat." }));
    return;
  }
  let parsed: { audio?: unknown; mimeType?: unknown };
  try {
    parsed = JSON.parse(body || "{}");
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid JSON body" }));
    return;
  }
  if (typeof parsed.audio !== "string" || parsed.audio.length === 0) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "audio recording is required" }));
    return;
  }
  const match = /^data:([^,]*),([A-Za-z0-9+/=_-]+)$/.exec(parsed.audio);
  const encoded = match?.[2] ?? parsed.audio;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(encoded)) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "audio recording must be base64 encoded" }));
    return;
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > WEB_SPEECH_MAX_BYTES) {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `audio recording must be between 1 byte and ${WEB_SPEECH_MAX_BYTES} bytes` }));
    return;
  }
  const dataMime = match?.[1]?.split(";", 1)[0];
  const mimeType = typeof parsed.mimeType === "string" && parsed.mimeType.length > 0
    ? parsed.mimeType.slice(0, 120)
    : dataMime || "audio/webm";
  const filename = mimeType.includes("wav") ? "voice.wav" : mimeType.includes("mp4") ? "voice.mp4" : "voice.webm";
  const signal = turns.signalFor(res);
  try {
    const result = await speechProvider.transcribe({ audio: new Uint8Array(bytes), mimeType, filename, signal });
    const text = result.text.trim();
    if (text.length === 0) {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "No words were detected. Try recording again." }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text }));
  } catch (error) {
    const message = cutForDisplay(maskCaughtErrorText(error, error instanceof Error ? error.message : String(error)), 300);
    answerFailure(res, turns.cancelled(signal) ?? { status: 502, message });
  }
}

/** The self-contained web page (inline CSS + vanilla JS — no build step, no dependencies). */
function renderWebChatPage(model: string, nonce: string, speechAvailable = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="manifest" href="/manifest.webmanifest" />
<meta name="theme-color" content="#7c83ff" />
<title>Omega Chat</title>
<style nonce="${escapeHtml(nonce)}">
  :root {
    color-scheme: dark;
    --bg: #0a0b0f; --panel: #14161d; --panel-2: #181b23; --line: #232733; --line-2: #2c313d;
    --fg: #e9ebef; --fg-2: #c4c9d4; --muted: #8a909e; --faint: #646b7a;
    --accent: #7c83ff; --accent-2: #9a6bff; --ok: #46d39a; --bad: #ff6b6b;
    --max: 820px; --radius: 12px;
  }
  * { box-sizing: border-box; }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-thumb { background: #2a2f3b; border-radius: 8px; border: 2px solid var(--bg); }
  body { margin: 0; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
         background: radial-gradient(1100px 600px at 80% -10%, #161a2b 0%, var(--bg) 55%); color: var(--fg);
         display: flex; flex-direction: column; height: 100vh; -webkit-font-smoothing: antialiased; }
  header { padding: 0 20px; height: 56px; flex: none; border-bottom: 1px solid var(--line);
           display: flex; align-items: center; gap: 12px; background: rgba(10,11,15,.7); backdrop-filter: blur(10px); }
  .brand { display: flex; align-items: center; gap: 9px; font-weight: 700; letter-spacing: .2px; font-size: 16px; }
  .brand .dot { width: 18px; height: 18px; border-radius: 6px; background: linear-gradient(135deg, var(--accent), var(--accent-2)); box-shadow: 0 0 16px rgba(124,131,255,.5); }
  header small { font-weight: 400; color: var(--muted); font-size: 12.5px; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .tabs { margin-left: auto; display: flex; gap: 4px; flex-wrap: nowrap; }
  .tab { background: transparent; color: var(--muted); border: 1px solid transparent; border-radius: 8px;
         padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; transition: all .14s ease; }
  .tab:hover { color: var(--fg-2); background: rgba(255,255,255,.04); }
  .tab.active { background: var(--panel); color: var(--fg); border-color: var(--line-2); box-shadow: 0 1px 0 rgba(255,255,255,.03) inset; }
  #trace, #memory, #tools, #safety, #home, #evalv, #ship, #learning {
    flex: 1; overflow-y: auto; padding: 24px 20px; display: none; flex-direction: column; gap: 12px;
    width: 100%; max-width: var(--max); margin: 0 auto; }
  #trace.show, #memory.show, #tools.show, #safety.show, #home.show, #evalv.show, #ship.show, #learning.show { display: flex; }
  h2, h3 { margin: 4px 0; font-weight: 650; letter-spacing: .2px; }
  .pass { color: var(--ok); } .fail { color: var(--bad); }
  .cc { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 14px; }
  .cc-card { background: linear-gradient(180deg, var(--panel-2), var(--panel)); border: 1px solid var(--line);
             border-radius: var(--radius); padding: 16px; cursor: pointer; transition: transform .14s ease, border-color .14s ease; }
  .cc-card:hover { transform: translateY(-2px); border-color: var(--line-2); }
  .cc-card .n { font-size: 24px; font-weight: 650; color: var(--fg); } .cc-card .l { font-size: 12.5px; color: var(--muted); margin-top: 3px; }
  #log.hide { display: none; }
  .trace-row { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 12px 16px; }
  .trace-row .q { color: var(--fg-2); } .trace-row .a { color: var(--muted); margin-top: 4px; } .trace-row .meta { margin-top: 5px; }
  #log { flex: 1; overflow-y: auto; padding: 24px 20px 8px; display: flex; flex-direction: column; gap: 18px; align-items: center; }
  .turn { width: 100%; max-width: var(--max); display: flex; flex-direction: column; }
  .turn.you { align-items: flex-end; } .turn.omega { align-items: flex-start; }
  .role { font-size: 11px; text-transform: uppercase; letter-spacing: .6px; color: var(--faint); margin-bottom: 5px; }
  .bubble { padding: 11px 15px; border-radius: 14px; white-space: pre-wrap; max-width: 88%; line-height: 1.6; }
  .you .bubble { background: linear-gradient(135deg, var(--accent), var(--accent-2)); color: #fff; border-bottom-right-radius: 5px; box-shadow: 0 6px 20px rgba(124,131,255,.18); }
  .omega .bubble { background: var(--panel); border: 1px solid var(--line); color: var(--fg); border-bottom-left-radius: 5px; }
  .meta { font-size: 11px; color: var(--faint); margin-top: 5px; }
  form { display: flex; gap: 10px; padding: 14px 20px 18px; align-items: center; }
  .composer { width: 100%; max-width: var(--max); margin: 0 auto; display: flex; gap: 10px; align-items: center;
              background: var(--panel); border: 1px solid var(--line-2); border-radius: 14px; padding: 6px 6px 6px 8px;
              transition: border-color .14s ease, box-shadow .14s ease; }
  .composer:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(124,131,255,.16); }
  input { flex: 1; min-width: 0; background: transparent; color: var(--fg); border: 0; padding: 9px 8px; font: inherit; outline: none; }
  input::placeholder { color: var(--faint); }
  button { background: linear-gradient(135deg, var(--accent), var(--accent-2)); color: #fff; border: 0; border-radius: 10px;
           padding: 9px 18px; font: inherit; font-weight: 600; cursor: pointer; transition: opacity .14s ease, transform .08s ease; }
  button:hover:not(:disabled) { opacity: .92; } button:active:not(:disabled) { transform: scale(.97); }
  button:disabled { opacity: .45; cursor: default; }
  #attach, #voice { background: transparent; color: var(--muted); padding: 8px 10px; font-size: 16px; }
  #attach:hover:not(:disabled), #voice:hover:not(:disabled) { color: var(--fg); }
  #voice.recording { color: var(--bad); animation: pulse 1.1s ease-in-out infinite; }
  .copy { align-self: flex-start; background: transparent; color: var(--muted); border: 1px solid var(--line); padding: 4px 8px; font-size: 11px; margin-top: 6px; }
  .copy:hover:not(:disabled) { color: var(--fg); border-color: var(--line-2); }
  @keyframes pulse { 50% { opacity: .45; } } @media (max-width: 900px) { header { height: auto; min-height: 56px; padding: 8px 12px; flex-wrap: wrap; row-gap: 6px; } .brand { flex: none; white-space: nowrap; } header small { flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; } .tabs { flex: 1 0 100%; margin-left: 0; min-width: 0; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; -webkit-overflow-scrolling: touch; } .tabs::-webkit-scrollbar { display: none; } .tab { flex: none; white-space: nowrap; } }
  .echo-banner { flex: none; width: 100%; max-width: var(--max); margin: 14px auto 0; padding: 11px 15px; border-radius: var(--radius); border: 1px solid #6b5a1f; background: #1f1a0b; color: #f3dc8a; font-size: 13.5px; line-height: 1.55; } .echo-banner strong { color: #ffe9a3; } .echo-banner code { background: rgba(255,255,255,.07); padding: 1px 5px; border-radius: 5px; font-size: 12.5px; }
</style>
</head>
<body>
  <header>
    <span class="brand"><span class="dot"></span>Omega</span>
    <small>model: ${escapeHtml(webDisplayText(model, regExpReplace))}</small>
    <span class="tabs">
      <button class="tab" id="tab-home" type="button">Home</button>
      <button class="tab active" id="tab-chat" type="button">Chat</button>
      <button class="tab" id="tab-tools" type="button">Tools</button>
      <button class="tab" id="tab-memory" type="button">Memory</button>
      <button class="tab" id="tab-learning" type="button">Conventions</button>
      <button class="tab" id="tab-eval" type="button">Evaluate</button>
      <button class="tab" id="tab-safety" type="button">Safety</button>
      <button class="tab" id="tab-ship" type="button">Ship</button>
      <button class="tab" id="tab-trace" type="button">Traces</button>
    </span>
  </header>${model === "echo" ? webEchoBannerHtml() : ""}
  <div id="home"></div>
  <div id="log"></div>
  <div id="tools"></div>
  <div id="memory"></div>
  <div id="learning"></div>
  <div id="evalv"></div>
  <div id="safety"></div>
  <div id="ship"></div>
  <div id="trace"></div>
  <form id="f">
    <input type="file" id="img" accept="image/*" hidden />
    <div class="composer">
      <button id="attach" type="button" title="Attach an image" aria-label="Attach an image">📎</button>
      <button id="voice" type="button" title="${speechAvailable ? "Record a voice prompt" : "Voice input needs a configured speech provider"}" aria-label="Record a voice prompt">🎙</button>
      <input id="m" autocomplete="off" placeholder="Ask Omega anything…" autofocus />
      <button id="send" type="submit">Send</button>
    </div>
  </form>
<script nonce="${escapeHtml(nonce)}">
  const SESSION_HEADER = "x-omega-web-session";
  let sessionToken = "";
  (function captureSessionFromFragment() {
    if (typeof window === "undefined" || !window.location) return;
    const hash = window.location.hash || "";
    const match = /(?:^#|&)s=([^&]+)/.exec(hash);
    if (match && match[1]) {
      try { sessionToken = decodeURIComponent(match[1]); } catch (e) { sessionToken = match[1]; }
      try { if (window.history && window.history.replaceState) window.history.replaceState(null, "", window.location.pathname + window.location.search); } catch (e) {}
    }
  })();
  function apiFetch(path, init) {
    const opts = Object.assign({}, init || {});
    const hdrs = Object.assign({}, opts.headers || {});
    if (sessionToken) hdrs[SESSION_HEADER] = sessionToken;
    opts.headers = hdrs;
    opts.credentials = "omit";
    return fetch(path, opts);
  }
  const log = document.getElementById("log");
  const form = document.getElementById("f");
  const input = document.getElementById("m");
  const send = document.getElementById("send");
  // getRandomValues works on plain-http LAN pages; randomUUID is secure-context-only.
  const sessionId = "web-" + (() => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  })();
  let pendingImage = null; // a data:URL attached for the next message (native multimodal input)
  const imgInput = document.getElementById("img");
  const attach = document.getElementById("attach");
  attach.addEventListener("click", () => imgInput.click());
  imgInput.addEventListener("change", () => {
    const file = imgInput.files && imgInput.files[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { pendingImage = reader.result; attach.textContent = "📎✓"; };
    reader.readAsDataURL(file);
  });
  const voice = document.getElementById("voice");
  const speechAvailable = ${speechAvailable ? "true" : "false"};
  let voiceRecorder = null;
  let voiceStream = null;
  let voiceChunks = [];
  function stopVoiceStream() {
    if (voiceStream) voiceStream.getTracks().forEach((track) => track.stop());
    voiceStream = null;
  }
  function blobAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("could not read recording"));
      reader.readAsDataURL(blob);
    });
  }
  voice.addEventListener("click", async () => {
    if (voiceRecorder && voiceRecorder.state === "recording") {
      voiceRecorder.stop();
      return;
    }
    if (!speechAvailable) {
      add("omega", "Voice input is not configured. Set OMEGA_SPEECH_BASE_URL and reload the web chat.");
      return;
    }
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      add("omega", "This browser cannot record microphone audio. Use system dictation or a browser with MediaRecorder support.");
      return;
    }
    try {
      voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
      voiceRecorder = preferred ? new MediaRecorder(voiceStream, { mimeType: preferred }) : new MediaRecorder(voiceStream);
      voiceChunks = [];
      voiceRecorder.addEventListener("dataavailable", (event) => { if (event.data && event.data.size > 0) voiceChunks.push(event.data); });
      voiceRecorder.addEventListener("stop", async () => {
        const recorder = voiceRecorder;
        const blob = new Blob(voiceChunks, { type: recorder && recorder.mimeType || "audio/webm" });
        stopVoiceStream();
        voiceRecorder = null;
        voice.classList.remove("recording");
        voice.textContent = "…";
        voice.disabled = true;
        try {
          const dataUrl = await blobAsDataUrl(blob);
          const resp = await apiFetch("/api/speech/transcribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ audio: dataUrl, mimeType: blob.type || "audio/webm" }) });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) {
            add("omega", data.error || "Voice input could not be transcribed.");
          } else if (typeof data.text === "string" && data.text.trim()) {
            input.value = data.text.trim();
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
          } else {
            add("omega", "No words were detected. Try recording again.");
          }
        } catch (err) {
          add("omega", "Voice input failed: " + err);
        } finally {
          voice.disabled = false;
          voice.textContent = "🎙";
        }
      }, { once: true });
      voice.classList.add("recording");
      voice.textContent = "■";
      voice.title = "Stop recording and transcribe";
      voiceRecorder.start();
    } catch (err) {
      stopVoiceStream();
      voiceRecorder = null;
      voice.classList.remove("recording");
      voice.textContent = "🎙";
      add("omega", "Microphone access was not granted. " + err);
    }
  });
  function add(role, text, meta) {
    const t = document.createElement("div");
    t.className = "turn " + role;
    const r = document.createElement("div"); r.className = "role"; r.textContent = role === "you" ? "you" : "omega";
    const b = document.createElement("div"); b.className = "bubble"; b.textContent = webDisplayText(text);
    t.appendChild(r); t.appendChild(b);
    if (role === "omega") {
      const copy = document.createElement("button"); copy.className = "copy"; copy.type = "button"; copy.textContent = "Copy";
      copy.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(b.textContent || ""); copy.textContent = "Copied"; setTimeout(() => { copy.textContent = "Copy"; }, 1200); }
        catch (e) { copy.textContent = "Copy unavailable"; }
      });
      t.appendChild(copy);
    }
    if (meta) { const m = document.createElement("div"); m.className = "meta"; m.textContent = webDisplayText(meta); t.appendChild(m); }
    log.appendChild(t); log.scrollTop = log.scrollHeight;
    return b;
  }
  function notify(title, body) {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try { new Notification(title, { body: String(body).slice(0, 160), tag: "omega-turn" }); } catch (e) {}
  }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/service-worker.js").catch(() => {});
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const message = input.value.trim();
    if (!message) return;
    add("you", message + (pendingImage ? "  🖼" : ""));
    input.value = ""; send.disabled = true;
    const image = pendingImage; pendingImage = null; attach.textContent = "📎";
    const bubble = add("omega", "");
    try {
      // Stream tokens live via SSE (data: {delta} … data: {done,reply,usage}).
      const resp = await apiFetch("/api/chat/stream", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, sessionId, image }) });
      if (!resp.ok || !resp.body) {
        const data = await resp.json().catch(() => ({}));
        bubble.textContent = webDisplayText("error: " + (data.reason || data.error || resp.status));
      } else {
        const reader = resp.body.getReader(); const dec = new TextDecoder(); let buf = ""; let acc = "";
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\\n\\n")) >= 0) {
            const frame = buf.slice(0, nl); buf = buf.slice(nl + 2);
            const line = frame.split("\\n").find(function(l){ return l.indexOf("data: ") === 0; });
            if (!line) continue;
            let ev; try { ev = JSON.parse(line.slice(6)); } catch (e) { continue; }
            if (ev.delta) { acc += ev.delta; bubble.textContent = webDisplayText(acc); log.scrollTop = log.scrollHeight; }
            else if (ev.error) { bubble.textContent = webDisplayText((acc ? acc + "\\n\\n" : "") + "error: " + ev.error); }
            else if (ev.done) {
              if (!acc && ev.reply) bubble.textContent = webDisplayText(ev.reply);
              if (typeof Notification !== "undefined" && Notification.permission === "default") Notification.requestPermission().then(function(permission) { if (permission === "granted") notify("Omega finished", ev.reply || acc); }).catch(function() {});
              else notify("Omega finished", ev.reply || acc);
              const bits = [];
              if (ev.usage) bits.push(ev.usage.totalTokens + " tok");
              if (ev.recalled) bits.push("recalled " + ev.recalled);
              if (bits.length) bubble.parentElement.appendChild(Object.assign(document.createElement("div"), { className: "meta", textContent: webDisplayText("· " + bits.join(" · ")) }));
            }
          }
        }
      }
    } catch (err) { bubble.textContent = webDisplayText("error: " + err); }
    finally { send.disabled = false; input.focus(); }
  });

  // Each tab is a renderer over the same runtime artifacts.
  const trace = document.getElementById("trace");
  const memory = document.getElementById("memory");
  const tools = document.getElementById("tools");
  const safety = document.getElementById("safety");
  const home = document.getElementById("home");
  const evalv = document.getElementById("evalv");
  const ship = document.getElementById("ship");
  const learning = document.getElementById("learning");
  const tabChat = document.getElementById("tab-chat");
  const tabTrace = document.getElementById("tab-trace");
  const tabMemory = document.getElementById("tab-memory");
  const tabTools = document.getElementById("tab-tools");
  const tabSafety = document.getElementById("tab-safety");
  const tabHome = document.getElementById("tab-home");
  const tabEval = document.getElementById("tab-eval");
  const tabShip = document.getElementById("tab-ship");
  const tabLearning = document.getElementById("tab-learning");
  function show(which) {
    trace.classList.toggle("show", which === "trace");
    memory.classList.toggle("show", which === "memory");
    tools.classList.toggle("show", which === "tools");
    safety.classList.toggle("show", which === "safety");
    home.classList.toggle("show", which === "home");
    evalv.classList.toggle("show", which === "eval");
    ship.classList.toggle("show", which === "ship");
    learning.classList.toggle("show", which === "learning");
    log.classList.toggle("hide", which !== "chat");
    form.style.display = which === "chat" ? "flex" : "none";
    tabChat.classList.toggle("active", which === "chat");
    tabTrace.classList.toggle("active", which === "trace");
    tabMemory.classList.toggle("active", which === "memory");
    tabTools.classList.toggle("active", which === "tools");
    tabSafety.classList.toggle("active", which === "safety");
    tabHome.classList.toggle("active", which === "home");
    tabEval.classList.toggle("active", which === "eval");
    tabShip.classList.toggle("active", which === "ship");
    tabLearning.classList.toggle("active", which === "learning"); revealActiveTab(which);
    if (which === "trace") { renderTraces(); } // always refresh
    if (which === "memory") { renderMemory(); } // always refresh
    if (which === "tools") { renderTools(); } // always refresh
    if (which === "safety") { renderSafety(); } // always refresh
    if (which === "home") { renderHome(); } // always refresh
    if (which === "eval" && !evalv.dataset.init) { renderEval(); evalv.dataset.init = "1"; }
    if (which === "ship") { renderShip(); } // always refresh
    if (which === "learning") { renderLearning(); } // always refresh
  }
  tabLearning.addEventListener("click", () => show("learning")); function revealActiveTab(which = "chat") { const active = document.getElementById("tab-" + which); if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest", inline: "nearest" }); } revealActiveTab(); // a narrow tab strip scrolls sideways: keep the active tab visible
  async function renderLearning() {
    learning.replaceChildren(textElement("div", "meta", "loading…"));
    try {
      const data = await (await apiFetch("/api/learning")).json();
      const rows = data.learning || [];
      if (!rows.length) { learning.replaceChildren(textElement("div", "meta", "No convention records listed. This view lists stored convention-tagged or procedural records; it does not report later use.")); return; }
      learning.replaceChildren();
      const head = document.createElement("div"); head.className = "meta"; head.textContent = webDisplayText(rows.length + " stored convention/procedural record(s) — newest first. This view lists records and tags; it does not report later use.");
      learning.appendChild(head);
      rows.forEach(function(r) {
        const row = document.createElement("div"); row.className = "trace-row";
        const c = document.createElement("div"); c.className = "q"; appendIconText(c, "✦", "pass", " " + r.content);
        const m = document.createElement("div"); m.className = "meta"; m.textContent = webDisplayText("· " + (r.tags || []).join(", "));
        row.appendChild(c); row.appendChild(m); learning.appendChild(row);
      });
    } catch (err) { learning.replaceChildren(textElement("div", "meta", "error: " + err)); }
  }
  tabShip.addEventListener("click", () => show("ship"));
  async function renderShip() {
    ship.replaceChildren(textElement("div", "meta", "loading…"));
    try {
      const s = (await (await apiFetch("/api/ship")).json()).ship;
      ship.replaceChildren();
      const head = document.createElement("div"); head.className = "meta";
      head.append(document.createTextNode("Release readiness: "), textElement("span", s.ready ? "pass" : "fail", s.decision), document.createTextNode(" — promotion is fail-closed."));
      ship.appendChild(head);
      s.gates.forEach(function(g) {
        const row = document.createElement("div"); row.className = "trace-row";
        const q = document.createElement("div"); q.className = "q"; appendIconText(q, g.status === "pass" ? "✓" : "✗", g.status === "pass" ? "pass" : "fail", " " + g.id);
        const a = document.createElement("div"); a.className = "meta"; a.textContent = webDisplayText("· " + g.summary);
        row.appendChild(q); row.appendChild(a); ship.appendChild(row);
      });
      const note = document.createElement("div"); note.className = "meta"; note.textContent = webDisplayText(s.note); ship.appendChild(note);
    } catch (err) { ship.replaceChildren(textElement("div", "meta", "error: " + err)); }
  }
  tabEval.addEventListener("click", () => show("eval"));
  function renderEval() {
    evalv.replaceChildren();
    const intro = document.createElement("div"); intro.className = "meta";
    intro.textContent = "Trace-first eval: each case really runs the agent; the score is an honest substring check (input :: expected). Edit, then Run.";
    const ta = document.createElement("textarea");
    ta.value = "hello there :: hello\\nwhat is 2 + 2 :: 2\\nname a color :: ";
    ta.style.cssText = "width:100%;min-height:90px;background:#16181c;color:#e6e7e9;border:1px solid #2a2e34;border-radius:8px;padding:10px 14px;font:12px ui-monospace,monospace;";
    const go = document.createElement("button"); go.textContent = "Run eval"; go.className = "tab active"; go.style.alignSelf = "flex-start";
    const out = document.createElement("div");
    go.addEventListener("click", async () => {
      const cases = ta.value.split("\\n").map(function(line){ const i = line.indexOf("::"); return i < 0 ? { input: line.trim(), expectContains: "" } : { input: line.slice(0, i).trim(), expectContains: line.slice(i + 2).trim() }; }).filter(function(c){ return c.input.length; });
      if (!cases.length) return;
      go.disabled = true; out.replaceChildren(textElement("div", "meta", "running…"));
      try {
        const data = (await (await apiFetch("/api/eval", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cases }) })).json()).eval;
        out.replaceChildren();
        const head = document.createElement("div"); head.className = "meta"; head.textContent = webDisplayText("Scorecard: " + data.passed + "/" + data.total + " passed.");
        out.appendChild(head);
        data.results.forEach(function(r) {
          const row = document.createElement("div"); row.className = "trace-row";
          const q = document.createElement("div"); q.className = "q"; appendIconText(q, r.passed ? "✓" : "✗", r.passed ? "pass" : "fail", " " + r.input);
          const a = document.createElement("div"); a.className = "a"; a.textContent = webDisplayText("→ " + r.output);
          const m = document.createElement("div"); m.className = "meta"; m.textContent = webDisplayText(r.expectContains ? ("· expected: " + r.expectContains) : "· (ran, no expectation)");
          row.appendChild(q); row.appendChild(a); row.appendChild(m); out.appendChild(row);
        });
      } catch (err) { out.replaceChildren(textElement("div", "meta", "error: " + err)); }
      finally { go.disabled = false; }
    });
    evalv.appendChild(intro); evalv.appendChild(ta); evalv.appendChild(go); evalv.appendChild(out);
  }
  tabHome.addEventListener("click", () => show("home"));
  async function renderHome() {
    home.replaceChildren(textElement("div", "meta", "loading…"));
    try {
      const o = (await (await apiFetch("/api/overview")).json()).overview;
      home.replaceChildren();
      const head = document.createElement("div"); head.className = "meta"; head.textContent = webDisplayText(o.agent + " · model " + o.model + " · sandbox " + o.safety.sandbox + " · approval " + o.safety.approval);
      home.appendChild(head);
      const grid = document.createElement("div"); grid.className = "cc";
      function card(n, l, which) { const c = document.createElement("div"); c.className = "cc-card"; c.append(textElement("div", "n", n), textElement("div", "l", l)); c.addEventListener("click", () => show(which)); grid.appendChild(c); }
      card(o.runs, "runs → Traces", "trace");
      card(o.remembered, "remembered → Memory", "memory");
      card("Tools", "governed capabilities", "tools");
      card("Safety", "protection posture", "safety");
      card("Chat", "talk to the agent", "chat");
      home.appendChild(grid);
    } catch (err) { home.replaceChildren(textElement("div", "meta", "error: " + err)); }
  }
  tabChat.addEventListener("click", () => show("chat"));
  tabTrace.addEventListener("click", () => show("trace"));
  tabMemory.addEventListener("click", () => show("memory"));
  tabTools.addEventListener("click", () => show("tools"));
  tabSafety.addEventListener("click", () => show("safety"));
  async function renderSafety() {
    safety.replaceChildren(textElement("div", "meta", "loading…"));
    try {
      const p = (await (await apiFetch("/api/posture")).json()).posture;
      safety.replaceChildren();
      const head = document.createElement("div"); head.className = "meta"; head.textContent = "Protection posture — visible by default. How much this agent can do, and where it is stopped.";
      safety.appendChild(head);
      function card(title, lines) {
        const row = document.createElement("div"); row.className = "trace-row";
        const t = document.createElement("div"); t.className = "q"; t.textContent = webDisplayText(title);
        row.appendChild(t);
        lines.forEach(function(l){ const d = document.createElement("div"); d.className = "meta"; d.textContent = webDisplayText("· " + l); row.appendChild(d); });
        safety.appendChild(row);
      }
      card("Sandbox", ["root-confined: " + p.sandbox.rootConfined, "inherits host env: " + p.sandbox.inheritEnv, "anti-leak paths: " + p.sandbox.forbiddenPaths.join(", "), "denied commands: " + p.sandbox.deniedCommands.join(", ")]);
      card("Approval (fail-closed)", ["auto-approve: " + (p.approval.autoApprove.join(", ") || "none"), "denied: " + p.approval.denied.join(", "), p.approval.note]);
      card("Memory", ["scope: " + p.memory.scope, "governed: " + p.memory.governed]);
    } catch (err) { safety.replaceChildren(textElement("div", "meta", "error: " + err)); }
  }
  async function renderTools() {
    tools.replaceChildren(textElement("div", "meta", "loading…"));
    try {
      const data = await (await apiFetch("/api/tools")).json();
      const rows = data.tools || [];
      if (!rows.length) { tools.replaceChildren(textElement("div", "meta", "No tools available.")); return; }
      tools.replaceChildren();
      const head = document.createElement("div"); head.className = "meta"; head.textContent = webDisplayText(rows.length + " governed tool(s) — each with its risk tier. Dangerous actions are gated before they run.");
      tools.appendChild(head);
      (data.notes || []).forEach(function(note) { tools.appendChild(textElement("div", "meta", note)); });
      rows.forEach(function(t) {
        const row = document.createElement("div"); row.className = "trace-row";
        const mode = t.readOnly ? "read-only" : (t.destructive ? "writes/acts" : "—");
        const n = document.createElement("div"); n.className = "q"; n.textContent = webDisplayText(t.name + "  [" + t.risk + " · " + mode + "]");
        const d = document.createElement("div"); d.className = "a"; d.textContent = webDisplayText(t.description);
        row.appendChild(n); row.appendChild(d); tools.appendChild(row);
      });
    } catch (err) { tools.replaceChildren(textElement("div", "meta", "error: " + err)); }
  }
  async function renderMemory() {
    memory.replaceChildren(textElement("div", "meta", "loading…"));
    try {
      const data = await (await apiFetch("/api/memory")).json();
      const rows = data.memory || [];
      if (!rows.length) { memory.replaceChildren(textElement("div", "meta", "Nothing remembered yet. Chat a little, then come back — Omega remembers within a session (governed, fail-closed).")); return; }
      memory.replaceChildren();
      const head = document.createElement("div"); head.className = "meta"; head.textContent = webDisplayText(rows.length + " memory record(s) — newest first. Scoped + governed (the native memory other frameworks bolt on).");
      memory.appendChild(head);
      rows.forEach(function(r) {
        const row = document.createElement("div"); row.className = "trace-row";
        const c = document.createElement("div"); c.className = "q"; c.textContent = webDisplayText(r.content);
        const bits = [r.scope];
        if (r.tags && r.tags.length) bits.push(r.tags.join(","));
        if (r.provenance) {
          var prov = "via " + r.provenance.source;
          if (r.provenance.writerAgentId) prov += " (" + r.provenance.writerAgentId + ")";
          if (r.provenance.gateStatus) prov += " · gate:" + r.provenance.gateStatus;
          bits.push(prov);
        }
        const m = document.createElement("div"); m.className = "meta"; m.textContent = webDisplayText("· " + bits.join(" · "));
        row.appendChild(c); row.appendChild(m); memory.appendChild(row);
      });
    } catch (err) { memory.replaceChildren(textElement("div", "meta", "error: " + err)); }
  }
  async function renderTraces() {
    trace.replaceChildren(textElement("div", "meta", "loading…"));
    try {
      const data = await (await apiFetch("/api/traces")).json();
      const rows = data.traces || [];
      // Organ activity (read-only): context-rot self-correction observed across the run log.
      let organHead = "";
      try {
        const organs = (await (await apiFetch("/api/organs")).json()).organs;
        const cr = organs && organs.contextRot;
        if (cr && cr.total) organHead = "Organs: context-rot caught " + cr.total + " rotten tool-result(s) across " + cr.runsAffected + " run(s) — the agent's self-correction, observed live.";
      } catch (e) { /* organs view is best-effort; never blocks the trace list */ }
      if (!rows.length) { trace.replaceChildren(textElement("div", "meta", "No runs yet. Send a chat message, then come back.")); return; }
      trace.replaceChildren();
      const head = document.createElement("div"); head.className = "meta"; head.textContent = webDisplayText(rows.length + " run(s) — newest first. Each is a real run record (run id, tools, tokens).");
      trace.appendChild(head);
      if (organHead) { const oh = document.createElement("div"); oh.className = "meta"; appendIconText(oh, "◈", "pass", " " + organHead); trace.appendChild(oh); }
      rows.forEach(function(r) {
        const row = document.createElement("div"); row.className = "trace-row";
        const q = document.createElement("div"); q.className = "q"; q.textContent = webDisplayText("▸ " + r.input);
        const a = document.createElement("div"); a.className = "a"; if (r.error) appendIconText(a, "✗", "fail", " " + r.error); else a.textContent = webDisplayText(r.reply || "");
        const bits = r.runId ? [r.runId] : ["failed"];
        if (r.tools && r.tools.length) bits.push(r.tools.map(function(t){return t.name + (t.ok?"":"✗");}).join(","));
        if (r.totalTokens) bits.push(r.totalTokens + " tok");
        const m = document.createElement("div"); m.className = "meta"; m.textContent = webDisplayText("· " + bits.join(" · "));
        row.appendChild(q); row.appendChild(a); row.appendChild(m);
        // Per-run organ activity: a context-rot line when the agent caught a rotten tool result.
        if (r.contextRot && r.contextRot.length) {
          r.contextRot.forEach(function(s) {
            const cr = document.createElement("div"); cr.className = "meta";
            appendIconText(cr, "⚠ context-rot", "fail", " · " + s.kind + " → " + s.disposition + " · turn " + s.turn + " (" + s.toolName + "): " + s.detail);
            row.appendChild(cr);
          });
        }
        trace.appendChild(row);
      });
    } catch (err) { trace.replaceChildren(textElement("div", "meta", "error: " + err)); }
  }
  function textElement(tag, className, text) { const element = document.createElement(tag); element.className = className; element.textContent = webDisplayText(text); return element; } function appendIconText(target, icon, className, text) { target.appendChild(textElement("span", className, icon)); target.appendChild(document.createTextNode(webDisplayText(text))); } const webDisplayText = ${webDisplayText.toString()}; </script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

/** The `--port` value as a TCP port (an integer 0-65535, 0 = OS-assigned), or undefined when it is not one. */
function parseWebPort(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d{1,5}$/.test(raw)) {
    return undefined;
  }
  const port = Number(raw);
  return port <= 65535 ? port : undefined;
}

const WEB_VALUE_FLAGS = ["--backend", "--model", "--max-output-tokens", "--spec", "--tools", "--port", "--host", "--workspace", "--mind-dir", "--confine-shell", "--token-file", "--tls-cert", "--tls-key"];

/** The first argument `omega web` does not take: a flag it ignored, named only by its position, or a stray word, as typed; undefined when there is none. */
function webArgumentProblem(args: readonly string[]): string | undefined { const confine = shellConfinementFlagProblem(args); if (confine !== undefined) return confine;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (WEB_VALUE_FLAGS.includes(arg)) {
      if (args[index + 1] !== undefined && !args[index + 1]!.startsWith("--")) index += 1;
    }
    else if (arg !== "--allow-remote" && arg !== "--help" && arg !== "-h" && !arg.startsWith("--backend=")) {
      return arg.startsWith("-") ? unrecognisedOptionRefusal(arg, index + 1, { values: WEB_VALUE_FLAGS, switches: ["--allow-remote"] }) : `unexpected argument ${arg}.`; // by its position only
    }
  }
  return undefined;
}

/**
 * CLI entry: `omega web [--backend echo|gateway|vertex|<vendor>] [--spec FILE] [--tools SET] [--port N] [--host H] [--workspace DIR] [--confine-shell MODE] [--mind-dir DIR] [--max-output-tokens N] [--token-file FILE]`.
 * Starts the server and keeps it alive until SIGINT or SIGTERM, then closes it and returns 0.
 */
export async function webCommand(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      [
        "omega web [--backend echo|gateway|vertex|<vendor> [--model <id>]] [--spec <file>] [--tools all|core|none|<names>] [--port <n>] [--host <h> [--allow-remote]] [--tls-cert <file> --tls-key <file>] [--workspace <dir>] [--confine-shell auto|required|off] [--mind-dir <dir>] [--max-output-tokens <n>] [--token-file <file>]",
        "",
        "Start the Omega Chat web GUI — a dependency-free local web chat over the same runtime as",
        "`omega chat`. Binds 127.0.0.1 (local-only) by default and stops on Ctrl-C (SIGINT) or SIGTERM.",
        "",
        "  --backend echo       the offline echo model, no key (the default).",
        "  --backend gateway    an OpenAI-compatible endpoint: OMEGA_MODEL_BASE_URL (required; refused",
        "                       with exit 1 when unset), OMEGA_MODEL, OMEGA_MODEL_API_KEY.",
        "  --backend <vendor>   an Omega Connect vendor such as anthropic or openai, with a credential (`omega login`, its",
        `                       API-key env or ~/.omega/<vendor>.key); refused when there is none (${localServerNote()}).`,
        "  --backend vertex     Gemini on Vertex AI: first non-blank OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA,",
        "                       or GOOGLE_APPLICATION_CREDENTIALS names",
        "                       a service-account key file; refused when there is none.",
        "  --model <id>         the model on --backend (default: the vendor's, or its OMEGA_*_MODEL variable). A vendor",
        "                       the connect store does not know (cohere, bedrock, azure, ...) needs it.",
        "  --spec <file>        serve this agent spec instead of the built-in chat agent; the model comes from",
        "                       --backend, and the spec's tools can only narrow the web toolkit.",
        "  --tools <set>        which tools the agent is shown: all (default), core (no browser_* tools),",
        "                       none (plain chat) or a comma list of names. Every tool costs input tokens on",
        "                       every turn. Measured on gpt-4o-mini for a one-line question: all 5,057 input",
        "                       tokens, core 2,251, none 34.",
        "  --port <n>           an integer 0-65535; 0 (the default) lets the OS pick a free port.",
        "  --host <h>           the bind address (default 127.0.0.1). A non-loopback address exits 1",
        "                       unless --allow-remote is also given.",
        "  --allow-remote       allow a non-loopback --host. Pair with --tls-cert/--tls-key for direct HTTPS.",
        "  --tls-cert <file>    PEM certificate for direct HTTPS (must be paired with --tls-key).",
        "  --tls-key <file>     PEM private key for direct HTTPS (must be paired with --tls-cert).",
        "  --workspace <dir>    the sandbox root for the agent's file and shell tools (default: cwd).\n  --confine-shell <m>  OS confinement of the agent's shell commands: auto (the default; macOS seatbelt keeps writes\n                       in the workspace and secret paths unreadable), required (refuse a command where it is\n                       unavailable) or off. Without the flag, OMEGA_SHELL_CONFINEMENT, read as omega chat reads it.",
        "  --mind-dir <dir>     use a durable unified mind as the GUI's memory store and Tools-tab",
        "                       capabilities (default: OMEGA_CODE_WORKER_MIND_DIR; unset = in-memory).",
        "  --max-output-tokens <n>",
        "                       hold every model call's output at or below n tokens.",
        "  --token-file <file>  write the login token to this file (mode 0600), for a start with no terminal. The file",
        "                       stays on disk when omega web stops. SIGUSR2 makes omega web write a new token to it.",
        "",
        "OMEGA_CHAT_LIVE selects the gateway backend only when --backend is not given.",
        "",
        "The address it prints holds a login token that works once, within 10 minutes of the start: open it",
        "in your browser. For another browser, or once it is used or expired, press Enter in the terminal that",
        "runs omega web: it prints a new address, and open chats go on. Without that login every /api/ request",
        "is refused with 401. When the output is not a terminal the token is left out of it, so pass",
        "--token-file and open http://<host>:<port>/?token=<token> (https with --tls-cert).",
        "",
        "Requests whose Host is not 127.0.0.1, localhost or [::1], or whose Origin is not this server's",
        "own page, are refused with 403 (blocks other websites and DNS rebinding). --host 0.0.0.0 (or any",
        "non-loopback address) is refused unless --allow-remote is given; then the Host check does not",
        "apply. Use --tls-cert and --tls-key for direct HTTPS; without them omega web prints a warning on stderr.",
        ""
      ].join("\n")
    );
    return 0;
  }
  if (args.some((arg) => arg.startsWith("--backend="))) {
    process.stderr.write("\n  Use --backend VALUE; the --backend=VALUE form is not supported.\n");
    return 1;
  }
  const unknownArgument = webArgumentProblem(args);
  if (unknownArgument !== undefined) {
    process.stderr.write(`omega web: ${maskEchoedSpan(unknownArgument)}\nRun omega web --help for the flags it takes.\n`);
    return 2;
  }
  const backendIndex = args.indexOf("--backend");
  const backend = backendIndex >= 0 ? args[backendIndex + 1] : undefined;
  if (backendIndex >= 0 && backend === undefined) {
    process.stderr.write("\n  --backend requires a value: echo, gateway, vertex, or a supported Omega Connect vendor.\n");
    return 1;
  }
  const modelIndex = args.indexOf("--model");
  const model = modelIndex >= 0 ? args[modelIndex + 1] : undefined;
  if (modelIndex >= 0 && (model === undefined || model.startsWith("--"))) {
    process.stderr.write("\n  --model requires a model id.\n");
    return 1;
  }
  if (model !== undefined && backend === undefined) {
    process.stderr.write("\n  --model needs --backend <vendor>; without --backend the built-in echo model runs.\n");
    return 1;
  }
  const cap = parseMaxOutputTokens(valueAfter(args, "--max-output-tokens"));
  if (!cap.ok) {
    process.stderr.write(`\n  ${maskEchoedSpan(cap.message)}\n`);
    return 1;
  }
  const specIndex = args.indexOf("--spec");
  let agentSpec: AgentSpec | undefined;
  if (specIndex >= 0) {
    const specPath = args[specIndex + 1];
    if (specPath === undefined || specPath.startsWith("--")) {
      process.stderr.write("\n  --spec requires a path to an agent spec file.\n");
      return 1;
    }
    try {
      agentSpec = await loadWebAgentSpec(specPath);
    } catch (error) {
      process.stderr.write(`\n  ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
      return 1;
    }
  }
  const toolsIndex = args.indexOf("--tools");
  const toolSelection = toolsIndex >= 0 ? args[toolsIndex + 1] : undefined;
  if (toolsIndex >= 0 && (toolSelection === undefined || toolSelection.startsWith("--"))) {
    process.stderr.write("\n  --tools requires a value: all, core, none, or a comma list of tool names.\n");
    return 1;
  }
  const portIndex = args.indexOf("--port");
  const port = portIndex >= 0 ? parseWebPort(args[portIndex + 1]) : undefined;
  if (portIndex >= 0 && port === undefined) {
    // A non-numeric port used to be dropped silently, binding a random port the user did not ask for.
    process.stderr.write("\n  --port must be a number from 0 to 65535.\n");
    return 1;
  }
  const hostIndex = args.indexOf("--host");
  const host = hostIndex >= 0 ? args[hostIndex + 1] : undefined;
  if (host !== undefined && !isLoopbackBindHost(host) && !args.includes("--allow-remote")) {
    // The GUI runs agent turns with file, shell and web tools and authenticates no one, so binding it
    // beyond this machine takes an explicit opt-in. Authentication itself is not part of open-source Omega.
    process.stderr.write(
      `\n  --host ${maskEchoedSpan(host)} is not a loopback address: it would expose the unauthenticated web GUI to the network. ` +
        "Put your own authentication in front of it and pass --allow-remote, or bind 127.0.0.1.\n"
    );
    return 1;
  }
  const hasTlsFlags = args.includes("--tls-cert") || args.includes("--tls-key");
  if (host !== undefined && !isLoopbackBindHost(host) && !hasTlsFlags) {
    process.stderr.write(
      "warning: --allow-remote exposes the unauthenticated web GUI (authenticates no one) over plain HTTP, with no TLS here: put an authenticating, TLS-terminating proxy in front of it on any network you do not fully control.\n"
    );
  }
  const wsIndex = args.indexOf("--workspace");
  const workspace = wsIndex >= 0 ? args[wsIndex + 1] : undefined;
  // Point the Memory + Tools(/api/capabilities) surfaces at the durable unified mind so the GUI shows the
  // society's REAL accumulated memory + forged capabilities (not an empty demo store). --mind-dir or
  // OMEGA_CODE_WORKER_MIND_DIR. Unset ⇒ the default in-memory store (unchanged).
  const mindIndex = args.indexOf("--mind-dir");
  const mindDir = mindIndex >= 0 ? args[mindIndex + 1] : process.env.OMEGA_CODE_WORKER_MIND_DIR;
  const tokenFileIndex = args.indexOf("--token-file");
  const tokenFile = tokenFileIndex >= 0 ? args[tokenFileIndex + 1] : undefined;
  if (tokenFileIndex >= 0 && (tokenFile === undefined || tokenFile.length === 0 || tokenFile.startsWith("--"))) {
    process.stderr.write("\n  --token-file requires a path.\n");
    return 1;
  }
  const tlsCertIndex = args.indexOf("--tls-cert");
  const tlsCert = tlsCertIndex >= 0 ? args[tlsCertIndex + 1] : undefined;
  const tlsKeyIndex = args.indexOf("--tls-key");
  const tlsKey = tlsKeyIndex >= 0 ? args[tlsKeyIndex + 1] : undefined;
  if (tlsCertIndex >= 0 && (tlsCert === undefined || tlsCert.startsWith("--")) || tlsKeyIndex >= 0 && (tlsKey === undefined || tlsKey.startsWith("--"))) {
    process.stderr.write("\n  --tls-cert and --tls-key each require a path.\n");
    return 1;
  }
  if ((tlsCert === undefined) !== (tlsKey === undefined)) {
    process.stderr.write("\n  --tls-cert and --tls-key must be provided together.\n");
    return 1;
  }
  const mind = mindDir !== undefined && mindDir.length > 0 ? createLocalUnifiedMind(mindDir) : undefined;
  let handle: WebChatServerHandle;
  const second = createSecondSignal();
  try {
    handle = await createWebChatServer({
      trackCommand: second.command,
      ...(backend !== undefined ? { backend } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(cap.tokens !== undefined ? { maxOutputTokens: cap.tokens } : {}),
      ...(agentSpec !== undefined ? { agentSpec } : {}),
      ...(toolSelection !== undefined ? { toolSelection } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(tlsCert !== undefined && tlsKey !== undefined ? { tlsCert, tlsKey } : {}),
      ...(workspace !== undefined ? { workspace } : {}), confineShell: resolveSurfaceShellConfinement(args),
      ...(mind !== undefined ? { memory: mind.memory, mindCapabilities: mind.capabilities } : {})
    });
  } catch (error) {
    // Fail-closed (mirrors `omega chat`): a requested real-model backend with no credential exits
    // with the same "run omega login" guidance rather than silently serving echo.
    process.stderr.write(`\n  ⚠ ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return backendRefusalExitCode(error); // 2 for a --backend name no command knows, else 1
  }
  // Keep the process alive until interrupted. SIGTERM (`docker stop`, a process manager, `kill`) closes the
  // server the same way Ctrl-C does. The handlers go in before the address is printed, so a supervisor that
  // signals on that line never meets the default action. Both are removed on the first signal.
  const address = offerNewAddress(() => handle.newLaunchUrl(), tokenFile);
  const stopped = new Promise<void>((resolve) => {
    const stop = (): void => {
      second.stopping(); // before the handlers go: a signal between the two must not leave a command running
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      address.close();
      const running = handle.runningRequests();
      if (running > 0) process.stderr.write(`  · stopping: ${running === 1 ? "the request being answered has" : `the ${String(running)} requests being answered have`} up to ${String(WEB_STOP_TURN_MS / 1000)} s to finish. Signal again to stop without waiting.\n`);
      void handle.close(WEB_STOP_TURN_MS, second.now).then((cutOff) => {
        if (cutOff > 0) process.stderr.write(`  ✗ requests left without a full answer: ${String(cutOff)} cut off\n`);
        process.stderr.write("\nomega web — stopped.\n");
        second.stopped();
        resolve();
      });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  if (tokenFile !== undefined) {
    try {
      writeLaunchToken(tokenFile, handle.launchUrl);
    } catch (error) {
      address.close();
      await handle.close();
      process.stderr.write(`\n  ⚠ Failed to write --token-file: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
      return 1;
    }
  }
  if (process.stdout.isTTY === true) {
    process.stdout.write(`Omega Chat web GUI running at ${handle.launchUrl}  (Ctrl-C to stop)\n${address.listening() ? "  It opens once. Press Enter here for a new address.\n" : ""}${handle.model === "echo" ? WEB_ECHO_TERMINAL_NOTE : ""}`);
  } else {
    process.stdout.write(
      `Omega Chat web GUI running at ${handle.url}  (Ctrl-C to stop)\n${handle.model === "echo" ? WEB_ECHO_TERMINAL_NOTE : ""}` +
        `  The launch token is left out because this output is not a terminal${tokenFile !== undefined ? `; it was written to ${tokenFile} (mode 0600)` : "; pass --token-file <path> or run in a terminal"}.\n`
    );
  }
  await stopped;
  return 0;
}

// `--confine-shell` on `omega web` (audit L05-F18, decision D4). Declared and imported at the end of the file (imports
// are hoisted) so the lines above keep the numbers the docs cite; the interface merges into the one declared above.
import type { SandboxShellConfinementMode } from "@omega/core";
import os from "node:os";
import path from "node:path";
import { CHAT_HOME_SECRET_DIRS, resolveChatShellConfinement } from "./chat/sandbox-policy.js";
import { resolveSurfaceShellConfinement, shellConfinementFlagProblem } from "./shell-confinement-flag.js";

export interface CreateWebChatServerOptions {
  /**
   * OS confinement of the agent's shell commands (`--confine-shell`): `auto` confines where the host supports it,
   * `required` refuses a command where it does not, `off` runs commands unconfined. Default: `OMEGA_SHELL_CONFINEMENT`
   * in `env`, read as `omega chat` reads it, else `auto`.
   */
  readonly confineShell?: SandboxShellConfinementMode;
}

function webShellConfinement(options: CreateWebChatServerOptions): SandboxShellConfinementMode {
  return options.confineShell ?? resolveChatShellConfinement(options.env ?? process.env);
}

/** The protected paths: the workspace's own, and the credential directories under the user's home that `omega chat` protects. */
function webForbiddenPaths(): string[] {
  const home = os.homedir();
  return [...WEB_FORBIDDEN_PATHS, ...(home === "" ? [] : CHAT_HOME_SECRET_DIRS.map((entry) => path.join(home, entry)))];
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";

/** One pure display transform, shared by the initial model label and the served client script. */
function webDisplayText(value: unknown, replace: (text: string, pattern: RegExp, replacement: (character: string) => string) => string = (text, pattern, replacement) => text.replace(pattern, replacement)): string {
  return replace(String(value), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, function (character) {
    const code = character.codePointAt(0)!; return code <= 0xffff ? "\\u" + code.toString(16).padStart(4, "0") : "\\u{" + code.toString(16) + "}";
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

// Imported last (imports are hoisted).
import { ownField, regExpReplace } from "./own-fields.js";

/**
 * Per-start session gate: the printed launch URL carries a single-use launch token valid for 10 minutes,
 * and the person at the server's terminal can have it print another ({@link WebChatServerHandle.newLaunchUrl}).
 * `GET /?token=<launch>` exchanges it once for a time-bounded session token delivered in the URL fragment
 * (`Location: /#s=<token>`) with zero `Set-Cookie` headers, so sibling `127.0.0.1:<port>` servers never
 * receive a browser session cookie. The page script captures the fragment token into page memory, clears
 * the address bar fragment, and sends it in `x-omega-web-session`. Cookie values and browser tokens are
 * never accepted as `Authorization: Bearer`. Runs after the Origin, Host, and Sec-Fetch-Site checks.
 */
/** A one-time launch address works once, and only for 10 minutes after it was made. */
const LAUNCH_ADDRESS_TTL_MS = 10 * 60_000;
/** Browser sessions expire after 8 hours instead of remaining valid for the process lifetime. */
const BROWSER_SESSION_TTL_MS = 8 * 60 * 60_000;
/** How many browsers can be logged in at once; one more ends the oldest login. */
const MAX_BROWSER_SESSIONS = 16;
/** Custom header the web chat page sets from its in-memory fragment session token. */
const WEB_SESSION_HEADER = "x-omega-web-session";

function webSessionGate(portOf: () => number) {
  const name = () => `omega_web_session_${String(portOf())}`;
  const handleSession = randomBytes(32).toString("base64url");
  // One per address opened, the oldest first. A new login does not end the others.
  const browserSessions: { readonly value: string; readonly expiresAt: number }[] = [];
  const issue = () => ({ token: randomBytes(32).toString("base64url"), issuedAt: Date.now(), used: false });
  let launch = issue();
  const replaced: string[] = [];
  const refuse = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): true => {
    req.resume();
    res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "unauthorized", reason: "open the address omega web printed, or press Enter in its terminal for a new one; if it printed no token, start it with --token-file <file>" }));
    return true;
  };
  // A used or expired address is told apart from a wrong one only by holding the right token: a fixed 403, nothing echoed.
  const spent = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): true => {
    req.resume();
    res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "forbidden", reason: "this address was already used or has expired; press Enter in the terminal that runs omega web for a new one (with --token-file: send it SIGUSR2)" }));
    return true;
  };
  return {
    launchToken: launch.token,
    /** Replace the launch token with a new one, good for one login within {@link LAUNCH_ADDRESS_TTL_MS}. Only this process can ask for it. */
    renew(): string {
      replaced.push(launch.token);
      if (replaced.length > MAX_BROWSER_SESSIONS) replaced.shift();
      launch = issue();
      return launch.token;
    },
    cookie: () => `${name()}=${handleSession}`,
    /** True when the request was answered here: a launch exchange, or a refused /api/ request. */
    answer(req: import("node:http").IncomingMessage, url: URL, res: import("node:http").ServerResponse): boolean {
      if (req.method === "GET" && url.pathname === "/" && url.searchParams.has("token")) {
        const offered = url.searchParams.get("token") ?? "";
        if (replaced.some((token) => sameSecret(offered, token))) return spent(req, res);
        if (!sameSecret(offered, launch.token)) return refuse(req, res);
        if (launch.used || Date.now() - launch.issuedAt > LAUNCH_ADDRESS_TTL_MS) return spent(req, res);
        launch.used = true;
        const minted = randomBytes(32).toString("base64url");
        browserSessions.push({ value: minted, expiresAt: Date.now() + BROWSER_SESSION_TTL_MS });
        if (browserSessions.length > MAX_BROWSER_SESSIONS) browserSessions.shift();
        // Deliver the minted session only via URL fragment (never Set-Cookie): fragments are origin/page-scoped
        // and never transmitted to sibling 127.0.0.1 ports or over HTTP requests.
        res.writeHead(303, {
          location: `/#s=${minted}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer"
        });
        res.end();
        return true;
      }
      if (!url.pathname.startsWith("/api/")) return false;
      // Never accept session cookies or browser tokens via Authorization: Bearer.
      const offeredHeader = webSessionHeaderOf(req);
      if (offeredHeader !== undefined) {
        const activeBrowser = browserSessions.some((session) => Date.now() <= session.expiresAt && sameSecret(offeredHeader, session.value));
        return activeBrowser ? false : refuse(req, res);
      }
      const offeredCookie = webSessionCookieOf(req, name());
      if (offeredCookie === undefined) return refuse(req, res);
      // Cookie auth accepts only the programmatic in-process handle session (never emitted via Set-Cookie).
      return sameSecret(offeredCookie, handleSession) ? false : refuse(req, res);
    }
  };
}

/** Constant-time equality of two secrets of any length (their digests are compared). */
function sameSecret(offered: string, expected: string): boolean {
  return timingSafeEqual(createHash("sha256").update(offered).digest(), createHash("sha256").update(expected).digest());
}

/** The browser session token offered in `x-omega-web-session` (never reads Authorization: Bearer). */
function webSessionHeaderOf(req: import("node:http").IncomingMessage): string | undefined {
  const raw = ownField(req.headers, WEB_SESSION_HEADER);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The programmatic handle session cookie (never reads Authorization: Bearer). */
function webSessionCookieOf(req: import("node:http").IncomingMessage, cookieName: string): string | undefined {
  const raw = ownField(req.headers, "cookie");
  if (typeof raw !== "string") return undefined;
  for (const part of raw.split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === cookieName) return part.slice(at + 1).trim();
  }
  return undefined;
}

// With no --backend, `omega web` serves the offline echo model. A new user should not mistake its
// deterministic reply for a connected AI model, so the page and terminal start line say what happened
// and give the two supported ways to connect one.
export const WEB_ECHO_NOTICE = "Test mode: no AI model is connected, so Omega repeats your message back.";
export const WEB_ECHO_CONNECT_HINT =
  "To connect one, stop this server (Ctrl-C) and start it again with a backend: run `omega login anthropic --api-key`, then " +
  "`omega web --backend anthropic`, or use your Claude subscription with `omega web --backend claude-code --model sonnet` (chat only, no tools).";
export const WEB_ECHO_TERMINAL_NOTE = `  ${WEB_ECHO_NOTICE}\n  ${WEB_ECHO_CONNECT_HINT}\n`;

/** The echo-mode banner, with commands rendered as code instead of executable markup. */
function webEchoBannerHtml(): string {
  const hint = escapeHtml(WEB_ECHO_CONNECT_HINT).replace(/`([^`]+)`/gu, "<code>$1</code>");
  return `\n  <div class="echo-banner" id="echo-banner" role="status"><strong>${escapeHtml(WEB_ECHO_NOTICE)}</strong> ${hint}</div>`;
}
/** The resolved model, once the managed policy permits what it sends (its `model` here can be a display name). */
function permittedWebModel(env: NodeJS.ProcessEnv, resolved: { provider: ModelProvider; model: string }, backend: string): { provider: ModelProvider; model: string } {
  requirePermittedModel(env, resolved.provider.requestModel ?? resolved.model, backend);
  return resolved;
}
import { requirePermittedModel } from "./model-policy.js";
