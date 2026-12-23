/**
 * Why `omega society run` got no answer: when no member finished because the model calls failed, the report names the
 * cause (the host that was not reached, or the provider's own message) and its fix, not only that the run failed.
 */
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@omega/core";
import { maskForDisplay } from "../display-cut.js";
import { wrapModelCalls } from "./model-call-wrapper.js";

/** A run's model, and the errors its members' calls ended with. */
export interface WatchedSocietyModel {
  readonly provider: ModelProvider;
  /**
   * The error a member's work ended with: the latest one that was not followed by an answer to the same member. A
   * failed call of the planner or the roles step is not one, and neither is a call the run stopped.
   */
  memberFailure(): { readonly error: unknown } | undefined;
}

/** `inner`, unchanged for its callers, with the error each member's last finished call failed with. */
export function watchSocietyModel(inner: ModelProvider): WatchedSocietyModel {
  const failures = new Map<string, { readonly error: unknown }>();
  const answered = (request: ModelRequest): void => {
    failures.delete(memberOfCall(request) ?? "");
  };
  const failed = (error: unknown, request: ModelRequest): void => {
    const member = memberOfCall(request);
    if (member === undefined || request.signal?.aborted === true) return;
    failures.delete(member); // set again, so the latest failure is the last entry
    failures.set(member, { error });
  };
  const generate: ModelProvider["generate"] = async (request) => {
    try {
      const response = await inner.generate(request);
      answered(request);
      return response;
    } catch (error) {
      failed(error, request);
      throw error;
    }
  };
  const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    try {
      for await (const event of inner.stream!(request)) {
        if (event.kind === "model.stream.completed") answered(request);
        yield event;
      }
    } catch (error) {
      failed(error, request);
      throw error;
    }
  };
  return {
    provider: wrapModelCalls(inner, { generate, stream }),
    memberFailure: () => [...failures.values()].at(-1),
  };
}

/**
 * The member a call was made for, or undefined for the run's own steps (roles, planning, merge). Core names a model
 * member's agent `worker-<id>`; the CLI's member runners (elastic, member copies) put `society` in the metadata.
 */
function memberOfCall(request: ModelRequest): string | undefined {
  const name = request.agent?.name ?? "";
  if (name.startsWith("worker-")) return name;
  const { society, unitId, memberId } = request.metadata ?? {};
  if (typeof society !== "string") return undefined;
  // The elastic split's "whole" unit is its first seat (elastic-turn.ts), so it is the same member as "u0".
  return `${society}:${String(unitId === "whole" ? "u0" : (unitId ?? memberId ?? ""))}`;
}

/** One line: what a failed model call ran into, and the fix. `spec` is the run's `--model`; `model` the model's name. */
export async function societyModelFailureText(
  error: unknown,
  run: {
    readonly spec: string | undefined;
    readonly model: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<string> {
  const [{ buildOneShotTurnFailure }, { modelNetworkErrorSentence }] = await Promise.all([
    import("../chat/one-shot-turn-failure.js"),
    import("../model-network-error.js"),
  ]);
  const unreachable = modelNetworkErrorSentence(error, run.env);
  if (unreachable !== undefined) return maskForDisplay(unreachable);
  const backend = run.spec?.split(":")[0]?.trim();
  const failure = buildOneShotTurnFailure({
    message: messageWithCause(error),
    model: run.model,
    ...(backend !== undefined && backend !== "" ? { backend } : {}),
  });
  return maskForDisplay(`${failure.cause.detail.replace(/[.\s]+$/u, "")}. ${failure.fix}`);
}

/** The error's message, with the reason Node keeps on the cause of a bare "fetch failed". */
function messageWithCause(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message === "fetch failed" && error.cause instanceof Error
    ? `${error.message}: ${error.cause.message}`
    : error.message;
}
