// Omnio function tools that steer Omega runs executing in this process, through `steerRun` from @omega/core. A steer
// lands at the run's next tool boundary, which can be long after Omnio's tool call. So `steer_omega_run` answers at
// once that the steer is queued, and the outcome arrives later as a `system` event, as Soniox's tools guide
// recommends for long work (https://docs.soniox.com/omnio/tools#delegating-to-another-agent).
import { isRunSteerable, steerRun } from "@omega/core";
import type { RunSteerOutcome, TraceEvent, TraceSink } from "@omega/core";

import type { OmegaSonioxOmnioFunctionTool } from "./session.js";

/** A run executing in this process that can take a steer. */
export interface OmegaSteerableRun {
  readonly runId: string;
  readonly agentId: string;
  readonly agentName?: string;
}

/** A trace sink that keeps the runs between `run.started` and `run.finished` or `run.failed`. */
export interface OmegaRunTracker extends TraceSink {
  /** The tracked runs that can take a steer now, oldest first. */
  runs(): readonly OmegaSteerableRun[];
}

/** Tracks runs from the app's trace. Every event is passed on to `forward` when given. */
export function createOmegaRunTracker(forward?: TraceSink): OmegaRunTracker {
  const started = new Map<string, OmegaSteerableRun>();
  return {
    record(event: TraceEvent) {
      if (event.kind === "run.started") {
        const agentName = event.data.agentName;
        started.set(event.runId, {
          runId: event.runId,
          agentId: String(Object.hasOwn(event.data, "agentId") ? event.data.agentId : ""),
          ...(typeof agentName === "string" ? { agentName } : {}),
        });
      } else if (event.kind === "run.finished" || event.kind === "run.failed") {
        started.delete(event.runId);
      }
      return forward?.record(event);
    },
    runs: () => [...started.values()].filter((run) => isRunSteerable(run.runId)),
  };
}

/** What `createOmegaSonioxOmnioSteeringTools` takes. */
export interface OmegaSonioxOmnioSteeringToolsOptions {
  /** The runs Omnio may steer, for example `tracker.runs`. */
  readonly runs: () => readonly OmegaSteerableRun[];
  /** The sender label the run's model reads, as `[steer from <from>]`. Default `user via Soniox Omnio`. */
  readonly from?: string;
}

const describeOutcome = (outcome: RunSteerOutcome): string => {
  switch (outcome.status) {
    case "delivered":
      return `Omega steer delivered: run ${outcome.runId} (${outcome.agentName}) read the message before model step ${outcome.step}${outcome.afterTool !== undefined ? `, after tool ${outcome.afterTool}` : ""}.`;
    case "not_delivered":
      return `Omega steer not delivered: run ${outcome.runId} (${outcome.agentName}) finished before it reached another tool step.`;
    case "not_running":
      return `Omega steer not delivered: run ${outcome.runId} is not running.`;
  }
};

const runJson = (run: OmegaSteerableRun) => ({
  run_id: run.runId,
  agent_id: run.agentId,
  ...(run.agentName !== undefined ? { agent_name: run.agentName } : {}),
});

/**
 * Two function tools: `list_omega_runs` lists the runs that can take a steer, and `steer_omega_run` queues a message
 * for one of them. The interaction needs `system_events_enabled: true` to hear the outcome.
 */
export function createOmegaSonioxOmnioSteeringTools(
  options: OmegaSonioxOmnioSteeringToolsOptions,
): readonly OmegaSonioxOmnioFunctionTool[] {
  const from = options.from ?? "user via Soniox Omnio";
  return [
    {
      name: "list_omega_runs",
      description: "List the Omega agent runs that are working now and can take a new instruction.",
      parameters: { type: "object", properties: {} },
      run: () => JSON.stringify({ runs: options.runs().map(runJson) }),
    },
    {
      name: "steer_omega_run",
      description:
        "Give a running Omega agent a new instruction from the user, for example a change of focus or a constraint. " +
        "The agent reads it at its next step, not instantly. Omit run_id when only one run is working.",
      parameters: {
        type: "object",
        properties: {
          message: {
            type: "string",
            description: "The instruction, in the user's words, for the agent.",
          },
          run_id: { type: "string", description: "The run to steer, from list_omega_runs." },
        },
        required: ["message"],
      },
      run: (args, context) => {
        const message = typeof args.message === "string" ? args.message.trim() : "";
        if (message === "") throw new Error("message is empty.");
        const runs = options.runs();
        const runId =
          typeof args.run_id === "string" && args.run_id !== "" ? args.run_id : undefined;
        const target =
          runId !== undefined
            ? runs.find((run) => run.runId === runId)
            : runs.length === 1
              ? runs[0]
              : undefined;
        if (target === undefined) {
          throw new Error(
            runId !== undefined
              ? `Run ${runId} is not working now. Working runs: ${JSON.stringify(runs.map(runJson))}.`
              : `Name the run: ${runs.length} runs are working: ${JSON.stringify(runs.map(runJson))}.`,
          );
        }
        void steerRun(target.runId, { message, from }).then((outcome) => {
          context.session.sendEvent({ source: "system", content: describeOutcome(outcome) });
        });
        return JSON.stringify({
          status: "queued",
          ...runJson(target),
          note: "The agent reads the instruction at its next step. The outcome follows as a system event.",
        });
      },
    },
  ];
}
