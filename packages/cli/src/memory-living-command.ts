/**
 * Governed CLI subcommands for Wave-11/12 Living Self-Improving Memory & RSI:
 *   - `omega memory brief`       -> OMEGA-MEMORY.md Living Wake-Up Brief + Static/Dynamic Profile
 *   - `omega memory doctor`      -> 6-invariant health linter with optional `--fix` auto-remediation
 *   - `omega memory mcp`         -> 9-tool governed JSON-RPC 2.0 MCP memory server (stdio)
 *   - `omega memory proxy`       -> zero-code OpenAI-compatible Memory Router Proxy
 *   - `omega memory evolve` /
 *     `omega evolve`             -> governed `@omega/core` self-improvement cycle + `runLivingReconciliation()`
 *
 * Kept lazy-imported by `memory-command.ts` and `cli-main.ts` to preserve startup module graph budgets.
 */

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  OmegaMemoryMcpServer,
  OMEGA_MCP_TOOLS,
  applyAgentSpecModification,
  buildLivingProfile,
  createMemoryRouterProxy,
  listActionEpisodes,
  listProceduralPlaybooks,
  proposeAgentSpecModification,
  renderLivingMemoryBrief,
  runLivingReconciliation,
  runMemoryDoctor,
  type AgentSpec,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationSignals,
  type JsonRpcRequest,
  type LivingTenantBinding,
  type MemoryScope,
  type OmegaHoldoutResult
} from "@omega/core";
import { openMemoryFile } from "./project-memory-store.js";

const DEFAULT_STORE_PATH = ".omega/memory.json";
const DEFAULT_EVOLVE_STATE_PATH = ".omega/evolution-state.json";
const VALID_SCOPES = new Set<MemoryScope>(["global", "org", "workspace", "agent", "user", "session"]);

export interface MemoryLivingCommandIo {
  readonly stdout: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly stdin?: AsyncIterable<Buffer | string>;
}

export const MEMORY_BRIEF_USAGE = [
  "omega memory brief — render OMEGA-MEMORY.md Living Wake-Up Brief and Static/Dynamic Profile",
  "",
  "Usage:",
  "  omega memory brief [--store <path>] [--scope <scope>] [--org <id>] [--workspace <id>]",
  "                     [--agent <id>] [--user <id>] [--session <id>] [--query <text>]",
  "                     [--max-tokens <n>] [--out <file>] [--json]"
].join("\n");

export const MEMORY_DOCTOR_USAGE = [
  "omega memory doctor — run 6-invariant living memory health audit and optional auto-fix",
  "",
  "Usage:",
  "  omega memory doctor [--fix] [--store <path>] [--scope <scope>] [--org <id>]",
  "                      [--workspace <id>] [--agent <id>] [--user <id>] [--json]"
].join("\n");

export const MEMORY_MCP_USAGE = [
  "omega memory mcp — start the 9-tool governed JSON-RPC 2.0 MCP memory server over stdio",
  "",
  "Usage:",
  "  omega memory mcp [--store <path>] [--scope <scope>] [--org <id>] [--workspace <id>]",
  "                   [--agent <id>] [--user <id>] [--list-tools] [--request <json>] [--json]"
].join("\n");

export const MEMORY_PROXY_USAGE = [
  "omega memory proxy — start the zero-code OpenAI-compatible Memory Router Proxy",
  "",
  "Usage:",
  "  omega memory proxy [--port <n>] [--host <addr>] [--upstream <url>] [--store <path>]",
  "                     [--max-tokens <n>] [--recall-limit <n>] [--json]"
].join("\n");

export const EVOLVE_USAGE = [
  "omega evolve (alias: omega memory evolve) — run a governed self-improvement & living reconciliation cycle",
  "",
  "Usage:",
  "  omega evolve [--spec <agent.json>] [--store <memory.json>] [--state <evolution-state.json>]",
  "               [--holdout <holdout.json>] [--scope <scope>] [--org <id>] [--workspace <id>]",
  "               [--agent <id>] [--user <id>] [--dry-run] [--apply] [--json]",
  "  omega evolve status [--state <evolution-state.json>] [--json]",
  "",
  "`omega evolve` runs one cycle and writes the state file (not with --dry-run).",
  "`omega evolve status` only reads the state file: it runs no cycle and writes nothing."
].join("\n");

function flagValue(args: readonly string[], ...flags: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    for (const flag of flags) {
      if (arg === flag) return args[i + 1];
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

function hasFlag(args: readonly string[], ...flags: string[]): boolean {
  return flags.some((flag) => args.includes(flag));
}

function resolveTenantFromArgs(args: readonly string[], strictDefault = false): LivingTenantBinding {
  const rawScope = (flagValue(args, "--scope") ?? "workspace") as MemoryScope;
  if (!VALID_SCOPES.has(rawScope)) {
    throw new Error(`Invalid --scope "${rawScope}". Expected one of: global, org, workspace, agent, user, session.`);
  }
  const orgId = flagValue(args, "--org", "--org-id");
  const workspaceId = flagValue(args, "--workspace", "--workspace-id", "--project") ?? (rawScope === "workspace" ? path.basename(process.cwd()) || "default-workspace" : undefined);
  const ownerId = flagValue(args, "--user", "--owner-id", "--user-id");
  const agentId = flagValue(args, "--agent", "--agent-id");
  const sessionId = flagValue(args, "--session", "--session-id");

  return {
    scope: rawScope,
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    strict: strictDefault
  };
}

async function writeAtomic0600(filePath: string, content: string): Promise<void> {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(tmpPath, 0o600);
  await rename(tmpPath, resolved);
  await chmod(resolved, 0o600);
}

/** Execute `omega memory brief ...`. */
export async function memoryBriefCommand(
  args: readonly string[],
  io: MemoryLivingCommandIo = { stdout: process.stdout }
): Promise<number> {
  if (hasFlag(args, "--help", "-h", "help")) {
    io.stdout.write(`${MEMORY_BRIEF_USAGE}\n`);
    return 0;
  }

  const storePath = flagValue(args, "--store") ?? DEFAULT_STORE_PATH;
  const store = openMemoryFile(path.resolve(storePath));
  const tenant = resolveTenantFromArgs(args, false);
  const query = flagValue(args, "--query");
  const rawMaxTokens = flagValue(args, "--max-tokens");
  const maxTokens = rawMaxTokens !== undefined ? Math.max(64, Number.parseInt(rawMaxTokens, 10) || 1200) : 1200;
  const outPath = flagValue(args, "--out");
  const asJson = hasFlag(args, "--json");

  const [profile, brief] = await Promise.all([
    buildLivingProfile(store, tenant, { ...(query !== undefined ? { query } : {}) }),
    renderLivingMemoryBrief(store, tenant, {
      maxTokens,
      ...(query !== undefined ? { query } : {})
    })
  ]);

  if (outPath !== undefined) {
    await writeAtomic0600(outPath, `${brief.markdown.trimEnd()}\n`);
  }

  if (asJson) {
    io.stdout.write(`${JSON.stringify({ store: path.resolve(storePath), tenant, profile, brief, ...(outPath !== undefined ? { outPath: path.resolve(outPath) } : {}) }, null, 2)}\n`);
  } else {
    io.stdout.write(`${brief.markdown.trimEnd()}\n`);
    if (outPath !== undefined) {
      io.stdout.write(`\nWrote OMEGA-MEMORY.md wake-up brief to ${path.resolve(outPath)}\n`);
    }
  }
  return 0;
}

/** Execute `omega memory doctor [--fix] ...`. */
export async function memoryDoctorCommand(
  args: readonly string[],
  io: MemoryLivingCommandIo = { stdout: process.stdout }
): Promise<number> {
  if (hasFlag(args, "--help", "-h", "help")) {
    io.stdout.write(`${MEMORY_DOCTOR_USAGE}\n`);
    return 0;
  }

  const storePath = flagValue(args, "--store") ?? DEFAULT_STORE_PATH;
  const store = openMemoryFile(path.resolve(storePath));
  const tenant = resolveTenantFromArgs(args, false);
  const autoFix = hasFlag(args, "--fix", "--auto-fix");
  const asJson = hasFlag(args, "--json");

  const report = await runMemoryDoctor(store, tenant, { autoFix });

  const errorCount = report.issues.filter((i) => i.severity === "error").length;
  const warningCount = report.issues.filter((i) => i.severity === "warning").length;

  if (asJson) {
    io.stdout.write(`${JSON.stringify({ store: path.resolve(storePath), tenant, autoFix, report }, null, 2)}\n`);
  } else {
    const lines = [
      `Omega Memory Doctor (${report.healthy ? "HEALTHY" : "ISSUES FOUND"} · score=${report.score}/100)`,
      `  Store:      ${path.resolve(storePath)}`,
      `  Records:    ${report.totalRecords} scanned · ${report.totalCompiledPages} compiled pages`,
      `  Issues:     ${report.issues.length} (${errorCount} error(s), ${warningCount} warning(s))`,
      `  Remediated: ${report.remediated.length}`
    ];
    for (const issue of report.issues) {
      lines.push(`  - [${issue.severity.toUpperCase()}] ${issue.kind}: ${issue.message}`);
    }
    for (const rem of report.remediated) {
      lines.push(`  + [FIXED] ${rem.kind}: ${rem.action}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return errorCount > 0 ? 1 : 0;
}

/** Parse one or more JSON-RPC messages from either newline-delimited or Content-Length framed stdio buffer. */
function extractJsonRpcFrames(buffer: string): { messages: string[]; remainder: string } {
  const messages: string[] = [];
  let cursor = buffer;

  while (cursor.length > 0) {
    const trimmedStart = cursor.trimStart();
    if (trimmedStart.length === 0) {
      return { messages, remainder: "" };
    }
    if (trimmedStart.startsWith("Content-Length:")) {
      const headerEnd = cursor.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerBlock = cursor.slice(0, headerEnd);
      const match = /Content-Length:\s*(\d+)/iu.exec(headerBlock);
      if (!match) {
        cursor = cursor.slice(headerEnd + 4);
        continue;
      }
      const contentLength = Number.parseInt(match[1]!, 10);
      const bodyStart = headerEnd + 4;
      if (Buffer.byteLength(cursor.slice(bodyStart), "utf8") < contentLength) break;
      const bodyBuf = Buffer.from(cursor.slice(bodyStart), "utf8");
      messages.push(bodyBuf.subarray(0, contentLength).toString("utf8"));
      cursor = bodyBuf.subarray(contentLength).toString("utf8");
    } else {
      const newlineIdx = cursor.indexOf("\n");
      if (newlineIdx === -1) break;
      const line = cursor.slice(0, newlineIdx).trim();
      cursor = cursor.slice(newlineIdx + 1);
      if (line.length > 0) {
        messages.push(line);
      }
    }
  }
  return { messages, remainder: cursor };
}

/** Execute `omega memory mcp ...`. */
export async function memoryMcpCommand(
  args: readonly string[],
  io: MemoryLivingCommandIo = { stdout: process.stdout, stdin: process.stdin }
): Promise<number> {
  if (hasFlag(args, "--help", "-h", "help")) {
    io.stdout.write(`${MEMORY_MCP_USAGE}\n`);
    return 0;
  }

  const asJson = hasFlag(args, "--json");
  if (hasFlag(args, "--list-tools")) {
    if (asJson) {
      io.stdout.write(`${JSON.stringify({ tools: OMEGA_MCP_TOOLS }, null, 2)}\n`);
    } else {
      io.stdout.write(`Omega Memory MCP Server (${OMEGA_MCP_TOOLS.length} governed tools):\n`);
      for (const tool of OMEGA_MCP_TOOLS) {
        io.stdout.write(`  - ${tool.name}: ${tool.description}\n`);
      }
    }
    return 0;
  }

  const storePath = flagValue(args, "--store") ?? DEFAULT_STORE_PATH;
  const store = openMemoryFile(path.resolve(storePath));
  const hasExplicitTenant =
    flagValue(args, "--org", "--org-id") !== undefined ||
    flagValue(args, "--workspace", "--workspace-id", "--project") !== undefined ||
    flagValue(args, "--agent", "--agent-id") !== undefined ||
    flagValue(args, "--user", "--owner-id", "--user-id") !== undefined;

  const defaultTenant = hasExplicitTenant ? resolveTenantFromArgs(args, false) : undefined;
  const server = new OmegaMemoryMcpServer({
    store,
    ...(defaultTenant !== undefined ? { defaultTenant } : {}),
    strictTenancy: !hasFlag(args, "--non-strict")
  });

  const singleRequest = flagValue(args, "--request");
  if (singleRequest !== undefined) {
    const parsed = JSON.parse(singleRequest) as JsonRpcRequest;
    const response = await server.handleRequest(parsed);
    if (response !== null) {
      io.stdout.write(`${JSON.stringify(response)}\n`);
    }
    return response?.error !== undefined ? 1 : 0;
  }

  const stdin = io.stdin ?? process.stdin;
  let pending = "";
  let useContentLength = false;

  for await (const chunk of stdin) {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (pending.length === 0 && text.trimStart().startsWith("Content-Length:")) {
      useContentLength = true;
    }
    pending += text;
    const extracted = extractJsonRpcFrames(pending);
    pending = extracted.remainder;
    for (const raw of extracted.messages) {
      let response;
      try {
        const req = JSON.parse(raw) as JsonRpcRequest;
        response = await server.handleRequest(req);
      } catch (err) {
        response = {
          jsonrpc: "2.0" as const,
          id: null,
          error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` }
        };
      }
      if (response !== null) {
        const payload = JSON.stringify(response);
        if (useContentLength) {
          io.stdout.write(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`);
        } else {
          io.stdout.write(`${payload}\n`);
        }
      }
    }
  }

  const tail = pending.trim();
  if (tail.length > 0) {
    try {
      const req = JSON.parse(tail) as JsonRpcRequest;
      const response = await server.handleRequest(req);
      if (response !== null) {
        io.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (err) {
      io.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err instanceof Error ? err.message : String(err) } })}\n`
      );
      return 1;
    }
  }

  return 0;
}

/** Execute `omega memory proxy [--port <n>] ...`. */
export async function memoryProxyCommand(
  args: readonly string[],
  io: MemoryLivingCommandIo = { stdout: process.stdout }
): Promise<number> {
  if (hasFlag(args, "--help", "-h", "help")) {
    io.stdout.write(`${MEMORY_PROXY_USAGE}\n`);
    return 0;
  }

  const storePath = flagValue(args, "--store") ?? DEFAULT_STORE_PATH;
  const store = openMemoryFile(path.resolve(storePath));
  const rawPort = flagValue(args, "--port");
  const port = rawPort !== undefined ? Math.max(0, Number.parseInt(rawPort, 10) || 0) : 8789;
  const host = flagValue(args, "--host") ?? "127.0.0.1";
  const upstreamBaseUrl =
    flagValue(args, "--upstream") ?? process.env["OMEGA_MEMORY_PROXY_UPSTREAM"] ?? "https://api.openai.com";
  const rawMaxTokens = flagValue(args, "--max-tokens");
  const briefMaxTokens = rawMaxTokens !== undefined ? Math.max(64, Number.parseInt(rawMaxTokens, 10) || 800) : 800;
  const rawRecallLimit = flagValue(args, "--recall-limit");
  const recallLimit = rawRecallLimit !== undefined ? Math.max(1, Number.parseInt(rawRecallLimit, 10) || 5) : 5;
  const asJson = hasFlag(args, "--json");
  const checkOnly = hasFlag(args, "--check", "--once");

  const proxy = createMemoryRouterProxy({
    store,
    upstreamBaseUrl,
    briefMaxTokens,
    recallLimit
  });

  const bound = await proxy.listen(port, host);
  const startupInfo = {
    protocol: "omega-memory-router-proxy/v1",
    url: bound.url,
    host,
    port: bound.port,
    upstreamBaseUrl,
    store: path.resolve(storePath),
    briefMaxTokens,
    recallLimit
  };

  if (asJson) {
    io.stdout.write(`${JSON.stringify(startupInfo)}\n`);
  } else {
    io.stdout.write(
      [
        `Omega Memory Router Proxy listening on ${bound.url}`,
        `  Upstream:     ${upstreamBaseUrl}`,
        `  Store:        ${path.resolve(storePath)}`,
        `  Required hdrs: x-omega-org-id, x-omega-user-id, x-omega-agent-id, x-omega-workspace-id`
      ].join("\n") + "\n"
    );
  }

  if (checkOnly) {
    await proxy.drainPendingWrites();
    await bound.close();
    return 0;
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void proxy
        .drainPendingWrites()
        .finally(() => bound.close())
        .finally(() => resolve());
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

  return 0;
}

interface PersistedEvolutionCycleRecord {
  readonly cycleId: string;
  readonly ranAt: string;
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly agentId: string;
  readonly proposalFingerprint: string;
  readonly decision: "promote" | "reject" | "no_op";
  readonly changesCount: number;
  readonly gateId?: string;
  readonly netImprovement?: number;
  readonly regressedCount?: number;
  readonly distilledPlaybooksCount: number;
  readonly briefEstimatedTokens: number;
}

interface PersistedEvolutionState {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly activeSpec: AgentSpec;
  readonly cycles: readonly PersistedEvolutionCycleRecord[];
}

async function loadAgentSpecForEvolve(specPath: string | undefined, agentIdHint: string | undefined): Promise<{ spec: AgentSpec; resolvedPath?: string }> {
  if (specPath !== undefined) {
    const resolved = path.resolve(specPath);
    const raw = await readFile(resolved, "utf8");
    const parsed = JSON.parse(raw) as AgentSpec;
    return { spec: parsed, resolvedPath: resolved };
  }
  const defaultSpecPath = path.resolve("omega.agent.json");
  try {
    const raw = await readFile(defaultSpecPath, "utf8");
    return { spec: JSON.parse(raw) as AgentSpec, resolvedPath: defaultSpecPath };
  } catch {
    const spec: AgentSpec = {
      id: agentIdHint ?? "omega-workspace-agent",
      name: "Omega Workspace Agent",
      model: "echo",
      instructions: "Solve workspace engineering tasks accurately, verify outputs, and avoid repeated tool errors.",
      tools: ["read_file", "search", "run_command"]
    };
    return { spec };
  }
}

interface EvolveGateReport {
  readonly gateId?: string;
  readonly decision: "promote" | "reject" | "not_evaluated";
  readonly comparedTasks: number;
  readonly improved: readonly string[];
  readonly regressed: readonly string[];
  readonly unchanged: readonly string[];
  readonly netImprovement: number;
  readonly reasons: readonly string[];
}

async function loadHoldoutForEvolve(
  holdoutPath: string | undefined
): Promise<{ baseline: Record<string, OmegaHoldoutResult>; candidate: Record<string, OmegaHoldoutResult> } | undefined> {
  if (holdoutPath === undefined) {
    return undefined;
  }
  const raw = await readFile(path.resolve(holdoutPath), "utf8");
  const parsed = JSON.parse(raw) as {
    baseline?: Record<string, OmegaHoldoutResult>;
    candidate?: Record<string, OmegaHoldoutResult>;
  };
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    parsed.baseline === undefined ||
    parsed.baseline === null ||
    typeof parsed.baseline !== "object" ||
    parsed.candidate === undefined ||
    parsed.candidate === null ||
    typeof parsed.candidate !== "object"
  ) {
    throw new Error(`Invalid --holdout file "${holdoutPath}": expected JSON object with "baseline" and "candidate" maps.`);
  }
  return { baseline: parsed.baseline, candidate: parsed.candidate };
}

/** Flags of `omega evolve` (and its tenant binding) that take a value in the next argument. */
const EVOLVE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--store", "--state", "--spec", "--holdout", "--scope", "--org", "--org-id", "--workspace", "--workspace-id",
  "--agent", "--agent-id", "--user", "--user-id", "--project", "--session", "--session-id", "--owner-id"
]);

/**
 * `omega evolve status`: report the persisted evolution state. Read-only — it runs no cycle, opens no memory store
 * and writes no file, so checking status never changes the project.
 */
async function evolveStatusCommand(args: readonly string[], io: MemoryLivingCommandIo): Promise<number> {
  const statePath = path.resolve(flagValue(args, "--state") ?? DEFAULT_EVOLVE_STATE_PATH);
  const asJson = hasFlag(args, "--json");
  let raw: string | undefined;
  try {
    raw = await readFile(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (raw === undefined) {
    if (asJson) {
      io.stdout.write(`${JSON.stringify({ protocol: "omega-evolve-status/v1", statePath, exists: false, cycles: 0 }, null, 2)}\n`);
    } else {
      io.stdout.write(
        [
          "Omega Evolution Status",
          `  State:        ${statePath} (none yet)`,
          "  Cycles:       0",
          "  Run `omega evolve` to run a cycle (or `omega evolve --dry-run` to preview one without writing)."
        ].join("\n") + "\n"
      );
    }
    return 0;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid evolution state file "${statePath}": not JSON.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid evolution state file "${statePath}": expected a JSON object.`);
  }
  const state = parsed as PersistedEvolutionState;
  const cycles = Array.isArray(state.cycles) ? state.cycles : [];
  const last = cycles.at(-1);
  if (asJson) {
    io.stdout.write(
      `${JSON.stringify(
        {
          protocol: "omega-evolve-status/v1",
          statePath,
          exists: true,
          updatedAt: state.updatedAt,
          activeAgentId: state.activeSpec?.id,
          cycles: cycles.length,
          ...(last !== undefined ? { lastCycle: last } : {})
        },
        null,
        2
      )}\n`
    );
    return 0;
  }
  io.stdout.write(
    [
      "Omega Evolution Status",
      `  State:        ${statePath} (read-only)`,
      `  Agent:        ${state.activeSpec?.id ?? "(unknown)"}`,
      `  Cycles:       ${cycles.length}`,
      ...(last !== undefined
        ? [`  Last cycle:   ${last.cycleId} at ${last.ranAt} (${last.decision}, ${last.changesCount} change(s)${last.applied ? ", applied" : ""})`]
        : []),
      `  Updated:      ${state.updatedAt ?? "(unknown)"}`
    ].join("\n") + "\n"
  );
  return 0;
}

/** Execute `omega evolve` / `omega memory evolve`. */
export async function evolveCommand(
  args: readonly string[],
  io: MemoryLivingCommandIo = { stdout: process.stdout }
): Promise<number> {
  if (hasFlag(args, "--help", "-h", "help")) {
    io.stdout.write(`${EVOLVE_USAGE}\n`);
    return 0;
  }

  // Positional words anywhere in the args (not a flag, not a flag's value): `status` selects the read-only report and any
  // other word is refused, so neither `omega evolve --json status` nor a typo silently runs (and persists) a full cycle.
  const positionals = args.filter((arg, i) => !arg.startsWith("-") && !(i > 0 && EVOLVE_VALUE_FLAGS.has(args[i - 1]!)));
  if (positionals[0] === "status" && positionals.length === 1) {
    return evolveStatusCommand(args.filter((arg) => arg !== "status"), io);
  }
  if (positionals.length > 0) {
    const word = positionals.find((p) => p !== "status") ?? positionals[0]!;
    throw new Error(`Unknown evolve command: ${word}. Try: omega evolve status, or omega evolve --help`);
  }

  const storePath = flagValue(args, "--store") ?? DEFAULT_STORE_PATH;
  const statePath = flagValue(args, "--state") ?? DEFAULT_EVOLVE_STATE_PATH;
  const specPath = flagValue(args, "--spec");
  const holdoutPath = flagValue(args, "--holdout");
  const dryRun = hasFlag(args, "--dry-run");
  const applySpec = hasFlag(args, "--apply") && !dryRun;
  const asJson = hasFlag(args, "--json");
  const nowIso = new Date().toISOString();

  const store = openMemoryFile(path.resolve(storePath));
  const tenant = resolveTenantFromArgs(args, false);

  // 1. Read real living action episodes from governed MemoryStore to compute runtime failure signals.
  const episodes = await listActionEpisodes(store, tenant, { limit: 200 });
  const toolFailures: Record<string, number> = {};
  const errorClasses: Record<string, number> = {};
  const durations: number[] = [];
  let totalToolSteps = 0;

  for (const ep of episodes) {
    if (typeof ep.totalDurationMs === "number" && Number.isFinite(ep.totalDurationMs)) {
      durations.push(ep.totalDurationMs);
    }
    totalToolSteps += ep.actions.length;
    for (const step of ep.actions) {
      if (step.status === "error") {
        toolFailures[step.tool] = (toolFailures[step.tool] ?? 0) + 1;
      }
    }
    for (const err of ep.errors) {
      const cls = err.code ?? "runtime_error";
      errorClasses[cls] = (errorClasses[cls] ?? 0) + 1;
    }
  }
  durations.sort((a, b) => a - b);
  const latencyMsP95 = durations.length > 0 ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : undefined;
  const toolCallsPerTurn = episodes.length > 0 ? totalToolSteps / episodes.length : undefined;

  // 2. Load agent spec and run `@omega/core`'s `proposeAgentSpecModification` + `applyAgentSpecModification`.
  const { spec, resolvedPath } = await loadAgentSpecForEvolve(specPath, tenant.agentId);
  const signals: AgentSpecModificationSignals = {
    ...(Object.keys(toolFailures).length > 0 ? { toolFailures } : {}),
    ...(Object.keys(errorClasses).length > 0 ? { errorClasses } : {}),
    ...(latencyMsP95 !== undefined ? { latencyMsP95 } : {}),
    ...(toolCallsPerTurn !== undefined ? { toolCallsPerTurn } : {})
  };

  const fallbackTools: Record<string, string> = {};
  for (const failingTool of Object.keys(toolFailures)) {
    fallbackTools[failingTool] = `${failingTool}_fallback`;
  }
  const instructionGuards: Record<string, string> = {};
  for (const errClass of Object.keys(errorClasses)) {
    instructionGuards[errClass] = `Before invoking external tools, validate inputs and handle ${errClass} deterministically with bounded retry.`;
  }

  const criteria: AgentSpecModificationCriteria = {
    toolFailureThreshold: 1,
    ...(Object.keys(fallbackTools).length > 0 ? { fallbackTools } : {}),
    errorClassThreshold: 1,
    ...(Object.keys(instructionGuards).length > 0 ? { instructionGuards } : {}),
    toolConcurrencyThreshold: 4,
    targetToolConcurrency: 4
  };

  const proposal = proposeAgentSpecModification(spec, signals, criteria, { proposedAt: nowIso });
  const holdout = await loadHoldoutForEvolve(holdoutPath);

  let appliedResult: ReturnType<typeof applyAgentSpecModification> | undefined;
  let gateSummary: EvolveGateReport;

  if (proposal.changes.length === 0) {
    gateSummary = {
      decision: "not_evaluated",
      comparedTasks: 0,
      improved: [],
      regressed: [],
      unchanged: [],
      netImprovement: 0,
      reasons: ["No proposal changes were generated; held-out promotion gate was not run."]
    };
  } else if (holdout === undefined) {
    gateSummary = {
      decision: "not_evaluated",
      comparedTasks: 0,
      improved: [],
      regressed: [],
      unchanged: [],
      netImprovement: 0,
      reasons: ["No --holdout evaluation file was provided; supply --holdout <results.json> to evaluate and promote."]
    };
  } else {
    appliedResult = applyAgentSpecModification(spec, proposal, {
      baseline: holdout.baseline,
      candidate: holdout.candidate,
      maxRegressions: 0,
      minNetImprovement: 1,
      at: nowIso
    });
    gateSummary = appliedResult.gate;
  }

  // 3. Run real `@omega/memory` Living Reconciliation (distills SKILL.md playbooks, sweeps Wilson utility, rebuilds OMEGA-MEMORY.md).
  const reconciliation = await runLivingReconciliation(store, tenant, {
    dryRun,
    now: () => nowIso
  });
  const playbooks = await listProceduralPlaybooks(store, tenant);

  // 4. Persist atomic 0600 evolution cycle state (+ promoted spec if --apply & promoted).
  const nextSpec = appliedResult?.decision === "promote" ? appliedResult.spec : spec;
  const decision: "promote" | "reject" | "no_op" =
    proposal.changes.length === 0 ? "no_op" : appliedResult?.decision ?? "reject";

  const cycleRecord: PersistedEvolutionCycleRecord = {
    cycleId: `evolve_${proposal.fingerprint.slice(0, 12)}`,
    ranAt: nowIso,
    dryRun,
    applied: applySpec && decision === "promote",
    agentId: spec.id,
    proposalFingerprint: proposal.fingerprint,
    decision,
    changesCount: proposal.changes.length,
    ...(gateSummary.gateId !== undefined ? { gateId: gateSummary.gateId } : {}),
    netImprovement: gateSummary.netImprovement,
    regressedCount: gateSummary.regressed.length,
    distilledPlaybooksCount: reconciliation.distilledPlaybooks.length,
    briefEstimatedTokens: reconciliation.brief.estimatedTokens
  };

  if (!dryRun) {
    let priorCycles: readonly PersistedEvolutionCycleRecord[] = [];
    try {
      const existing = JSON.parse(await readFile(path.resolve(statePath), "utf8")) as PersistedEvolutionState;
      if (Array.isArray(existing.cycles)) {
        priorCycles = existing.cycles;
      }
    } catch {
      // First run — fresh state file.
    }
    const nextState: PersistedEvolutionState = {
      schemaVersion: 1,
      updatedAt: nowIso,
      activeSpec: applySpec && decision === "promote" ? nextSpec : spec,
      cycles: [...priorCycles, cycleRecord]
    };
    await writeAtomic0600(statePath, `${JSON.stringify(nextState, null, 2)}\n`);

    if (applySpec && decision === "promote" && resolvedPath !== undefined) {
      await writeAtomic0600(resolvedPath, `${JSON.stringify(nextSpec, null, 2)}\n`);
    }
  }

  const output = {
    protocol: "omega-evolve/v1",
    cycle: cycleRecord,
    episodesAnalyzed: episodes.length,
    signals,
    proposal: {
      fingerprint: proposal.fingerprint,
      summary: proposal.summary,
      changes: proposal.changes
    },
    gate: {
      ...(gateSummary.gateId !== undefined ? { gateId: gateSummary.gateId } : {}),
      decision: gateSummary.decision,
      comparedTasks: gateSummary.comparedTasks,
      improved: gateSummary.improved,
      regressed: gateSummary.regressed,
      unchanged: gateSummary.unchanged,
      netImprovement: gateSummary.netImprovement,
      reasons: gateSummary.reasons
    },
    reconciliation: {
      distilledPlaybooks: reconciliation.distilledPlaybooks.length,
      totalPlaybooks: playbooks.length,
      promotedPlaybooks: reconciliation.promotedPlaybookIds.length,
      demotedPlaybooks: reconciliation.demotedPlaybookIds.length,
      dreamLessons: reconciliation.dreamReceipt.lessons.length,
      dreamConflictsFlagged: reconciliation.dreamReceipt.flaggedConflicts.length,
      briefEstimatedTokens: reconciliation.brief.estimatedTokens
    },
    plannedWrites: reconciliation.plannedWrites,
    statePath: path.resolve(statePath)
  };

  if (asJson) {
    io.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    const gateLine =
      gateSummary.decision === "not_evaluated"
        ? `  Gate:         not_evaluated (${gateSummary.reasons[0] ?? "no held-out evaluation"})`
        : `  Gate:         ${gateSummary.decision} (improved=${gateSummary.improved.length}, regressed=${gateSummary.regressed.length}, net=${gateSummary.netImprovement})`;
    io.stdout.write(
      [
        `Omega Governed Self-Improvement Cycle (${cycleRecord.cycleId})`,
        `  Agent:        ${spec.id}`,
        `  Episodes:     ${episodes.length} analyzed`,
        `  Proposal:     ${proposal.changes.length} change(s) (${decision})`,
        gateLine,
        `  Playbooks:    ${reconciliation.distilledPlaybooks.length} distilled this cycle (${playbooks.length} total)`,
        `  Wake-Up Brief:${reconciliation.brief.estimatedTokens} est. tokens`,
        `  State:        ${path.resolve(statePath)}${dryRun ? " (dry-run, not written)" : " (persisted 0600)"}`
      ].join("\n") + "\n"
    );
  }
  return 0;
}
