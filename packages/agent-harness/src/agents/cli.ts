import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { createOmegaAgent } from "./create.js";
import { wrapAgentText } from "./terminal-layout.js";
import { createOmegaAgentMemoryGate } from "./memory.js";
import { resolveOmegaAgentsTurnLimits } from "./profile.js";
import { listOmegaAgentMemory, memoryListLine } from "./memory-list.js";
import { purgeOmegaAgentMemory, purgeOmegaAgentSession } from "./purge.js";
import type { CreateOmegaAgentOptions, OmegaAgentApprovalHandler, OmegaAgentRunResult } from "./types.js";
import { verificationVerdictLine } from "../verification-verdict-line.js";

export const OMEGA_AGENTS_HELP = `Omega Agents — bounded workspace tasks with automatic durable sessions
Usage: omega-agents run "<task>" --model <vendor:model|echo> --workspace <directory> [--session <id>]
       omega agents run "<task>" --model <vendor:model|echo> --workspace <directory> [--session <id>]

--model <spec>          Required; echo proves plumbing, not tool competence
--workspace <dir>       Required existing directory, never inferred from cwd
--session <id>          Continue a conversation and its todos under
                        <workspace>/.omega/agents (1-64 of A-Za-z0-9_-). Without it,
                        a new durable session is generated and its id printed.
                        Continuation, not replay: interrupted sessions are refused.
                        Waits up to 5 s for a held session state lock, then
                        fails as a storage error; a cancel stops that wait at
                        once. Recording the outcome waits up to 2 s more, even
                        after a cancel or timeout; if it cannot, the session is
                        NOT persisted and later refused as interrupted
--ephemeral             Memory-only invocation; no session/battery state is stored.
                        Cannot be combined with --session or --memory.
--compact               Summarize older turns at half the session cap, at 24000
                        estimated tokens, or once window or helper-input pressure
                        builds (about 75% of the model window less the summary
                        reserve). Local sessions compact by default, with the
                        token trigger at 80% of the model window instead of
                        24000; --compact records it in a new session's
                        configuration and enables it with --ephemeral. Uses the
                        same model and --max-model-calls, --timeout-ms and
                        cancellation; stops the run after two unsuccessful paid
                        summaries. Oversized older input is refused, not cut.
                        For large tool reads, start a new session with --compact
                        --offload; offload cannot be added to an existing session
                        or archive chat dialogue
--no-compact            Turn off the default local compaction for this run: no
                        summary model calls; the session is still persisted.
                        Cannot be combined with --compact.
--offload               Tool results over 6000 characters enter as an excerpt
                        with an id that omega_expand retrieves; local sessions
                        store full output inside the protected session directory
--no-memory             Disable automatic cross-session notes (default scope: default).
--no-browser            Turn off the browser_* tools (on by default; each call
                        needs approval; without Chromium each call says to run
                        npx -y playwright@1.65.1 install chromium)
--memory <scope>        Opt in to long-term memory scope <scope> of this
                        workspace and grant --session read/write on it (requires
                        --session; memory writes still need --approval prompt)
--memory-max-bytes <n>  Memory scope size cap (4000000, 64000-256000000); a note
                        that would pass it is refused unwritten, and a scope
                        already above it is refused until the cap is raised
--memory-no-redact-pii  Keep personal data in memory notes as written; by
                        default it is masked and the tool result says so (a
                        detected secret pattern is refused either way)
--approval deny|prompt  prompt asks for each write; default prompt when stdin and
                        stdout are a terminal, otherwise deny. Denied writes are
                        counted and summarized after the run
--max-turns <n>         Tool-bearing turn cap (500); finalization may follow
--max-model-calls <n>   Hard model-call cap including finalization (600)
--max-tool-calls <n>    Hard planned-tool cap, rejected calls included (5000)
--timeout-ms <n>        Entire run including approval waits (14400000)
--json                 Emit the result as JSON
--stream               Emit actual events as NDJSON (includes final result)
--help                 Show this help

Memory inspection (read-only):
omega agents memory list --workspace <directory> [--scope <scope>] [--json]
                        Lists stored notes and their sources; default scope: default.

Purge:
omega agents purge --workspace <directory> --session <id> [--json]
omega agents purge --workspace <directory> --memory <scope> [--json]
                        Deletes one private session or memory scope only after
                        validating ownership, links and active writers.

Exit codes: 0 completed, 130 canceled, 1 other run outcome (a budget stop prints
how to continue), 2 refused before any model call (usage, configuration, or a
busy, interrupted, invalid, over-limit or unwritable/locked session or battery state),
3 completed but the default deny policy refused at least one action (--json adds "denied").
Local sessions enable automatic memory in scope "default" unless --no-memory or --memory <scope> is set.
--memory-max-bytes and --memory-no-redact-pii also tune automatic memory without --memory or --session.
Memory tuning flags cannot be combined with --no-memory or --ephemeral.
Automatic memory searches stored notes at the start of a new session for background context;
recall can return no notes, and note writes require approval. --ephemeral disables cross-session memory.
Local sessions compact older turns by default (--no-compact turns it off); output offload is off unless requested above.
Shell, delegation, run recovery, Studio and cloud connectors are not available.
Data residency: named sessions and memory stay in the explicit workspace under
.omega/agents; provider credentials remain on the host. Trace egress is opt-in
with OMEGA_AGENTS_TRACE=fi and FI credentials; otherwise no network trace export.
`;

/** Tool calls the approval policy refused during the run, from the run's own trace. */
function deniedActions(result: OmegaAgentRunResult): number {
  return (result.traceEvents ?? []).filter((event) => event.kind === "tool.approval.resolved" && event.data.approved === false).length;
}

async function promptWrite(request: Parameters<OmegaAgentApprovalHandler>[0], context: Parameters<OmegaAgentApprovalHandler>[1]): Promise<boolean> {
  if (!process.stdin.isTTY) {
    process.stderr.write(`omega-agents: Denied ${JSON.stringify(request.toolName)}.\nRun in an interactive terminal to answer the prompt.\n`);
    return false;
  }
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    // JSON escapes control characters before showing untrusted model-supplied arguments; terminalJson escapes what JSON leaves raw.
    const answer = await terminal.question(`Approve ${terminalJson(request.toolName).slice(1, -1)} ${terminalJson(request.arguments)}? [y/N] `, { signal: context.signal });
    return answer.trim().toLowerCase() === "y";
  } finally { terminal.close(); }
}

async function runPurgeCli(argv: readonly string[]): Promise<number> {
  const values = new Map<string, string>(); const flags = new Set<string>();
  const valued = new Set(["--workspace", "--session", "--memory"]);
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--json") { if (flags.has(arg)) throw new Error(`Repeated option ${arg}`); flags.add(arg); continue; }
      if (!valued.has(arg)) throw new Error(`Unknown purge option ${arg}`);
      if (values.has(arg)) throw new Error(`Repeated option ${arg}`);
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      values.set(arg, value);
    }
    const workspace = values.get("--workspace");
    if (!workspace) throw new Error("--workspace is required");
    const session = values.get("--session"), memory = values.get("--memory");
    if ((session === undefined) === (memory === undefined)) throw new Error("purge requires exactly one of --session or --memory");
    const result = session !== undefined ? await purgeOmegaAgentSession(resolve(workspace), session) : await purgeOmegaAgentMemory(resolve(workspace), memory!);
    process.stdout.write(flags.has("--json") ? `${JSON.stringify(result)}\n` : `${result.kind} ${result.name}: ${result.removed ? `removed ${result.files} files` : "not found"}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`omega-agents: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

async function runMemoryListCli(argv: readonly string[]): Promise<number> {
  try {
    if (argv[0] !== "list") throw new Error("memory requires the list subcommand");
    const values = new Map<string, string>(); let json = false;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--json") { if (json) throw new Error(`Repeated option ${arg}`); json = true; continue; }
      if (arg !== "--workspace" && arg !== "--scope") throw new Error(`Unknown memory list option ${arg}`);
      if (values.has(arg)) throw new Error(`Repeated option ${arg}`);
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      values.set(arg, value);
    }
    const workspace = values.get("--workspace");
    if (!workspace) throw new Error("--workspace is required");
    const result = await listOmegaAgentMemory(resolve(workspace), values.get("--scope") ?? "default");
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : [`scope ${result.scope} · ${result.notes.length} notes`, ...result.notes.map(memoryListLine)].join("\n") + "\n");
    return 0;
  } catch (error) { process.stderr.write(`omega-agents: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
}

// Reorder complete existing help sections, without removing reference content or changing its words.
function contextualHelp(command: string | undefined): string {
  const memory = OMEGA_AGENTS_HELP.indexOf("Memory inspection (read-only):");
  const purge = OMEGA_AGENTS_HELP.indexOf("Purge:");
  const footer = OMEGA_AGENTS_HELP.indexOf("Exit codes:");
  const run = OMEGA_AGENTS_HELP.slice(0, memory);
  const memoryHelp = OMEGA_AGENTS_HELP.slice(memory, purge);
  const purgeHelp = OMEGA_AGENTS_HELP.slice(purge, footer);
  const ending = OMEGA_AGENTS_HELP.slice(footer);
  return wrapAgentText(command === "memory" ? memoryHelp + run + purgeHelp + ending
    : command === "purge" ? purgeHelp + run + memoryHelp + ending : OMEGA_AGENTS_HELP);
}

/** Shared CLI entry point; neither CLI owns another execution loop. */
export async function runOmegaAgentsCli(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) { process.stdout.write(contextualHelp(argv[0])); return 0; }
  if (argv[0] === "memory") return runMemoryListCli(argv.slice(1));
  const command = argv[0] === "run" || argv[0] === "purge" ? argv[0] : "run";
  if (command === "purge") return runPurgeCli(argv.slice(1));
  const values = new Map<string, string>(); const flags = new Set<string>(); const positional: string[] = [];
  const valued = new Set(["--model", "--workspace", "--session", "--memory", "--memory-max-bytes", "--approval", "--max-turns", "--max-model-calls", "--max-tool-calls", "--timeout-ms"]);
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (values.has(arg) || flags.has(arg)) throw new Error(`Repeated option ${arg}`);
      if (arg === "--json" || arg === "--stream" || arg === "--compact" || arg === "--no-compact" || arg === "--offload" || arg === "--memory-no-redact-pii" || arg === "--ephemeral" || arg === "--no-memory" || arg === "--no-browser") flags.add(arg);
      else if (valued.has(arg)) {
        const value = argv[++i];
        if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
        values.set(arg, value);
      } else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}`);
      else positional.push(arg);
    }
    if (positional[0] === "run") positional.shift();
    if (positional.length !== 1 || !positional[0]!.trim()) throw new Error("Supply one quoted task");
    if (!values.get("--model")?.trim()) throw new Error("--model is required; no paid default");
    if (!values.get("--workspace")?.trim()) throw new Error("--workspace is required");
    const approvalFlag = values.get("--approval");
    // An interactive terminal asks; scripts and CI keep the non-interactive deny default.
    const approval = approvalFlag ?? (process.stdin.isTTY && process.stdout.isTTY ? "prompt" : "deny");
    if (!["deny", "prompt"].includes(approval)) throw new Error("--approval must be deny or prompt");
    const numeric: { -readonly [K in keyof Pick<CreateOmegaAgentOptions, "maxTurns" | "maxModelCalls" | "maxToolCalls" | "maxDurationMs">]?: number } = {};
    for (const [flag, key] of [["--max-turns", "maxTurns"], ["--max-model-calls", "maxModelCalls"], ["--max-tool-calls", "maxToolCalls"], ["--timeout-ms", "maxDurationMs"]] as const) {
      const value = values.get(flag);
      if (value !== undefined) { if (!/^\d+$/.test(value)) throw new Error(`${flag} requires an integer`); numeric[key] = Number(value); }
    }
    const session = values.get("--session");
    const scope = values.get("--memory");
    if (flags.has("--no-memory") && scope !== undefined) throw new Error("--no-memory cannot be combined with --memory");
    if (flags.has("--ephemeral") && (session !== undefined || scope !== undefined)) throw new Error("--ephemeral cannot be combined with --session or --memory");
    if (scope !== undefined && session === undefined) throw new Error("--memory requires --session: only a named session can hold a memory grant");
    const memoryMaxBytes = values.get("--memory-max-bytes");
    const memoryTuning = memoryMaxBytes !== undefined || flags.has("--memory-no-redact-pii");
    if (memoryTuning && (flags.has("--no-memory") || flags.has("--ephemeral"))) throw new Error("Memory tuning flags cannot be combined with --no-memory or --ephemeral");
    if (memoryMaxBytes !== undefined && !/^\d+$/.test(memoryMaxBytes)) throw new Error("--memory-max-bytes requires an integer");
    if (flags.has("--compact") && flags.has("--no-compact")) throw new Error("--no-compact cannot be combined with --compact");
    const context = { ...(flags.has("--compact") ? { compaction: true as const } : {}), ...(flags.has("--no-compact") ? { compaction: false as const } : {}), ...(flags.has("--offload") ? { offload: true as const } : {}) };
    const handle = await createOmegaAgent({ model: values.get("--model")!, workspaceRoot: resolve(values.get("--workspace")!),
      env: process.env, ...numeric, ...(flags.has("--ephemeral") ? { persistence: "ephemeral" } : {}), ...(approval === "prompt" ? { approval: promptWrite } : {}),
      ...(Object.keys(context).length ? { context } : {}),
      ...(flags.has("--no-memory") ? { memory: false as const } : {}), ...(flags.has("--no-browser") ? { browser: false as const } : {}),
      ...(scope !== undefined || memoryTuning ? { memory: {
        // Explicit scopes keep their session grant; tuning alone keeps the default automatic mode.
        ...(scope !== undefined ? { scope, gate: createOmegaAgentMemoryGate([{ sessionId: session!, scope, rights: ["read", "write"] }]) }
          : { scope: "default", auto: true }),
        ...(memoryMaxBytes !== undefined ? { maxBytes: Number(memoryMaxBytes) } : {}),
        ...(flags.has("--memory-no-redact-pii") ? { redactPii: false } : {}) } } : {}) });
    const stop = new AbortController();
    const cancel = () => stop.abort(new Error("Interrupted"));
    process.on("SIGINT", cancel); process.on("SIGTERM", cancel);
    const input = { task: positional[0]!, signal: stop.signal, ...(session !== undefined ? { sessionId: session } : {}) };
    try {
      let result: OmegaAgentRunResult | undefined;
      if (flags.has("--stream")) {
        for await (const event of handle.stream(input)) {
          process.stdout.write(JSON.stringify(event) + "\n");
          if (event.type === "finish") result = event.result;
        }
      } else {
        if (!flags.has("--json") && process.stdin.isTTY && process.stderr.isTTY) {
          process.stderr.write("omega-agents: Starting run.\n");
        }
        result = await handle.run(input);
        const deniedCount = deniedActions(result);
        process.stdout.write(flags.has("--json") ? JSON.stringify(deniedCount > 0 ? { ...result, denied: deniedCount } : result) + "\n" : result.output + "\n");
      }
      if (!result) throw new Error("Run did not produce a final result");
      process.stderr.write(`omega-agents: ${result.status}${result.error ? ` (${result.error})` : ""}\n`);
      const denied = deniedActions(result);
      if (denied > 0) {
        process.stderr.write(`omega-agents: ${denied} ${denied === 1 ? "action was" : "actions were"} denied (${approvalFlag === undefined ? "default " : ""}--approval ${approval})`
          + (approval === "deny" ? `; rerun in a terminal with --approval prompt to approve ${denied === 1 ? "it" : "them"}.\n` : ".\n"));
      }
      const verification = verificationVerdictLine(result.verificationVerdict);
      if (verification !== undefined) process.stderr.write(`omega-agents: ${verification}\n`);
      if (result.stopReason === "turn_limit") {
        process.stderr.write(`omega-agents: Stopped at the turn limit (maxTurns=${resolveOmegaAgentsTurnLimits(numeric).maxTurns}). Set --max-turns to raise it.\n`);
      }
      const cut = result.outputTruncation;
      if (cut?.reason === "byte_limit") process.stderr.write(`omega-agents: Output cut at ${cut.limitBytes} bytes (of ${cut.originalBytes})\n`);
      else if (cut) process.stderr.write(`omega-agents: truncated: output limit (${cut.providerStopReason})\n`);
      if (result.session) {
        const s = result.session;
        process.stderr.write(`omega-agents: session ${s.id} ${s.durable ? "persisted" : "NOT persisted"} (revision ${s.revision}, ${s.messages} messages, ${s.restoredMessages} restored, ${s.execution})\n`);
      }
      if (result.persistence === "ephemeral") process.stderr.write("omega-agents: ephemeral (no session state persisted)\n");
      if (result.budget) process.stderr.write(`omega-agents: ${result.budget.dimension} budget reached (${result.budget.used}/${result.budget.limit}). ${result.budget.continuation}\n`);
      if (result.status === "completed" && denied > 0 && approval === "deny" && approvalFlag === undefined) return 3;
      return result.status === "completed" ? 0 : result.status === "canceled" ? 130 : 1;
    } finally { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); await handle.close(); }
  } catch (error) { process.stderr.write(`omega-agents: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
}

/** JSON for a terminal question: C1 controls, text-direction controls and characters a terminal draws as nothing are JSON-escaped too. */
function terminalJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu, (character) =>
    character.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
}
