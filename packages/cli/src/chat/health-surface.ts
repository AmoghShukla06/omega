import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatRealtimeStatus } from "./realtime-status.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { SocietyLaneTreeSummary } from "./society-lane-tree.js";
import {
  formatDebugStatus,
  formatDiagnosticPerfStatus,
  formatDoctorStatus,
  formatFrameworkStatus,
  formatHealthStatus,
  formatUsageStatus,
  type ChatDebugStatusInput,
  type ChatDoctorStatusInput,
  type ChatFrameworkStatusInput,
  type ChatHealthSnapshot,
  type ChatStatusBackgroundTask,
  type ChatUsageStatusInput
} from "./status-formatters.js";
import type { GatewayMonthlyQuota } from "../gateway-auth-store.js";
import type { ChatCommandIo } from "./types.js";
import { valueAfter, writeOut } from "./utils.js";
import { buildDoctorReport, collectDoctorChecks, doctorBrowserProbe, formatDoctorCheckRows } from "../doctor/doctor-command.js";
import { buildDiagnosticPerfReport } from "./local-diagnostics.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export interface ChatHealthSlashCommands<Ctx> {
  readonly usage: readonly ChatSlashCommand<Ctx>[];
  readonly framework: ChatSlashCommand<Ctx>;
  readonly doctor: ChatSlashCommand<Ctx>;
  readonly debug: ChatSlashCommand<Ctx>;
}

export interface ChatHealthSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly cfgArgs: readonly string[];
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly config: ChatDoctorStatusInput["config"];
  readonly mcpNotes: ChatDoctorStatusInput["mcpNotes"];
  readonly tools: ChatDebugStatusInput["tools"];
  readonly mcpToolNames: ChatDebugStatusInput["mcpToolNames"];
  readonly learningEnabled: boolean;
  readonly rsiEnabled: boolean;
  readonly flagshipOrgans: boolean;
  readonly forgeEnabled: boolean;
  readonly preactionDeny: boolean;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  /** the backend serving the next turn NOW (after a live `/model` switch); absent ⇒ the startup `--backend`. */
  readonly getBackend?: () => string | undefined;
  readonly getShellReadinessFailure?: () => import("./status-formatters.js").ChatShellReadinessFailure | undefined;
  readonly getTurn: () => number;
  readonly getHistoryMessages: () => number;
  readonly getCost: () => ChatUsageStatusInput["cost"];
  readonly getSentinel: () => ChatUsageStatusInput["sentinel"];
  readonly getBackgroundTasks: () => readonly ChatStatusBackgroundTask[];
  readonly getProviderUsageStatus?: () => ChatUsageStatusInput["providerUsage"];
  readonly getGatewayMonthlyQuota?: () => GatewayMonthlyQuota | undefined;
  /** Local society lane counts for the `/framework` society line. Absent ⇒ the line is unchanged. */
  readonly getSocietyLanes?: () => SocietyLaneTreeSummary | undefined;
  readonly getMemoryStore: () => string;
  readonly getSessionStore: () => string;
  readonly getLastRunId: () => string | undefined;
  readonly getLastTraceEvents: () => number;
  readonly getLastCognitionClass: () => ChatDebugStatusInput["lastCognitionClass"];
  /** Redacted per-session failure log for `/debug`. Omitted by a surface that keeps no record. */
  readonly getRecentFailures?: () => readonly NonNullable<ChatDebugStatusInput["recentFailures"]>[number][];
  readonly getOperator: () => ChatDebugStatusInput["operator"];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly buildHealthSnapshot: (realtimeStatus?: ChatRealtimeStatus) => Promise<ChatHealthSnapshot>;
  readonly buildPassiveRealtimeStatus: () => Promise<ChatRealtimeStatus>;
  readonly realtimeHealthFromStatus: (realtimeStatus: ChatRealtimeStatus) => NonNullable<ChatFrameworkStatusInput["realtime"]>;
}

export function createHealthSlashCommands<Ctx>(
  input: ChatHealthSlashCommandInput
): ChatHealthSlashCommands<Ctx> {
  const usageCommand = (
    name: "/usage" | "/tokens",
    summary: string,
    aliases: readonly string[] = []
  ): ChatSlashCommand<Ctx> => ({
    name,
    aliases,
    summary,
    match: (line) => statusCommandTokenMatches(line, name, aliases),
    source: "builtin",
    run: async (line) => {
      const parsed = parseJsonOnlyStatusArgs(line, input.json, name);
      if (!parsed.ok) {
        writeOut(input.io, formatJsonOnlyStatusArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const providerUsage = input.getProviderUsageStatus?.();
      const monthlyQuota = input.getGatewayMonthlyQuota?.();
      writeOut(input.io, formatUsageStatus({
        json: parsed.json,
        turn: input.getTurn(),
        historyMessages: input.getHistoryMessages(),
        cost: input.getCost(),
        sentinel: input.getSentinel(),
        backgroundTasks: input.getBackgroundTasks(),
        ...(providerUsage === undefined ? {} : { providerUsage }),
        ...(monthlyQuota !== undefined ? { monthlyQuota } : {}),
        health: await input.buildHealthSnapshot()
      }));
    }
  });

  return {
    usage: [
      usageCommand("/usage", "token, cost, turn, context, and background-task usage", ["/stats"]),
      usageCommand("/tokens", "token/cost usage alias with context and task counts"),
      {
        name: "/health",
        aliases: ["/reliability"],
        summary: "full chat health receipt: session, cost, tools, memory, tasks, realtime",
        match: (line) => statusCommandTokenMatches(line, "/health", ["/reliability"]),
        source: "builtin",
        run: async (line) => {
          const parsed = parseJsonOnlyStatusArgs(line, input.json, "/health");
          if (!parsed.ok) {
            writeOut(input.io, formatJsonOnlyStatusArgumentError(line, parsed.token, parsed.args, parsed.json));
            return;
          }
          writeOut(input.io, formatHealthStatus(await input.buildHealthSnapshot(), parsed.json));
        }
      }
    ],
    framework: {
      name: "/framework",
      summary: "one Omega framework plane: memory, tools, society, realtime, reliability",
      match: (line) => statusCommandTokenMatches(line, "/framework"),
      source: "builtin",
      run: async (line) => {
        const parsed = parseJsonOnlyStatusArgs(line, input.json, "/framework");
        if (!parsed.ok) {
          writeOut(input.io, formatJsonOnlyStatusArgumentError(line, parsed.token, parsed.args, parsed.json));
          return;
        }
        const realtimeStatus = await input.buildPassiveRealtimeStatus();
        const realtimeHealth = input.realtimeHealthFromStatus(realtimeStatus);
        const societyLanes = input.getSocietyLanes?.();
        writeOut(input.io, formatFrameworkStatus({
          json: parsed.json,
          ...(societyLanes !== undefined ? { societyLanes } : {}),
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          sessionId: input.sessionId,
          model: input.getModel(),
          providerId: input.getProviderId(),
          learningEnabled: input.learningEnabled,
          rsiEnabled: input.rsiEnabled,
          flagshipOrgans: input.flagshipOrgans,
          forgeEnabled: input.forgeEnabled,
          preactionDeny: input.preactionDeny,
          toolCount: input.tools.length,
          mcpToolCount: input.mcpToolNames.size,
          memoryStore: input.getMemoryStore(),
          sessionStore: input.getSessionStore(),
          backgroundTasks: input.getBackgroundTasks(),
          sentinel: input.getSentinel(),
          lastRunId: input.getLastRunId(),
          lastTraceEvents: input.getLastTraceEvents(),
          setupConfigured: input.config.setup?.completedAt !== undefined,
          workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt?.()),
          setupPolicy: {
            ...(input.config.setup?.mcpPolicy !== undefined ? { mcpPolicy: input.config.setup.mcpPolicy } : {}),
            ...(input.config.setup?.subagentPolicy !== undefined ? { subagentPolicy: input.config.setup.subagentPolicy } : {}),
            ...(input.config.setup?.realtimePolicy !== undefined ? { realtimePolicy: input.config.setup.realtimePolicy } : {}),
            ...(input.config.setup?.notificationPolicy !== undefined ? { notificationPolicy: input.config.setup.notificationPolicy } : {}),
            ...(input.config.setup?.smokePreference !== undefined ? { smokePreference: input.config.setup.smokePreference } : {}),
            ...(input.config.setup?.sandboxRoots !== undefined ? { sandboxRoots: input.config.setup.sandboxRoots } : {}),
            ...(input.config.setup?.verification !== undefined ? { verification: input.config.setup.verification } : {})
          },
          mcpConfigured: input.config.mcpServers?.length ?? 0,
          health: await input.buildHealthSnapshot(realtimeStatus),
          realtime: realtimeHealth
        }));
      }
    },
    doctor: {
      name: "/doctor",
      summary: "health check for provider, config, MCP, sandbox, memory, and tasks",
      match: (line) => statusCommandTokenMatches(line, "/doctor"),
      source: "builtin",
      run: async (line) => {
        const doctor = splitDoctorPerf(line);
        const parsed = parseJsonOnlyStatusArgs(doctor.line, input.json, "/doctor");
        if (!parsed.ok) {
          writeOut(input.io, formatJsonOnlyStatusArgumentError(line, parsed.token, parsed.args, parsed.json));
          return;
        }
        if (doctor.perf) {
          writeOut(input.io, formatDiagnosticPerfStatus(buildDiagnosticPerfReport(input.workspaceRoot, input.sessionId, input.io.env ?? process.env), parsed.json));
          return;
        }
        const shellReadinessFailure = input.getShellReadinessFailure?.();
        const receipt = formatDoctorStatus({
          json: parsed.json,
          backend: input.getBackend?.() ?? valueAfter(input.cfgArgs, "--backend") ?? "echo",
          model: input.getModel(),
          providerId: input.getProviderId(),
          ...(shellReadinessFailure !== undefined ? { shellReadinessFailure } : {}),
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          mcpNotes: input.mcpNotes,
          toolCount: input.tools.length,
          memoryStore: input.getMemoryStore(),
          sessionStore: input.getSessionStore(),
          backgroundTasks: input.getBackgroundTasks(),
          preactionDeny: input.preactionDeny,
          health: await input.buildHealthSnapshot()
        });
        // W1-15: the SAME check registry `omega doctor` runs (collectDoctorChecks reads the same
        // files, runDoctorChecks emits the same ids) — the two doctors agree by construction.
        const { results } = collectDoctorChecks(input.io.env ?? process.env, input.workspaceRoot, await doctorBrowserProbe(input.io.env ?? process.env));
        if (parsed.json) {
          writeOut(input.io, mergeDoctorReportIntoReceipt(receipt, results));
          return;
        }
        writeOut(input.io, receipt);
        writeOut(input.io, [
          "  setup checks — same registry as `omega doctor`:",
          ...formatDoctorCheckRows(results, "    "),
          ...(results.some((r) => r.fix !== undefined) ? ["    fixable — run `omega doctor --fix`"] : []),
          ""
        ].join("\n"));
      }
    },
    debug: {
      name: "/debug",
      summary: "structured chat runtime snapshot for debugging",
      match: (line) => statusCommandTokenMatches(line, "/debug"),
      source: "builtin",
      run: async (line) => {
        const parsed = parseJsonOnlyStatusArgs(line, input.json, "/debug");
        if (!parsed.ok) {
          writeOut(input.io, formatJsonOnlyStatusArgumentError(line, parsed.token, parsed.args, parsed.json));
          return;
        }
        writeOut(input.io, formatDebugStatus({
          json: parsed.json,
          sessionId: input.sessionId,
          projectId: input.projectId,
          model: input.getModel(),
          providerId: input.getProviderId(),
          turn: input.getTurn(),
          historyMessages: input.getHistoryMessages(),
          tools: input.tools,
          mcpToolNames: input.mcpToolNames,
          lastRunId: input.getLastRunId(),
          lastTraceEvents: input.getLastTraceEvents(),
          lastCognitionClass: input.getLastCognitionClass(),
          ...(input.getRecentFailures !== undefined ? { recentFailures: input.getRecentFailures() } : {}),
          backgroundTasks: input.getBackgroundTasks(),
          sentinel: input.getSentinel(),
          operator: input.getOperator(),
          health: await input.buildHealthSnapshot()
        }));
      }
    }
  };
}

/**
 * Merge the shared `omega-doctor-report/v1` into the `/doctor --json` receipt as `doctor.report`,
 * keeping the output a SINGLE JSON line (additive field — existing consumers keep parsing). Falls
 * back to the untouched receipt if it isn't the expected JSON shape.
 */
function mergeDoctorReportIntoReceipt(
  receipt: string,
  results: Parameters<typeof buildDoctorReport>[0]
): string {
  try {
    const parsed = JSON.parse(receipt) as { doctor?: Record<string, unknown> };
    if (parsed.doctor !== undefined && typeof parsed.doctor === "object") {
      parsed.doctor["report"] = buildDoctorReport(results);
      return `${JSON.stringify(parsed)}\n`;
    }
  } catch {
    /* not JSON — emit the receipt untouched rather than corrupt it */
  }
  return receipt;
}

function statusCommandTokenMatches(line: string, name: string, aliases: readonly string[] = []): boolean {
  const token = slashToken(line);
  return [name, ...aliases].some((candidate) => candidate.toLowerCase() === token);
}

/** `/doctor perf [--json]` selects the local timing receipt; the rest of the line parses like `/doctor`. */
function splitDoctorPerf(line: string): { readonly line: string; readonly perf: boolean } {
  const [command = "", ...args] = line.trim().split(/\s+/);
  const index = args.indexOf("perf");
  if (index === -1) return { line, perf: false };
  return { line: [command, ...args.filter((_, i) => i !== index)].join(" "), perf: true };
}

function parseJsonOnlyStatusArgs(
  line: string,
  globalJson: boolean,
  fallbackToken: string
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || fallbackToken,
    args: args.join(" ")
  };
}

function formatJsonOnlyStatusArgumentError(line: string, token: string, args: string, json: boolean): string {
  const helpToken = token.slice(1);
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input: line.trim(),
        token,
        reason: "unexpected-arguments",
        ...(args.length > 0 ? { args } : {}),
        valid: ["--json"],
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} accepts only --json.`,
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    `  Try: ${token} --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
