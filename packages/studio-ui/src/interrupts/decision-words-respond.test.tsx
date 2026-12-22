// a respond decision (declined with an instruction) reads in words everywhere a decision is shown, and its
// folded card line takes the reject tone and icon.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt, StudioInterruptResolution, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { decisionWords } from "../story/step-rows.js";
import { DecisionCard, decidedWords, elsewhereWords } from "./DecisionCard.js";
import { decidedLine } from "./decision-words.js";

const resolution: StudioInterruptResolution = {
  decision: "respond", reason: null, answer: null, response: "Use the blue-green script instead.", actor: "local",
  resolvedAt: "2026-10-17T10:00:04.000Z", receiptId: "rc"
} as StudioInterruptResolution;

const interrupt: StudioInterrupt = {
  id: "i1", runId: "r", threadId: "t", entryId: "support", workflowId: "support", kind: "tool", nodeId: "reply", label: "deploy", key: "c1",
  checkpointId: "cp", reason: "destructive", input: { env: "prod" }, answerSchema: null, breakpoint: null,
  tool: { toolName: "deploy", callId: "c1", inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject", "respond"],
  status: "resolved", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:04.000Z", expiresAt: null, resolution
} as StudioInterrupt;

describe("respond decision words", () => {
  it("says Declined with an instruction in the decided line, the other-window line and the step row", () => {
    expect(decidedWords(interrupt, resolution).startsWith("Declined with an instruction by you · deploy · ")).toBe(true);
    expect(elsewhereWords(resolution)).toBe("Decided by you in another window: Declined with an instruction");
    expect(decidedLine(resolution).endsWith(": Declined with an instruction")).toBe(true);
    expect(decisionWords("respond", resolution.actor)).toBe("Declined with an instruction by you");
  });

  it("folds a resolved respond to one line with the reject tone and icon", () => {
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const html = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <DecisionCard interrupt={interrupt} asker="Deploy" view={{ steps: [] } as unknown as StudioRunView} title={(nodeId) => nodeId}
          onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} blockedFile={undefined} />
      </ConnectionProvider>
    );
    expect(html).toContain('data-decision="respond"');
    expect(html).toContain("tone-error");
    expect(html).not.toContain("tone-success");
    expect(html).toContain("Declined with an instruction by you");
  });
});
