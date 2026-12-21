import type { HarnessProfile } from "../agent/profiles.js";
import type { OmegaAgentCapabilities } from "./types.js";

/**
 * The default limits of createOmegaAgent and `omega agents` (long tasks: 500 turns, 600 model calls, 5,000 tool calls,
 * four hours). Each is settable per agent (maxTurns, maxModelCalls, maxToolCalls, maxDurationMs) or flag.
 */
export const OMEGA_AGENTS_DEFAULT_LIMITS = Object.freeze({ maxTurns: 500, maxModelCalls: 600, maxToolCalls: 5_000, maxDurationMs: 14_400_000 });
/**
 * Named-session storage defaults, at their ceilings, so a default run reaches its own turn limit before the session
 * limit (about two stored messages per turn). Compaction stays opt-in; both stay settable.
 */
export const OMEGA_AGENTS_SESSION_DEFAULTS = Object.freeze({ maxSessionMessages: 10_000, maxSessionBytes: 64_000_000 });

/** The validation ceiling of both maxTurns and maxModelCalls. */
const OMEGA_AGENTS_TURN_CEILING = 1_000;
const positive = (value: number | undefined): value is number => Number.isSafeInteger(value) && value! >= 1;

/**
 * The turn and model-call limits before validation, each derived from the other when only one is set, so core's forced
 * final answer fits under the model-call cap. Only maxModelCalls: maxTurns = min(500, maxModelCalls - 2), at least 1.
 * Only maxTurns: maxModelCalls = max(600, maxTurns + 2), at most 1,000 (so maxTurns 999 or 1,000 leaves no call for
 * the final answer). A value that is set is returned as given; createOmegaAgent validates both.
 */
export function resolveOmegaAgentsTurnLimits(limits: { readonly maxTurns?: number; readonly maxModelCalls?: number }): { maxTurns: number; maxModelCalls: number } {
  const { maxTurns, maxModelCalls } = limits;
  const calls = maxModelCalls ?? (positive(maxTurns)
    ? Math.min(OMEGA_AGENTS_TURN_CEILING, Math.max(OMEGA_AGENTS_DEFAULT_LIMITS.maxModelCalls, maxTurns + 2))
    : OMEGA_AGENTS_DEFAULT_LIMITS.maxModelCalls);
  const turns = maxTurns ?? (maxModelCalls === undefined ? OMEGA_AGENTS_DEFAULT_LIMITS.maxTurns
    : positive(maxModelCalls) ? Math.max(1, Math.min(OMEGA_AGENTS_DEFAULT_LIMITS.maxTurns, maxModelCalls - 2)) : OMEGA_AGENTS_DEFAULT_LIMITS.maxTurns);
  return { maxTurns: turns, maxModelCalls: calls };
}

/** Application profile only. No change to legacy benchmark/TUI profiles or fingerprints. */
export function omegaAgentsProfile(
  limits: { maxTurns: number; toolConcurrency: number } = { maxTurns: OMEGA_AGENTS_DEFAULT_LIMITS.maxTurns, toolConcurrency: 2 }
): HarnessProfile {
  return {
    id: "omega-agents-application-v1", ...limits, webSearch: false,
    organs: {
      contextManager: false, curiosity: false, toolSkill: false, toolForgeHints: false,
      toolForgeEngine: false, foraging: false, pressure: false, embodiment: false,
      embodiedCuriosity: false, rotDetector: false, adversarialVerify: false
    },
    governance: { approval: "deny-high", preActionDeny: true, syscallAudit: false },
    memory: {}, society: false
  };
}

/** What the caller opted into; each battery is listed as configured only when it is wired for this handle. */
export interface OmegaAgentsConfiguredBatteries {
  readonly compaction?: { readonly atTokens: number; readonly atMessages: number };
  readonly offload?: { readonly atChars: number };
  readonly memoryScope?: string;
  readonly autoMemory?: boolean;
  /** Host-owned code may use network; absent preserves the existing capability text. */
  readonly memoryRetrieval?: { readonly embedderId: string };
  readonly subagents?: { readonly names: readonly string[]; readonly maxDepth: number; readonly maxConcurrent: number };
  readonly handoffs?: { readonly names: readonly string[]; readonly maxDepth: number };
  readonly skills?: readonly string[];
  readonly mcpServers?: readonly string[];
  readonly sandbox?: { readonly kind: string; readonly outputDir: string; readonly description: string };
  /** On by default; absent only with `browser: false`. */
  readonly browser?: { readonly allowedOrigins?: readonly string[]; readonly deniedOrigins?: readonly string[]; readonly blockIpLiterals?: boolean; readonly headless: boolean; readonly chromiumAtCreate: boolean; readonly toolNames: readonly string[] };
  readonly durableApprovals?: boolean;
  /** Explicit opt-out of local conversation persistence. */
  readonly ephemeral?: boolean;
}

/** Availability is not permission. Planned batteries are never advertised as configured. */
export function omegaAgentsCapabilities(configuredApproval: boolean, batteries: OmegaAgentsConfiguredBatteries = {}): OmegaAgentCapabilities {
  const { compaction, offload, memoryScope, memoryRetrieval, subagents, skills, mcpServers, sandbox, browser, durableApprovals } = batteries;
  const browserOrigins = browser && Object.hasOwn(browser, "allowedOrigins") ? browser.allowedOrigins : undefined;
  return Object.freeze([
    { name: "workspace read/list/search", status: "built-in", detail: "Bounded shell-free text operations within an explicit workspace." },
    { name: "workspace write/edit", status: "built-in", detail: "Every mutation needs a per-call approval; protected paths remain forbidden." },
    { name: "bounded todo planning", status: "built-in", detail: "GoalStack todos with observable events and bounded open/closed history; persisted in local sessions, per invocation in explicit ephemeral mode." },
    { name: "named conversation sessions", status: batteries.ephemeral ? "unavailable" : "built-in", detail: batteries.ephemeral
      ? "Explicit ephemeral mode: each invocation is independent; no conversation, todos or output state is persisted. sessionId is refused."
      : "Automatic local session: handle.sessionId names its default conversation; an explicit run sessionId continues another. Committed messages, todos and artifact references persist under <workspace>/.omega/agents with a per-session claim. Interrupted tool effects are never replayed; interrupted sessions are refused." },
    { name: "events and limits", status: "built-in", detail: "Runtime events, cancellation, model/tool call caps and a deadline; optional maxTokens/maxUsd share core's physical-attempt spend ledger across the parent, handoff targets, delegated specialists and summaries. Prices are validated and input reservations cover the highest input/cache tariff. Local spend-budget sessions retain totals across restarts. A stopped run reports committed and uncertain effects." },
    { name: "model provider", status: "configured", detail: "Explicit model or injected provider; no paid default." },
    { name: "approval callback", status: configuredApproval ? "configured" : "unavailable", detail: configuredApproval ? "Only the exact request may be approved." : "Without a callback, new write requests are denied unless durableApprovals is true for a named session: a main-agent request then suspends the session for a decision, and so does a delegated specialist's request when delegation is configured (unless delegatedApprovals is \"deny\"); a handoff target's request is still denied." },
    { name: "shell and network tools", status: "unavailable", detail: `No host commands, inherited environment or web lookup tool; a shell exists only as the sandboxed shell below, and pages are reached only through the browser row below. The explicitly selected model (and a configured MCP server process${memoryRetrieval ? " and a configured memory embedder" : ""}) may use network.` },
    browser
      ? { name: "browser", status: "configured", detail: `${browser.toolNames.length} browser_* tools drive a ${browser.headless ? "headless" : "visible"} Chromium through @omega/browser-tools-provider: each run launches its own on its first browser call and closes it when the run settles, so no cookie or page carries over between runs. Every call needs its own approval. ${browserOrigins ? `Pages, redirects, popups and subresources are limited to ${browserOrigins.join(", ") || "no origin"}.` : "Any public http(s) origin is reachable: file: and other non-http(s) URLs, and loopback, private and link-local hosts (localhost, 10.x, 192.168.x, 169.254.169.254) are refused as the URL you open unless listed in browser.allowedOrigins, which also limits pages, redirects, popups and subresources to the origins listed. Without it a page that lands on such a host after a redirect or click is dropped and the browser is sent to about:blank, but that request is already sent and a DNS name that resolves to a private address is not seen, and a navigation that commits after the check of the live page is not seen either."} ${browser.chromiumAtCreate ? "" : "No Chromium was found when this handle was created: each browser call returns an instruction to run `npx -y playwright@1.65.1 install chromium`, without asking for approval. "}${browser.deniedOrigins && browser.deniedOrigins.length > 0 ? `Refused on every request, even where listed: ${browser.deniedOrigins.join(", ")}. ` : ""}${browser.blockIpLiterals === true ? "Every IP-literal host is refused. " : ""}A named session created without the browser continues without it. browser: false turns it off.` }
      : { name: "browser", status: "unavailable", detail: "Off: this handle was created with browser: false." },
    sandbox
      ? { name: "sandboxed shell", status: "configured", detail: `sandbox_shell through the ${sandbox.kind} isolation backend, network off: ${sandbox.description} The command sees a read-only snapshot without hidden or credential files; only ${sandbox.outputDir}/ is writable and changed text files there are copied back. Every call needs approval; no host fallback.` }
      : { name: "sandboxed shell", status: "unavailable", detail: "Off unless sandbox.backend is set to an isolation backend (dockerSandboxBackend, or hostedSandboxBackend over an E2B/Daytona backend). Never a host shell." },
    compaction
      ? { name: "context compaction", status: "configured", detail: `Older turns are summarized by the configured model at ${compaction.atTokens} estimated tokens or ${compaction.atMessages} messages, or earlier when the estimated prompt or the older turns near the model window or the summary input bound, preserving instructions, todos and tool-call/result pairs; summary calls count against maxModelCalls, the deadline and cancellation. Named sessions persist the compacted history.` }
      : { name: "context compaction", status: "unavailable", detail: "Off unless context.compaction is set; session history is bounded by a hard cap instead. No background model calls." },
    offload
      ? { name: "output offload", status: "configured", detail: `Tool results over ${offload.atChars} characters enter the transcript as an excerpt with an id that omega_expand retrieves; named sessions keep the full output, bounded, inside the session directory.` }
      : { name: "output offload", status: "unavailable", detail: "Off unless context.offload is set." },
    memoryScope && !batteries.ephemeral
      ? { name: "long-term memory", status: "configured", detail: `${batteries.autoMemory ? "Automatic memory: a new session's first turn may get up to 3 matching notes, 2,000 characters in all, as background, not instructions; often it gets none. " : ""}Scope "${memoryScope}" of this workspace only. ${batteries.autoMemory ? "Unless memory.gate is set, every session may read and write this scope" : "A gate grant per named session decides read/write on every call"}; writes also need a per-call approval. A recall searches exactly the bytes of one link-free read of the scope, so it returns only notes on disk when it reads; a write is reported stored only once it is on disk. A write whose outcome is unknown (it failed after it started, or core's tool timeout gave up on it; at the default tool timeout, at most 10 s, a write still waiting for another writer's lock times out rather than being refused) never lets the run complete, marks the session interrupted and refuses every further memory write in the run.${memoryRetrieval ? ` Recall also ranks by the injected embedder ${JSON.stringify(memoryRetrieval.embedderId)}.` : ""}` }
      : { name: "long-term memory", status: "unavailable", detail: batteries.ephemeral ? "Ephemeral mode has no grant-bearing session; memory tools refuse every call without storing state." : "Memory is disabled for this handle; no cross-session notes are read or written." },
    durableApprovals && !batteries.ephemeral
      ? { name: "checkpoint and approval recovery", status: "configured", detail: "Durable approvals for named sessions: a write the main agent asks for (with no approval callback, or one that returns \"suspend\") suspends the session at that turn, with a decision record on disk; every write of that turn still waiting is decided together, one decision per call. Any process with the same configuration resumes it, under the suspended run's limits, spending and protected paths; time spent suspended does not count against maxDurationMs. Two resumes at once: one runs, the other is refused. Once a resume has started any effect of the turn the suspension is spent; one that failed or was canceled before any effect goes back to the same suspension. An effect of that turn that already succeeded is replayed from the run journal, never re-run; one that started without a recorded outcome (the process died, or an in-process-approved write of the same turn failed) marks the session interrupted until reconcile() declares it. A delegated specialist's approval suspends the outer session and resumes its exact child continuation (delegatedApprovals: \"deny\" turns this off); native handoff approvals never suspend; an independent run's write without a callback is denied. A run killed mid-turn is never resumed or replayed." }
      : { name: "checkpoint and approval recovery", status: "unavailable", detail: batteries.ephemeral ? "Ephemeral mode never suspends, resumes or reconciles a durable session." : "Off unless durableApprovals is set: no resume of an interrupted run, pending approval or tool effect." },
    subagents
      ? { name: "delegation and handoffs", status: "configured", detail: `Delegation is configured: omega_delegate runs declared specialists (${subagents.names.join(", ")}) through core's registered-agent path, each in its own context with a subset of the main agent's tools (never todo, memory or expand), the same approval callback and protected paths, one shared model-call, tool-call and time budget, and one cancellation chain; depth ${subagents.maxDepth}, ${subagents.maxConcurrent} at once per depth. Native control transfer is configured separately with handoffs.specialists.` }
      : { name: "delegation and handoffs", status: batteries.handoffs ? "configured" : "unavailable", detail: "Delegation is off unless delegation.subagents is set; the native handoffs row reports control-transfer configuration separately." },
    batteries.handoffs
      ? { name: "native handoffs", status: "configured", detail: `Declared targets (${batteries.handoffs.names.join(", ")}) take over the conversation through core's registered-agent router, up to ${batteries.handoffs.maxDepth} transfers. Tools and skills can only narrow at each transfer; approvals, protected paths, configured provider/MCP/sandbox policy, budgets, deadline and cancellation are shared. Events name the active agent. No automatic return or parent integration; specialist approvals never suspend. Named sessions retain native handoff calls and continuation notes.` }
      : { name: "native handoffs", status: "unavailable", detail: "Off unless handoffs.specialists is set. Undeclared targets are refused." },
    // The combined entry keeps its name until skills or MCP are configured; then each gets its own row.
    ...(skills || mcpServers ? [
      skills
        ? { name: "skills", status: "configured", detail: `Local SKILL.md instructions (${skills.join(", ") || "none used by the main agent"}) from host-chosen directories, first directory wins. A skill adds instructions only: it never adds a tool, an approval or a permission.` }
        : { name: "skills", status: "unavailable", detail: "Off unless skills.directories is set." },
      mcpServers
        ? { name: "MCP servers", status: "configured", detail: `Local stdio servers (${mcpServers.join(", ")}) start for each run with a minimal environment and stop when it settles or is canceled. They are host processes with the host user's access, not sandboxed. Server annotations are not trusted: only tools the host declares read-only skip approval; every other call needs its own approval.` }
        : { name: "MCP servers", status: "unavailable", detail: "Off unless mcp.servers is set." },
      { name: "forge, Studio and cloud connectors", status: "unavailable", detail: "Tool forge and cloud connectors are not options on this handle. Studio integration is separate from this capability row: an omegaAgentEntry factory supplies the handle, and the adapter maps its event stream into observations. No process isolation for trusted injected providers/callbacks." }
    ] : [{ name: "skills, MCP, forge, Studio and cloud connectors", status: "unavailable", detail: "Skills (skills.directories) and MCP servers (mcp.servers) are opt-in. Tool forge and cloud connectors are not options on this handle. Studio integration is separate from this capability row: an omegaAgentEntry factory supplies the handle, and the adapter maps its event stream into observations. No process isolation for trusted injected providers/callbacks." }])
  ].map((item) => Object.freeze(item)) as OmegaAgentCapabilities);
}
