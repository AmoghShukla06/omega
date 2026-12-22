import { useState, type ReactElement } from "react";
import type { StudioSocietyFold, StudioSocietyMemberFold } from "@omega/studio-protocol/client";

export type SocietyReviewVerdict = "failed" | "unverified" | "verified";
export type SocietyReviewDecision = "pending" | "accepted" | "rejected";

export interface SocietyReviewQueueEntry {
  readonly id: string;
  readonly memberId: string;
  readonly verdict: SocietyReviewVerdict;
  readonly decision: SocietyReviewDecision;
  readonly rollup: string;
  readonly diff: readonly string[];
}

const ORDER: Readonly<Record<SocietyReviewVerdict, number>> = {
  failed: 0,
  unverified: 1,
  verified: 2,
};

function verdictForMember(
  fold: StudioSocietyFold,
  member: StudioSocietyMemberFold,
): SocietyReviewVerdict {
  if (member.tasks.failed > 0) return "failed";
  const nodes = member.roles
    .map((role) => fold.nodes.find((node) => node.nodeId === role.nodeId))
    .filter((node): node is NonNullable<typeof node> => node !== undefined);
  if (nodes.some((node) => node.verified === false)) return "unverified";
  if (nodes.some((node) => node.verified === true)) return "verified";
  return "unverified";
}

/** Derives the same failed → unverified → verified ordering from replayable Studio frames. */
export function societyReviewQueueFromFold(
  fold: StudioSocietyFold,
): readonly SocietyReviewQueueEntry[] {
  return fold.members
    .map((member, index) => ({
      entry: {
        id: member.memberId,
        memberId: member.memberId,
        verdict: verdictForMember(fold, member),
        decision: "pending" as const,
        rollup: member.messages.at(-1)?.text ?? "No rollup recorded.",
        diff: [],
      },
      index,
    }))
    .sort((a, b) => ORDER[a.entry.verdict] - ORDER[b.entry.verdict] || a.index - b.index)
    .map(({ entry }) => entry);
}

export interface SocietyReviewQueueProps {
  readonly fold: StudioSocietyFold;
  readonly onAccept?: ((entry: SocietyReviewQueueEntry) => void) | undefined;
  readonly onReject?: ((entry: SocietyReviewQueueEntry) => void) | undefined;
  readonly onBulkAcceptVerified?:
    | ((entries: readonly SocietyReviewQueueEntry[]) => void)
    | undefined;
}

/** How many rows the rail shows; the rest are counted, so a 5,000-member swarm does not render 5,000 rows. */
export const SOCIETY_REVIEW_QUEUE_ROWS = 40;

/**
 * The Studio post-run review rail. It never offers bulk acceptance for failed or unverified rows. Accept, Reject and
 * Accept verified appear only with a handler that acts on them: without one the rail is read-only.
 */
export function SocietyReviewQueue({
  fold,
  onAccept,
  onReject,
  onBulkAcceptVerified,
}: SocietyReviewQueueProps): ReactElement | null {
  if (!fold.ended) return null;
  const entries = societyReviewQueueFromFold(fold);
  return (
    <ReviewQueueBody
      entries={entries}
      onAccept={onAccept}
      onReject={onReject}
      onBulkAcceptVerified={onBulkAcceptVerified}
    />
  );
}

interface ReviewQueueBodyProps {
  readonly entries: readonly SocietyReviewQueueEntry[];
  readonly onAccept?: ((entry: SocietyReviewQueueEntry) => void) | undefined;
  readonly onReject?: ((entry: SocietyReviewQueueEntry) => void) | undefined;
  readonly onBulkAcceptVerified?:
    | ((entries: readonly SocietyReviewQueueEntry[]) => void)
    | undefined;
}

function ReviewQueueBody({
  entries,
  onAccept,
  onReject,
  onBulkAcceptVerified,
}: ReviewQueueBodyProps): ReactElement {
  const [decisions, setDecisions] = useState<ReadonlyMap<string, SocietyReviewDecision>>(new Map());
  const decide = (
    entry: SocietyReviewQueueEntry,
    decision: Exclude<SocietyReviewDecision, "pending">,
  ): void => {
    if (decisions.get(entry.id) !== undefined) return;
    setDecisions(new Map(decisions).set(entry.id, decision));
    if (decision === "accepted") onAccept?.(entry);
    else onReject?.(entry);
  };
  const verified = entries.filter(
    (entry) => entry.verdict === "verified" && decisions.get(entry.id) === undefined,
  );
  const bulk = (): void => {
    if (verified.length === 0) return;
    const next = new Map(decisions);
    for (const entry of verified) next.set(entry.id, "accepted");
    setDecisions(next);
    onBulkAcceptVerified?.(verified);
  };
  const accepted = [...decisions.values()].filter((decision) => decision === "accepted").length;
  const decides = onAccept !== undefined || onReject !== undefined;
  const shown = entries.slice(0, SOCIETY_REVIEW_QUEUE_ROWS);
  return (
    <section
      className="society-review"
      data-testid="society-review-queue"
      aria-label="Review queue"
    >
      <div className="society-review-heading">
        <h2>Review queue</h2>
        <span>{`${entries.length} result${entries.length === 1 ? "" : "s"}${decides ? ` · ${accepted} accepted` : ""}`}</span>
        {onBulkAcceptVerified !== undefined && (
          <button type="button" onClick={bulk} disabled={verified.length === 0}>
            Accept verified
          </button>
        )}
      </div>
      {entries.length === 0 ? (
        <p className="muted">No member results need review.</p>
      ) : (
        <ol>
          {shown.map((entry) => {
            const decision = decisions.get(entry.id) ?? entry.decision;
            return (
              <li
                key={entry.id}
                data-testid="society-review-entry"
                data-member-id={entry.memberId}
                data-verdict={entry.verdict}
                data-decision={decision}
              >
                <strong>{entry.memberId}</strong>
                <span className={`society-review-verdict society-review-${entry.verdict}`}>
                  {entry.verdict}
                </span>
                <span>{entry.rollup}</span>
                <span>
                  {entry.diff.length === 0 ? "no member-copy diff" : entry.diff.join(", ")}
                </span>
                {onAccept !== undefined && (
                  <button
                    type="button"
                    onClick={() => decide(entry, "accepted")}
                    disabled={decision !== "pending"}
                  >
                    Accept
                  </button>
                )}
                {onReject !== undefined && (
                  <button
                    type="button"
                    onClick={() => decide(entry, "rejected")}
                    disabled={decision !== "pending"}
                  >
                    Reject
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {entries.length > shown.length && (
        <p
          className="muted"
          data-testid="society-review-more"
        >{`+${entries.length - shown.length} more`}</p>
      )}
    </section>
  );
}
