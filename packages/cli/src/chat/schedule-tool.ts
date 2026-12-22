/**
 * Phase V.4 — an AGENT-callable schedule tool. Unlike `/schedule` (a human-only slash), this lets the MODEL set
 * up a future turn, so it MUST be governed: the tool is annotated `readOnly:false` + `risk:"high"` so the chat
 * approval gate prompts BEFORE it runs (the agent cannot silently schedule unattended work). The task it creates
 * still fires as a normal turn that inherits the session permission posture — so any tool that turn calls is also
 * gated. Double-gated by construction.
 *
 * The actual scheduling is delegated to an injected `schedule(spec)` (the live controller's SchedulerService), so
 * this module stays pure + unit-testable.
 */
import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import { parseScheduleCommand, type ScheduledTask, type ScheduledWorkflowTarget, type ScheduleTrigger } from "./scheduler.js";

export interface ScheduleToolInput {
  /** A trigger spec, same grammar as `/schedule` minus the leading verb's prompt: e.g. "in 5m", "every 1h",
   *  "at 2026-06-26T10:00", "when-file ./out.json", "when npm test then", "when-url https://x", "on-event deploy". */
  readonly when: string;
  /** The prompt to run when it fires. */
  readonly prompt: string;
}

/**
 * Build the agent-callable `schedule_task` tool. `schedule` performs the real, governed write — for a
 * command monitor it inspects the command and may ask the operator (`schedule-monitor-admission.ts`),
 * so it may be async; a refusal it throws becomes the tool's error. `now` is injectable.
 */
export function createScheduleTaskTool(
  schedule: (spec: { readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }) => ScheduledTask | Promise<ScheduledTask>,
  now: () => number = () => Date.now()
): ToolDefinition {
  return {
    name: "schedule_task",
    description:
      "Schedule a prompt to run later, on a recurring cadence, on a condition, or on an event. `when` accepts: " +
      "`in <dur>`, `every <dur>`, `at <iso>`, `when-file <path>`, `when <cmd> then`, `when-url <url>`, or " +
      "`on-event <name>`. Requires user approval (it sets up a future autonomous turn).",
    inputSchema: {
      type: "object",
      properties: {
        when: { type: "string", description: "trigger spec, e.g. 'in 5m' | 'every 1h' | 'at <iso>' | 'when-file <path>' | 'when-url <url>' | 'on-event <name>'" },
        prompt: { type: "string", description: "the prompt to run when it fires; use `workflow /name [input]` to run a saved workflow" }
      },
      required: ["when", "prompt"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("schedule_task", { // Omega's own tool; never read-only
      // Governed: model-callable + creates future autonomy → high risk so the approval gate prompts first.
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: { mode: "on-risk", reason: "Schedules a future autonomous turn." }
    }),
    async execute(input) {
      if (insideBackgroundLane()) {
        return {
          ok: false,
          reason: "inside_background_lane",
          error: "schedule_task is refused inside a background lane: scheduled prompts run as foreground turns."
        };
      }
      const { when, prompt } = input as unknown as ScheduleToolInput;
      const whenText = typeof when === "string" ? when.trim() : "";
      const promptText = typeof prompt === "string" ? prompt.trim() : "";
      if (whenText.length === 0 || promptText.length === 0) {
        return { ok: false, error: "schedule_task needs both `when` and `prompt`." };
      }
      const argv = [...whenText.split(/\s+/), ...promptText.split(/\s+/)];
      const cmd = parseScheduleCommand(argv, now());
      if (cmd.kind !== "create") {
        return { ok: false, error: cmd.kind === "error" ? cmd.message : `"${whenText}" is not a schedulable trigger.` };
      }
      let task: ScheduledTask;
      try {
        task = await schedule({ prompt: cmd.prompt, ...(cmd.workflow !== undefined ? { workflow: cmd.workflow } : {}), trigger: cmd.trigger });
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      return { ok: true, content: { scheduled: task.id, status: task.status, prompt: task.prompt } };
    }
  };
}
