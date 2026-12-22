// The composer's place while the conversation cannot take a message (STUDIO-10X §6.4): one concern. Waiting for you
// points at the card above (the card holds the decision) and offers Stop where the running turn's Cancel was, so a turn
// that waits for you can end without a decision; that Stop has no key (⌘. stops only a running or paused turn:
// run/status.ts isRunStoppable). Paused is the pause bar: Continue (⌘↵, the one filled button) and Stop (⌘.); a bridged
// LangGraph static breakpoint (its run waits) reads as one, "Paused before X" or "Paused after X".
// Interrupted says why when the page can tell (your code reloaded, the worker exited, omega dev stopped:
// drift/interruption.ts), that every finished step is kept, and offers Continue (or, when a bridged agent was cut off
// while it waited on its own question, which Continue cannot answer, says so and offers Stop). A version that later turns did not
// continue says where the conversation goes on instead.

import type { ReactElement } from "react";
import { interruptedLead, type InterruptionCause } from "../drift/interruption.js";
import { Icon } from "../icons/icons.js";
import { useCancelKey } from "./useCancelKey.js";
import { useCallerRefusal } from "../connection/caller-may.js";

export type ComposerPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "running" }
  | { readonly kind: "waiting" }
  | { readonly kind: "paused"; readonly before: string | undefined;
      /** Paused after these nodes (they ran): a bridged LangGraph pause on the after side. */
      readonly after?: string;
      /** A bridged LangGraph static breakpoint: its Continue decides the pause, which a caller refused running cannot. */
      readonly bridged?: true }
  | { readonly kind: "interrupted"; readonly during: string | undefined; readonly cause: InterruptionCause | undefined;
      /** Cut off while a bridged agent waited on its own question: Continue would not answer it, so only Stop is offered. */
      readonly answerPending?: boolean }
  | { readonly kind: "elsewhere"; readonly note: string };

export interface ComposerBarProps {
  readonly agent: string;
  readonly phase: Exclude<ComposerPhase, { kind: "idle" } | { kind: "running" }>;
  readonly onCancel: () => void;
  readonly onContinue: () => void;
  /** Opens Edit state and fork from a paused turn when available. */
  readonly onEditStateAndFork?: (() => void) | undefined;
  readonly busy: boolean;
  readonly problem: string | undefined;
  /** Another control holds the conversation's one filled button (story/primary.ts): Continue is not filled then. */
  readonly secondary?: boolean;
}

export function ComposerBar({ agent, phase, onCancel, onContinue, onEditStateAndFork, busy, problem, secondary = false }: ComposerBarProps): ReactElement {
  const variant = secondary ? "secondary" : "primary";
  // A caller whose list refuses running cannot stop the waiting turn either: Stop is off with the reason as its title (the
  // decision card above says it as a line), and nothing asks him for the decision. A bridged pause's Continue and Stop are
  // off for him the same way.
  const refused = useCallerRefusal("run");
  const pauseRefused = phase.kind === "paused" && phase.bridged === true && refused !== null ? refused : null;
  // ⌘. is the pause bar's Stop, wherever the cursor is.
  useCancelKey(phase.kind === "paused" && pauseRefused === null, onCancel);
  return (
    <div className="composer composer-bar" data-testid="composer-bar" data-phase={phase.kind}>
      {phase.kind === "waiting" && (
        <>
          <p className="composer-bar-line"><Icon name="hand" size={16} className="tone-warning" /><span>{agent} is waiting for {refused === null ? "your decision" : "an answer"} above.</span></p>
          <div className="composer-foot">
            <button type="button" className="button" data-variant="secondary" onClick={refused === null ? onCancel : undefined} data-testid="run-stop"
              title={refused ?? "Stop this turn"} {...(refused === null ? {} : { "aria-disabled": true, "data-refused": "true" })}>Stop</button>
          </div>
        </>
      )}
      {phase.kind === "paused" && (
        <>
          <p className="composer-bar-line"><Icon name="pause" size={16} className="tone-warning" /><span>Paused{phase.before !== undefined ? <> before <strong>{phase.before}</strong></>
            : phase.after !== undefined ? <> after <strong>{phase.after}</strong></> : ""}</span></p>
          <div className="composer-foot">
            <button type="button" className="button" data-variant="secondary" onClick={pauseRefused === null ? onCancel : undefined} data-testid="run-stop"
              title={pauseRefused ?? "Stop this turn (⌘.)"} {...(pauseRefused === null ? {} : { "aria-disabled": true, "data-refused": "true" })}>Stop</button>
            {onEditStateAndFork !== undefined && (
              <button type="button" className="button" data-variant="secondary" onClick={pauseRefused === null ? onEditStateAndFork : undefined} data-testid="run-edit-state-fork" disabled={busy}
                title={pauseRefused ?? "Edit state and fork"} {...(pauseRefused === null ? {} : { "aria-disabled": true, "data-refused": "true" })}>Edit state and fork</button>
            )}
            <button type="button" className="button" data-variant={variant} onClick={pauseRefused === null ? onContinue : undefined} data-testid="run-action" aria-busy={busy} disabled={busy}
              title={pauseRefused ?? "Continue (⌘↵)"} {...(pauseRefused === null ? {} : { "aria-disabled": true, "data-refused": "true" })}>Continue</button>
          </div>
        </>
      )}
      {phase.kind === "interrupted" && (
        <>
          <p className="composer-bar-line">
            <Icon name="broken" size={16} className="tone-warning" />
            <span data-testid="interrupted-line" data-cause={phase.cause ?? ""}>
              {interruptedLead(phase.cause)} during {phase.during === undefined ? "this turn" : <strong>{phase.during}</strong>}. Every finished step is kept.
            </span>
          </p>
          {phase.answerPending === true ? (
            <>
              <p className="composer-bar-line quiet" data-testid="interrupted-answer-pending">
                {agent} was waiting for an answer to its question, and Continue cannot send one. Stop this turn to send a new message.
              </p>
              <div className="composer-foot">
                <button type="button" className="button" data-variant={variant} onClick={onCancel} data-testid="run-stop" title="Stop this turn">Stop</button>
              </div>
            </>
          ) : (
            <div className="composer-foot">
              <button type="button" className="button" data-variant={variant} onClick={onContinue} data-testid="run-action" aria-busy={busy} disabled={busy} title="Continue (⌘↵)">Continue</button>
            </div>
          )}
        </>
      )}
      {phase.kind === "elsewhere" && <p className="composer-bar-line quiet" data-testid="composer-elsewhere">{phase.note}</p>}
      {problem !== undefined && <p className="form-problem" role="alert" data-testid="run-problem">{problem}</p>}
    </div>
  );
}
