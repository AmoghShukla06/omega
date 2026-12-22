// a failed turn's Retry this step is drawn off while its dry-run plan is read; a control drawn off on screen says
// why in its title (the calm checks' rule: a disabled control with an empty title is a teaser). The words are the plan
// line's own, so the button and the line under it say the same thing.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { FailureCard } from "./FailureCard.js";

const fixture = vi.hoisted(() => {
  const api = { previewFork: () => new Promise(() => undefined), fork: () => new Promise(() => undefined) };
  return { connection: { call: <T,>(request: (client: typeof api) => T): T => request(api) } };
});

vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: fixture.connection }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));

const VIEW = {
  entryId: "checkout", status: "failed", steps: [],
  checkpoints: [{ id: "before-charge", phase: "after_superstep", nextNodeIds: ["charge"], completedNodeIds: ["input"] }]
} as unknown as StudioRunView;

function card(primary: boolean): string {
  return renderToStaticMarkup(
    <FailureCard runId="run-declined" view={VIEW} agent="Checkout" title={(id) => id} canRetry primary={primary} onRetried={() => undefined}
      failed={{ nodeId: "charge", nodeKind: "tool", error: "Card declined by the fixture bank (declineCard is true).", attempts: 2, declared: 2, step: 1, input: undefined, durationMs: 100 }} />
  );
}

/** The Retry button's opening tag. */
const retryButton = (markup: string) => /<button[^>]*data-testid="retry-step"[^>]*>/.exec(markup)?.[0] ?? "";

describe("Retry this step while its plan is read", () => {
  it.each([true, false])("is drawn off and says why in its title, in the plan line's words (primary=%s)", (primary) => {
    const markup = card(primary);
    const button = retryButton(markup);
    expect(button).not.toBe("");
    expect(button).toContain("disabled");
    expect(markup).toContain("Working out what a retry runs…");
    expect(button).toContain('title="Working out what a retry runs…"');
  });
});
