// The one quiet run line under a turn (STUDIO-10X §6.4 item 6): the status as icon, word and colour, then the numbers
// the server derived for the run, one " · " apart. On the turn that says the page's status (page-status.ts: the run the
// page follows, once it is read), the status is `run-status` (the page's one status, its word alone, that tests and
// other views read); on every other turn it is `turn-status`. A Chat reply shows the same line (ReplyRunLine), read from the
// same run totals, so a turn reads alike in both views.

import { lazy, Suspense, useState, type ReactElement, type ReactNode } from "react";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { ModelPrice } from "../calls/ModelPrice.js";
import { runStatusLook, type RunPhase } from "../run/status.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { useShownTotals } from "../app/useShownTotals.js";
import { ECHO_NOTICE_TEXT, ECHO_RUN_COST_TEXT } from "./echo-model.js";
import { runLine, type RunLine } from "./run-line.js";

const LazySwitchModelSheet = lazy(() => import("../add-model/SwitchModelSheet.js").then((found) => ({ default: found.SwitchModelSheet })));

// The part class for the optional chips, so the line keeps one written class per part kind.
const RUN_LINE_PART = "run-line-part";

/** A Chat reply's meta line: a Graph turn's run line for the same run (its status, time, calls, cost and assistant). */
// A reply that did not succeed already says its status above the line (chat-reply-status), so its line leaves it out.
export function ReplyRunLine({ runId, status, setting, entryId, threadId }: { readonly runId: string; readonly status: RunPhase; readonly setting: string | undefined; readonly entryId?: string | undefined; readonly threadId?: string | undefined }): ReactElement {
  return useOptionalConnection() === undefined ? <RunLineView line={runLine({ status, totals: undefined })} selected={false} setting={setting} entryId={entryId} threadId={threadId} noStatus={status !== "succeeded"} />
    : <ReadReplyRunLine runId={runId} status={status} setting={setting} entryId={entryId} threadId={threadId} />;
}

function ReadReplyRunLine({ runId, status, setting, entryId, threadId }: { readonly runId: string; readonly status: RunPhase; readonly setting: string | undefined; readonly entryId?: string | undefined; readonly threadId?: string | undefined }): ReactElement {
  return <RunLineView line={runLine({ status, totals: useShownTotals(runId, status) })} selected={false} setting={setting} entryId={entryId} threadId={threadId} noStatus={status !== "succeeded"} />;
}

export interface SubagentModelFailure {
  readonly model: string;
  readonly registration: "child-app" | "tool-providers";
}

export function RunLineView({ line, selected, setting, subagentModel, subagentFailure, defaults, noStatus = false, entryId, threadId }: {
  readonly line: RunLine; readonly selected: boolean;
  /** The assistant the turn ran with ("refund-first v2", or the graph's own assistant), when the server named one (calm rule 11: every run line repeats it). */
  readonly setting?: string | undefined;
  /** The effective model selected for this turn's agent tools, if it can be resolved. */
  readonly subagentModel?: StudioRunView["subagentModel"] | undefined;
  /** The missing child provider recorded on the failed step. */
  readonly subagentFailure?: SubagentModelFailure | undefined;
  /** The provider defaults chip (DefaultsChip), last on the line; the row it opens wraps under it. */
  readonly defaults?: ReactNode;
  /** Leave the status word out (it is said next to the line already). */
  readonly noStatus?: boolean;
  /** The entry and thread shown, so an echo-model notice can offer a one-click switch to a real model. */
  readonly entryId?: string | undefined;
  readonly threadId?: string | undefined;
}): ReactElement {
  const connection = useOptionalConnection();
  const [switchingModel, setSwitchingModel] = useState(false);
  const look = runStatusLook(line.status);
  const writing = line.status === "running" || line.status === "starting";
  const unpriced = line.unpricedModels?.[0];
  const subagents = subagentModel !== undefined && Object.hasOwn(subagentModel, "effective") ? subagentModel.effective : undefined;
  const subagentLabel = subagents ?? (subagentFailure !== undefined ? subagentModel?.policy.mode : undefined);
  const registrationHint = subagentFailure === undefined ? undefined
    : `Register ${subagentFailure.model === subagents ? "the model" : subagentFailure.model} ${
      subagentFailure.registration === "child-app" ? "on the child app" : "in createAgentTool options.providers"}.`;
  return (
    <>
    <div className="run-line" data-testid="run-line" data-status={line.status}>
      {!noStatus && <span className={`run-line-status tone-${look.tone}`} data-testid={selected ? "run-status" : "turn-status"} data-status={line.status}
        role={selected ? "status" : undefined}>
        {writing ? <span className="run-line-dot" aria-hidden="true" /> : look.icon !== "none" && <Icon name={look.icon} size={14} />}
        <span>{line.word}</span>
      </span>}
      {line.parts.map((part, index) => {
        const cost = line.costHint !== undefined && (part.startsWith("$") || part.startsWith("cost:") || part === ECHO_RUN_COST_TEXT);
        return (
          <span key={index} className="run-line-part" data-part={index} {...(cost ? { title: line.costHint, "data-testid": "run-line-cost" } : {})}>
            {part}
          </span>
        );
      })}
      {subagentLabel !== undefined && <span className={RUN_LINE_PART} data-testid="run-subagent-model">subagents: {subagentLabel}{registrationHint === undefined ? "" : ` (${subagents === undefined ? "" : "chosen; "}child run failed: ${registrationHint})`}</span>}
      {/* Past tense only once the turn ends (not while it waits to start or runs), as Chat says it. */}
      {setting !== undefined && !writing && line.status !== "queued" && <span className="run-line-part" data-testid="run-preset">Ran with {setting}</span>}
      {defaults}
    </div>
    {line.echo === true && (
      <p className="echo-notice quiet" data-testid="echo-model-notice">
        <span>{ECHO_NOTICE_TEXT}</span>
        {connection !== undefined && (
          <>
            {" "}
            <button type="button" className="link-button" data-testid="echo-switch-model" onClick={() => setSwitchingModel(true)}>
              Switch to a real model
            </button>
          </>
        )}
      </p>
    )}
    {switchingModel && connection !== undefined && (
      <Suspense fallback={null}>
        <LazySwitchModelSheet entryId={entryId} threadId={threadId} close={() => setSwitchingModel(false)} />
      </Suspense>
    )}
    {unpriced !== undefined && <ModelPrice model={unpriced} unpriced refresh={undefined} />}
    </>
  );
}
