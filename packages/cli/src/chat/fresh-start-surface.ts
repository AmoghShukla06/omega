import {
  buildFreshStartBrief,
  type AgentSpec,
  type DurableRunStore,
  type Message,
  type OmegaTranscriptTurnInput,
} from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { createForkedSession, persistTranscript } from "./session-controls.js";
import { liveChatSessionRef, switchLiveChatSession } from "./session-switch.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { ownField } from "../own-fields.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";

const FRESH_START_PROTOCOL = "omega-chat-fresh-start/v0";
const FRESH_START_COMMANDS = ["/checkpoint-fresh", "/continue-fresh", "/fresh-start"] as const;

export interface FreshStartSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly sessionStore: DurableRunStore;
  readonly agent: AgentSpec;
  readonly sessionId: string;
  readonly sessionRecordId: string;
  readonly projectId: string;
  readonly userId?: string;
  readonly history: Message[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Rebinds the live TUI state after the command switches sessions and replaces history. */
  readonly afterFreshStart: (turns: number) => Promise<void> | void;
}

export function createFreshStartSlashCommand<Ctx>(
  input: FreshStartSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/checkpoint-fresh",
    aliases: ["/continue-fresh", "/fresh-start"],
    summary: "checkpoint this task and continue in a fresh session from a compact brief",
    acceptsArgs: true,
    source: "builtin",
    match: (line) =>
      FRESH_START_COMMANDS.includes(slashToken(line) as (typeof FRESH_START_COMMANDS)[number]),
    run: async (line) => {
      const json = input.json || line.trim().split(/\s+/).includes("--json");
      const values = line
        .trim()
        .split(/\s+/)
        .slice(1)
        .filter((value) => value !== "--json");
      const workflow =
        input.getLastWorkflowReceipt !== undefined
          ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
          : undefined;
      if (values.length > 0) {
        writeOut(input.io, formatFreshStartError(json, line.trim()));
        return;
      }
      const source = liveChatSessionRef(input.sessionStore) ?? {
        sessionId: input.sessionId,
        recordId: input.sessionRecordId,
      };
      const turns = transcriptTurns(input.history);
      const goalMessage = input.history.find(
        (message) => message.role === "user" && typeof message.content === "string",
      );
      const goal =
        goalMessage !== undefined && typeof goalMessage.content === "string"
          ? goalMessage.content.trim()
          : undefined;
      if (goal === undefined || goal.length === 0) {
        writeOut(
          input.io,
          formatFreshStartResult({
            json,
            ok: false,
            reason: "no-task",
            ...(workflow !== undefined ? { workflow } : {}),
          }),
        );
        return;
      }

      const brief = await buildFreshStartBrief({
        goal,
        sandboxId: source.sessionId,
        attemptNumber: 1,
        stuckReason: "operator requested a checkpoint and fresh session",
        turns,
        lessons: [],
        keepRecent: 0,
      });
      const seed: Message = {
        role: "user",
        content: renderFreshStartSeed(brief),
        metadata: { omegaSyntheticTurn: "fresh-start" },
      };
      const fork = await createForkedSession(
        input.sessionStore,
        input.agent,
        source.sessionId,
        input.projectId,
        [],
        "",
        ownField(input, "userId"),
      );
      if (!fork.ok || fork.durableRunId === undefined) {
        writeOut(
          input.io,
          formatFreshStartResult({
            json,
            ok: false,
            reason: fork.reason ?? "session-create-failed",
            ...(workflow !== undefined ? { workflow } : {}),
          }),
        );
        return;
      }

      switchLiveChatSession(input.sessionStore, {
        sessionId: fork.sessionId,
        recordId: fork.durableRunId,
      });
      input.history.length = 0;
      input.history.push(seed);
      await persistTranscript(input.sessionStore, fork.durableRunId, input.history);
      await input.afterFreshStart(1);
      writeOut(
        input.io,
        formatFreshStartResult({
          json,
          ok: true,
          sessionId: fork.sessionId,
          previousSessionId: source.sessionId,
          turns: 1,
          ...(workflow !== undefined ? { workflow } : {}),
        }),
      );
    },
  };
}

function transcriptTurns(history: readonly Message[]): OmegaTranscriptTurnInput[] {
  return history.flatMap((message, index) => {
    if (
      (message.role !== "user" && message.role !== "assistant") ||
      typeof message.content !== "string"
    )
      return [];
    return [
      {
        sequence: index + 1,
        at: new Date(0).toISOString(),
        direction: message.role === "user" ? "supervisor_to_worker" : "worker_to_supervisor",
        kind: message.role === "user" ? "question" : "answer",
        intent: message.role === "user" ? "request" : "response",
        status: "acknowledged" as const,
        contentSummary: message.content.slice(0, 2_000),
        evidenceRefs: [],
        artifactRefs: [],
      },
    ];
  });
}

function renderFreshStartSeed(brief: {
  readonly goal: string;
  readonly keyFacts: readonly string[];
  readonly lessonsLearned: readonly string[];
  readonly frameShift: string;
  readonly attemptNumber: number;
}): string {
  const lines = [
    "[CHECKPOINTED FRESH SESSION]",
    `Goal: ${brief.goal}`,
    `This is a clean continuation of the checkpointed task (attempt ${brief.attemptNumber}). Preserve the user's goal and continue working; do not restart discovery from scratch.`,
  ];
  if (brief.keyFacts.length > 0)
    lines.push("Key facts:\n" + brief.keyFacts.map((fact) => `- ${fact}`).join("\n"));
  if (brief.lessonsLearned.length > 0)
    lines.push(
      "Lessons from the prior attempt:\n" +
        brief.lessonsLearned.map((lesson) => `- ${lesson}`).join("\n"),
    );
  lines.push(`New approach: ${brief.frameShift}`);
  return lines.join("\n\n");
}

function formatFreshStartResult(input: {
  readonly json: boolean;
  readonly ok: boolean;
  readonly reason?: string;
  readonly sessionId?: string;
  readonly previousSessionId?: string;
  readonly turns?: number;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const sessionId = ownField(input, "sessionId");
  if (input.json) {
    return `${JSON.stringify({
      freshStart: {
        protocol: FRESH_START_PROTOCOL,
        ok: input.ok,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(sessionId !== undefined ? { sessionId: sessionId } : {}),
        ...(input.previousSessionId !== undefined
          ? { previousSessionId: input.previousSessionId }
          : {}),
        ...(input.turns !== undefined ? { turns: input.turns } : {}),
        modelTurn: false,
        ...(input.workflow !== undefined
          ? { workflow: input.workflow, workflowCleared: true }
          : {}),
      },
    })}\n`;
  }
  if (!input.ok) {
    return `\n  Fresh continuation not started: ${input.reason ?? "session creation failed"}.\n  The current session is unchanged.\n`;
  }
  return [
    "",
    `  Checkpointed task and switched to fresh session ${sessionId}.`,
    "  The prior session remains available from /sessions; this session starts from a compact task brief.",
    ...(input.workflow !== undefined
      ? [`  Prior workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
      : []),
    "",
  ].join("\n");
}

function formatFreshStartError(json: boolean, input: string): string {
  if (json) {
    return `${JSON.stringify({ commandError: { protocol: "omega-chat-command-error/v0", input, reason: "unexpected-arguments", valid: ["--json"] } })}\n`;
  }
  return `\n  Command not run: ${input.split(/\s+/)[0] ?? "/checkpoint-fresh"} only accepts --json.\n`;
}
