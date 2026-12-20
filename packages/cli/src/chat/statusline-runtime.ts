import type { SentinelStatus } from "../chat-sentinel.js";
import type { ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import type { ChatBackgroundTaskStatus } from "./background-tasks.js";
import { effectiveChatEffort, type ChatOperatorState } from "./operator-state.js";
import {
  renderChatStatusline,
  type ChatStatuslineCost,
  type ChatStatuslineReadiness,
  type ChatStatuslineResponseStatus
} from "./statusline.js";
import { chatOutputColumns } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface ChatTurnStatuslineTask {
  readonly status: ChatBackgroundTaskStatus;
}

export interface RenderChatTurnStatuslineInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly isTty: boolean;
  readonly operatorState: ChatOperatorState;
  readonly sessionId: string;
  readonly projectId: string;
  readonly model: string;
  readonly providerId: string;
  readonly turn: number;
  readonly historyMessages: number;
  readonly pinnedContexts: number;
  readonly cost: ChatStatuslineCost;
  readonly backgroundTasks: readonly ChatTurnStatuslineTask[];
  readonly queueSnapshot?: ChatActiveTurnQueueSnapshot;
  readonly toolCount: number;
  readonly agentId: string;
  readonly learningEnabled: boolean;
  readonly sentinelStatus?: Pick<SentinelStatus, "level">;
  readonly responseStatus?: ChatStatuslineResponseStatus;
  readonly responseDetail?: string;
  readonly readiness?: ChatStatuslineReadiness;
  /** Current git branch for the workspace, or `undefined` when not in a repo / not determinable. */
  readonly gitBranch?: string | undefined;
}

export function renderChatTurnStatusline(input: RenderChatTurnStatuslineInput): boolean {
  if (input.json || !input.operatorState.statusline) {
    return false;
  }
  // Live terminals: a human is reading, so ordinary turns print NO telemetry line — a plain reply
  // ends the exchange (consumer-chat behavior). The full machine line stays for pipes/scripts
  // (non-TTY, byte-compatible), for verbose mode (/verbose), and for error/interrupt recovery
  // states. When background work is actually running, ONE plain line replaces the telemetry.
  const ordinaryTurn = input.responseStatus === undefined ||
    input.responseStatus === "queued" ||
    input.responseStatus === "ready";
  if (input.isTty && ordinaryTurn && input.operatorState.verboseMode !== true) {
    if (input.responseStatus !== "queued") {
      const running = input.backgroundTasks.filter((task) => task.status === "running").length;
      const failed = input.backgroundTasks.filter((task) => task.status === "failed" || task.status === "stale").length;
      if (failed > 0) {
        writeOut(input.io, `  ${failed} background task${failed === 1 ? "" : "s"} need${failed === 1 ? "s" : ""} attention · /status for details\n`);
        return true;
      }
      if (running > 0) {
        writeOut(input.io, `  ${running} background task${running === 1 ? "" : "s"} running · /status for details\n`);
        return true;
      }
      const waiting = input.backgroundTasks.filter((task) => task.status === "waiting").length;
      if (waiting > 0) {
        writeOut(input.io, `  ${waiting} background task${waiting === 1 ? "" : "s"} waiting for a reply · /status for details\n`);
        return true;
      }
    }
    return false;
  }
  const outputColumns = chatOutputColumns(input.io);
  const statuslineWidth = input.isTty && outputColumns !== undefined ? outputColumns - 2 : undefined;
  const hasAttention = input.sentinelStatus?.level !== undefined && input.sentinelStatus.level !== "ok";
  const taskNeedsAttention = input.backgroundTasks.some((task) =>
    task.status === "failed" || task.status === "stale"
  );
  const readiness = input.readiness ?? (
    input.toolCount === 0 ? "blocked" : hasAttention || taskNeedsAttention ? "attention" : "ready"
  );
  writeOut(input.io, `  ${renderChatStatusline({
    sessionId: input.sessionId,
    projectId: input.projectId,
    model: input.model,
    providerId: input.providerId,
    turn: input.turn,
    historyMessages: input.historyMessages,
    pinnedContexts: input.pinnedContexts,
    cost: input.cost,
    backgroundTasks: input.backgroundTasks,
    ...(input.queueSnapshot !== undefined ? {
      queue: {
        active: input.queueSnapshot.activeTurn,
        queued: input.queueSnapshot.totals.queued,
        nextTurnInputs: input.queueSnapshot.totals.nextTurnInputs,
        afterTurnCommands: input.queueSnapshot.totals.afterTurnCommands,
        loopCommands: input.queueSnapshot.totals.loopCommands
      }
    } : {}),
    ...(input.responseStatus !== undefined ? { responseStatus: input.responseStatus } : {}),
    ...(input.responseDetail !== undefined ? { responseDetail: input.responseDetail } : {}),
    ...(input.gitBranch !== undefined ? { gitBranch: input.gitBranch } : {}),
    ...(input.isTty ? {
      mode: {
        effort: effectiveChatEffort(input.operatorState),
        ...(input.operatorState.rawMode ? { raw: true } : {}),
        ...(input.operatorState.verboseMode ? { verbose: true } : {}),
        ...(input.operatorState.vimMode ? { keymap: "vim" } : {})
      },
      agent: {
        id: input.agentId,
        ...(input.operatorState.activeAgent !== undefined ? { active: input.operatorState.activeAgent } : {})
      },
      memory: {
        scope: "project",
        source: input.io.memory === undefined ? "file" : "injected"
      },
      learning: {
        enabled: input.learningEnabled,
        readiness
      }
    } : {}),
    ...(statuslineWidth !== undefined ? { maxWidth: Math.max(20, statuslineWidth) } : {})
  })}`);
  return true;
}
