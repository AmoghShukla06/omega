// The approval card's "Rule declared but not enforced" items. Information only: Approve and Reject do not
// act on them. The raw result stays behind a collapsed "Show details".
import type { ReactElement } from "react";
import { GUARDRAIL_DOCS_LABEL, GUARDRAIL_DOCS_URL, type UnenforcedGuardrail } from "./unenforced-guardrails.js";

export function UnenforcedGuardrailNotes({ rules }: { readonly rules: readonly UnenforcedGuardrail[] }): ReactElement | null {
  if (rules.length === 0) return null;
  return (
    <>
      {rules.map((rule, index) => (
        <div key={`${rule.id}-${index}`} className="decision-approving" data-testid="decision-guardrail-unenforced">
          <span className="field-label">Rule declared but not enforced: {rule.id}</span>
          {rule.reason !== "" && <p className="quiet" data-testid="decision-guardrail-reason">{rule.reason}</p>}
          <p className="quiet">
            This is a note about the agent's setup, not part of what you decide.{" "}
            <a href={GUARDRAIL_DOCS_URL} target="_blank" rel="noopener noreferrer">{GUARDRAIL_DOCS_LABEL}</a>
          </p>
          <details data-testid="decision-guardrail-details">
            <summary>Show details</summary>
            <pre>{JSON.stringify(rule.raw, null, 2)}</pre>
          </details>
        </div>
      ))}
    </>
  );
}
