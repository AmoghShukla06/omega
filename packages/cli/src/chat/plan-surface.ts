import type { Message, RunOutput } from "@omega/core";
import {
  ChatPlanParseError,
  chatPlanPrompt,
  executeChatPlan,
  parseChatPlan,
  renderChatPlanCard,
  renderChatPlanReceipt,
  type ChatPlanExecutorIo,
  type ChatPlanStep,
  type ChatPlanStepConfirm,
  type ChatPlanStepDecision,
  type ChatPlanStepRun,
  type ChatPlanStepRunOutput
} from "../chat-plan.js";
import type { ChatPlan } from "../chat-plan.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { adoptChatPlanFile, loadChatPlanFile, openChatPlanInEditor, saveChatPlanFile, type ChatPlanAdoptionResult, type ChatPlanEditorOutcome } from "./plan-file.js";
import type { ChatCommandIo } from "./types.js";
import { contentToText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export interface PlanSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getHistory: () => Message[];
  readonly appendHistory?: (...messages: Message[]) => void;
  readonly runModel: (input: string, history: readonly Message[]) => Promise<RunOutput>;
  readonly confirmStep: (request: ChatPlanStepConfirm, json: boolean) => Promise<ChatPlanStepDecision>;
  readonly persistTranscript: (history: Message[]) => Promise<void>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** The running command's stop signal (the TUI's Esc); the executor quits the plan when it fires. */
  readonly getSignal?: () => AbortSignal | undefined;
  /** the live session id and the workspace; with both, every drafted plan is saved as a Markdown file (plan-file.ts). */
  readonly getSessionId?: () => string;
  readonly workspaceRoot?: string;
  /** The environment the editor command is read from (`$VISUAL`, `$EDITOR`). */
  readonly env?: NodeJS.ProcessEnv;
  /** `/plan edit` opens `$EDITOR` only at a terminal the editor can take over (line mode). */
  readonly editorAvailable?: () => boolean;
  /** Ask once whether to run an edited plan (default: no). Absent: an edited plan is saved, not run. */
  readonly confirmPlanRun?: (plan: ChatPlan, json: boolean) => Promise<boolean>;
  /** Test seam for the editor round-trip. */
  readonly openEditor?: (file: string) => ChatPlanEditorOutcome;
  /** Adopt a plan file from another session into the current session. */
  readonly adoptPlan?: (sourceSessionId: string) => Promise<ChatPlanAdoptionResult> | ChatPlanAdoptionResult;
  /** Refresh the model-facing saved-plan context after a plan is written or adopted. */
  readonly refreshPlanContext?: () => Promise<void> | void;
}

interface ParsedPlanCommand {
  readonly json: boolean;
  readonly goal: string;
  /** `/plan <goal> --draft`: draft and save the plan file, run nothing. */
  readonly draft?: boolean;
  /** Exact saved-plan controls (anything after the word makes it a goal, except retry's step ids and adopt's session). */
  readonly subcommand?: "edit" | "run" | "show" | "resume" | "retry" | "adopt";
  readonly retryStepIds?: readonly number[];
  readonly adoptSessionId?: string;
}

export function createPlanSlashCommand<Ctx>(
  input: PlanSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/plan",
    summary: "typed, reviewable plan \u2014 /plan <goal>; runs step-by-step with a per-step approval gate",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parsePlanCommand(input, line);
      if (parsed.subcommand !== undefined && input.getSessionId !== undefined && input.workspaceRoot !== undefined) {
        await runSavedPlanCommand(input, parsed.subcommand, parsed.json, parsed.retryStepIds, parsed.adoptSessionId);
        return;
      }
      if (parsed.goal.length === 0) {
        writeOut(input.io, formatPlanMissingArgumentError(line, parsed));
        return;
      }
      await runPlanCommand(input, parsed.goal, parsed.json, parsed.draft === true);
    }
  };
}

export async function runPlanCommand(
  input: PlanSlashCommandInput,
  goal: string,
  planJson: boolean,
  draftOnly = false
): Promise<void> {
  const workflow = planWorkflowCockpit(input);
  if (!planJson) {
    writeOut(input.io, `\n  drafting a plan for: ${goal}\u2026\n`);
    if (workflow !== undefined) {
      writeOut(input.io, planWorkflowLine(workflow));
    }
  }

  let planText: string;
  try {
    const planRun = await input.runModel(workflowAwarePlanPrompt(goal, workflow), input.getHistory());
    planText = contentToText(planRun.content);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 160);
    writeOut(
      input.io,
      planJson
        ? `${JSON.stringify({ plan: "error", goal, error: detail, ...(workflow !== undefined ? { workflow } : {}) })}\n`
        : `\n  \u26a0 could not draft a plan: ${detail}\n${workflow !== undefined ? planWorkflowLine(workflow) : "\n"}`
    );
    return;
  }

  let plan;
  try {
    plan = parseChatPlan(planText, goal);
  } catch (error) {
    if (error instanceof ChatPlanParseError) {
      writeOut(
        input.io,
        planJson
          ? `${JSON.stringify({ plan: "unparseable", goal, error: error.message, ...(workflow !== undefined ? { workflow } : {}) })}\n`
          : `\n  \u26a0 I couldn't turn that into a runnable plan (${error.message}). Nothing was run.\n${workflow !== undefined ? planWorkflowLine(workflow) : "\n"}`
      );
      return;
    }
    throw error;
  }

  const planFile = input.getSessionId !== undefined && input.workspaceRoot !== undefined
    ? await saveChatPlanFile(plan, input.getSessionId(), input.workspaceRoot)
    : undefined;
  if (planFile !== undefined) await input.refreshPlanContext?.();
  if (planJson) {
    writeOut(
      input.io,
      `${JSON.stringify({
        plan: {
          kind: plan.kind,
          goal: plan.goal,
          ...(plan.summary !== undefined ? { summary: plan.summary } : {}),
          steps: plan.steps,
          ...(workflow !== undefined ? { workflow } : {}),
          ...(planFile !== undefined ? { file: planFile } : {}),
          ...(draftOnly ? { ran: false } : {})
        }
      })}\n`
    );
  } else {
    writeOut(input.io, renderChatPlanCard(plan));
    if (planFile !== undefined) {
      writeOut(input.io, `  plan saved: ${planFile} \u00b7 /plan edit opens it in your editor \u00b7 /plan run runs it\n`);
    }
  }
  if (draftOnly) {
    if (!planJson) {
      writeOut(input.io, planFile !== undefined
        ? "  Not run (--draft). Edit it with /plan edit, or run it with /plan run.\n"
        : "  Not run (--draft), and the plan file could not be saved.\n");
    }
    return;
  }
  await executeReviewedPlan(input, plan, planJson, workflow);
}

/** Run a plan through the step gate and print the receipt (shared by `/plan <goal>`, `/plan run` and saved-plan controls). */
async function executeReviewedPlan(
  input: PlanSlashCommandInput,
  plan: ChatPlan,
  planJson: boolean,
  workflow: ChatWorkflowCockpitSummary | undefined,
  options: { readonly retryStepIds?: readonly number[] } = {}
): Promise<void> {
  const runPlanStep = async (step: ChatPlanStep): Promise<ChatPlanStepRun | ChatPlanStepRunOutput> => {
    const stepInput = [
      "Execute ONLY this step of the plan, then stop:",
      `Step ${step.id}: ${step.title}`,
      `Intent: ${step.intent}`,
      ...(step.dependsOn !== undefined ? [`Dependencies already verified: ${step.dependsOn.length > 0 ? step.dependsOn.join(", ") : "none"}`] : []),
      ...(step.preview !== undefined ? [`Suggested action: ${step.preview}`] : []),
      "Do exactly this step and report what you did in one line. Do not start later steps."
    ].join("\n");
    const stepRun = await input.runModel(stepInput, input.getHistory());
    const text = contentToText(stepRun.content).trim();
    const history = input.getHistory();
    (input.appendHistory ?? ((...messages: Message[]) => history.push(...messages)))(
      { role: "user", content: `[plan step ${step.id}] ${step.title}` },
      { role: "assistant", content: text }
    );
    const toolResults: RunOutput["toolResults"] = Array.isArray(stepRun.toolResults) ? stepRun.toolResults : [];
    // An operator denial of an action inside the step stops the plan, whatever else the turn did.
    const toolDenied = toolResults.some((entry: unknown) => {
      if (entry === null || typeof entry !== "object") return false;
      const rec = entry as Record<string, unknown>;
      if (rec["approval"] === "rejected") return true;
      const meta = rec["metadata"] as Record<string, unknown> | undefined;
      if (meta?.["declineCause"] === "denied") return true;
      const err = typeof rec["error"] === "string" ? rec["error"] : "";
      const content = typeof rec["content"] === "string" ? rec["content"] : "";
      const combined = `${err}\n${content}`;
      return /\bDeclined:\s|operator chose deny|not confirmed|did not confirm/iu.test(combined);
    });
    if (toolDenied) {
      return { status: "denied", detail: text.length > 0 ? text.split("\n")[0]!.slice(0, 200) : "denied by operator" };
    }
    return {
      detail: text.length > 0 ? text.split("\n")[0]!.slice(0, 200) : "(no reply)",
      toolCallsOk: toolResults.filter(planToolCallSucceeded).length,
      toolCallsFailed: toolResults.filter((result) => !planToolCallSucceeded(result)).length
    };
  };

  const signal = input.getSignal?.();
  const executorIo: ChatPlanExecutorIo = {
    confirm: (request) => input.confirmStep(request, planJson),
    runStep: runPlanStep,
    ...(plan.checkpoint !== undefined ? { previousResults: plan.checkpoint.steps } : {}),
    ...(options.retryStepIds !== undefined ? { retryStepIds: options.retryStepIds } : {}),
    ...(planJson ? {} : { writeLine: (text: string) => writeOut(input.io, `${text}\n`) }),
    ...(signal !== undefined ? { signal } : {})
  };
  const execution = await executeChatPlan(plan, executorIo);
  if (input.getSessionId !== undefined && input.workspaceRoot !== undefined) {
    await saveChatPlanFile({ ...plan, checkpoint: { aborted: execution.aborted, steps: execution.steps } }, input.getSessionId(), input.workspaceRoot);
  }
  await input.persistTranscript(input.getHistory());
  if (planJson) {
    writeOut(input.io, `${JSON.stringify({
      planExecution: {
        goal: execution.goal,
        aborted: execution.aborted,
        steps: execution.steps,
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`);
  } else {
    writeOut(input.io, renderChatPlanReceipt(execution));
    if (workflow !== undefined) {
      writeOut(input.io, planWorkflowLine(workflow));
    }
  }
}

function parsePlanCommand(input: Pick<PlanSlashCommandInput, "json">, line: string): ParsedPlanCommand {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  const draft = control.bodyArgs.length > 1 && control.bodyArgs.at(-1) === "--draft";
  const body = draft ? control.bodyArgs.slice(0, -1) : control.bodyArgs;
  const only = body.length === 1 ? body[0]!.toLowerCase() : undefined;
  const first = body[0]?.toLowerCase();
  const adopt = first === "adopt" && body.length === 2 ? body[1] : undefined;
  const subcommand = !draft && (only === "edit" || only === "run" || only === "show" || only === "resume" || first === "retry")
    ? (first as ParsedPlanCommand["subcommand"])
    : !draft && adopt !== undefined ? "adopt" : undefined;
  const retryStepIds = subcommand === "retry"
    ? body.slice(1).map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
    : undefined;
  return {
    json: input.json || control.json,
    goal: subcommand === "retry" ? "" : body.join(" ").trim(),
    ...(draft ? { draft: true } : {}),
    ...(subcommand !== undefined ? { subcommand } : {}),
    ...(retryStepIds !== undefined && retryStepIds.length > 0 ? { retryStepIds } : {}),
    ...(adopt !== undefined ? { adoptSessionId: adopt } : {})
  };
}

/** `/plan edit`, `/plan run` and `/plan show`: the session's saved plan file. */
async function runSavedPlanCommand(
  input: PlanSlashCommandInput,
  subcommand: "edit" | "run" | "show" | "resume" | "retry" | "adopt",
  planJson: boolean,
  retryStepIds: readonly number[] = [],
  adoptSessionId?: string
): Promise<void> {
  const sessionId = input.getSessionId!();
  const workspaceRoot = input.workspaceRoot!;
  if (subcommand === "adopt") {
    const sourceSessionId = adoptSessionId?.trim() ?? "";
    const result = input.adoptPlan !== undefined
      ? await input.adoptPlan(sourceSessionId)
      : await adoptChatPlanFile(sourceSessionId, sessionId, workspaceRoot);
    if (result.ok) await input.refreshPlanContext?.();
    const human = result.ok
      ? `\n  Adopted the plan from session ${result.sourceSessionId}: ${result.file}\n`
      : `\n  Could not adopt the plan from session ${result.sourceSessionId || "(missing session id)"}: ${result.reason}\n`;
    writeOut(input.io, planJson
      ? `${JSON.stringify({ planFile: { action: subcommand, ...result } })}\n`
      : human);
    return;
  }
  const env = input.env;
  const workflow = planWorkflowCockpit(input);
  const report = (payload: Record<string, unknown>, human: string): void => {
    writeOut(input.io, planJson ? `${JSON.stringify({ planFile: { action: subcommand, ...payload } })}\n` : human);
  };
  let loaded = loadChatPlanFile(sessionId, workspaceRoot);
  if (!loaded.ok && loaded.missing) {
    report({ ok: false, file: loaded.file, reason: loaded.reason }, `\n  No saved plan: ${loaded.reason}.\n`);
    return;
  }
  if (subcommand === "edit") {
    if (input.editorAvailable?.() !== true && input.openEditor === undefined) {
      report(
        { ok: false, file: loaded.file, reason: "editor-unavailable" },
        `\n  Edit the plan file in your editor: ${loaded.file}\n  Save it, then /plan run shows the edited plan and runs it. (/plan edit opens $EDITOR itself in line mode: omega chat --no-tui.)\n`
      );
      return;
    }
    const opened = (input.openEditor ?? ((file: string) => openChatPlanInEditor(file, env)))(loaded.file);
    if (!opened.ok) {
      report({ ok: false, file: loaded.file, reason: opened.reason }, `\n  Could not open the plan in your editor: ${opened.reason}. The plan is unchanged: ${loaded.file}\n`);
      return;
    }
    loaded = loadChatPlanFile(sessionId, workspaceRoot);
  }
  if (!loaded.ok) {
    report({ ok: false, file: loaded.file, reason: loaded.reason }, `\n  \u26a0 The plan file no longer reads as a plan (${loaded.reason}). Nothing was run. Fix it with /plan edit: ${loaded.file}\n`);
    return;
  }
  const plan = loaded.plan;
  await input.refreshPlanContext?.();
  if (subcommand === "show") {
    report({ ok: true, file: loaded.file, plan }, `${renderChatPlanCard(plan)}  plan file: ${loaded.file}\n`);
    return;
  }
  if (!planJson) {
    writeOut(input.io, renderChatPlanCard(plan));
  }
  if (subcommand === "edit") {
    const approved = input.confirmPlanRun !== undefined ? await input.confirmPlanRun(plan, planJson).catch(() => false) : false;
    if (!approved) {
      report({ ok: true, file: loaded.file, ran: false }, `  Edited plan saved, not run: ${loaded.file}\n  Run it with /plan run.\n`);
      return;
    }
  } else if (planJson) {
    writeOut(input.io, `${JSON.stringify({ planFile: { action: subcommand, ok: true, file: loaded.file, plan } })}\n`);
  }
  await executeReviewedPlan(input, plan, planJson, workflow, {
    ...(subcommand === "retry" ? { retryStepIds: retryStepIds.length > 0 ? retryStepIds : plan.steps.filter((step) => plan.checkpoint?.steps.some((result) => result.id === step.id && result.status === "failed")).map((step) => step.id) } : {})
  });
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

function formatPlanMissingArgumentError(line: string, parsed: ParsedPlanCommand): string {
  const input = line.trim();
  const args = input.split(/\s+/).slice(1).join(" ");
  const valid = ["/plan <goal>", "/plan <goal> --json", "/plan <goal> --draft", "/plan edit", "/plan run", "/plan show", "/plan resume", "/plan retry [step]", "/plan adopt <session-id>"];
  const examples = ["/plan rename the retry budget across the chat module --json"];
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token: "/plan",
        reason: "missing-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail: "missing plan goal",
        valid,
        examples,
        next: {
          help: "/help plan",
          commandsJson: "/commands plan --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    "  Command not run: /plan missing plan goal.",
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${valid.join(" | ")}`,
    `  Try: ${examples[0]}`,
    "  Search: /help plan",
    ""
  ].join("\n");
}

function planWorkflowCockpit(input: PlanSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function workflowAwarePlanPrompt(goal: string, workflow: ChatWorkflowCockpitSummary | undefined): string {
  const base = chatPlanPrompt(goal);
  if (workflow === undefined) {
    return base;
  }
  return [
    base,
    "",
    "Current Omega workflow evidence:",
    `- ${formatWorkflowCockpitSummary(workflow)}`,
    "Use this evidence when choosing the plan shape. If it shows a dirty preflight blocker, include the inspection or repair work before claiming readiness."
  ].join("\n");
}

function planWorkflowLine(workflow: ChatWorkflowCockpitSummary): string {
  return `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}

/**
 * Whether one tool call in a plan step's turn succeeded. A command tool (`shell`, `terminal_exec`) returns its
 * result without throwing when the command exits non-zero, so `ok` alone is not success: a non-zero `exitCode`,
 * a timeout or a cancel counts as a failed call, as the runtime's own verify-before-finish check reads it.
 */
function planToolCallSucceeded(result: RunOutput["toolResults"][number]): boolean {
  if (!result.ok) return false;
  const content: unknown = result.content;
  if (content === null || typeof content !== "object" || Array.isArray(content)) return true;
  const record = content as Record<string, unknown>;
  if (Object.hasOwn(record, "timedOut") && record["timedOut"] === true) return false;
  if (Object.hasOwn(record, "cancelled") && record["cancelled"] === true) return false;
  if (Object.hasOwn(record, "exitCode") && typeof record["exitCode"] === "number" && record["exitCode"] !== 0) return false;
  return true;
}
