// round 7 (verifier): a run a person's reject of its approval stopped has its approval step failed with
// `approval_rejected` metadata. The Map card says "Rejected", but the screen-reader outline and the fallback Map list
// said "Failed" for the same step. Both read the step's word from the same overlay the card does (its statuses and its
// card facts), so they say "Rejected" too, and so does the outline's polite announcement. A step that failed for any
// other reason still says "Failed". Deterministic fixtures only: no server and no model.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Outline, statusAnnouncement } from "./Outline.js";
import { MapList } from "./map-problem.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { runFromView } from "../run/run-model.js";

const graph = graphDoc([gnode("input", "input"), gnode("hold", "approval", { label: "Hold" })], [gedge("input", "hold")]);
const overlayFor = (metadata: Record<string, unknown>, error: string) => mapOverlay({
  graph, selection: { step: undefined, nodeId: undefined },
  run: runFromView(runView("failed", [step("input", "input", 0, "test"), step("hold", "approval", 1, null, { status: "failed", error, metadata })],
    [checkpoint(0, ["input"], ["input-hold"], ["hold"])]))
});
const rejected = overlayFor({ failure: "approval_rejected", approvalId: "hold" }, "Approval hold was rejected");
const broken = overlayFor({}, "The approval store was unreachable");
const noop = () => undefined;

describe("a rejected approval in the Map's words outside the card", () => {
  it("reads Rejected in the screen-reader outline, as the card does", () => {
    expect(rejected.cards?.get("hold")?.rejected).toBe(true);
    const markup = renderToStaticMarkup(createElement(Outline, { graph, statuses: rejected.statuses, cards: rejected.cards, onSelectNode: noop }));
    expect(markup).toContain("hold, approval, Rejected");
    expect(markup).not.toContain("Failed");
  });

  it("reads Rejected in the fallback list", () => {
    const list = renderToStaticMarkup(createElement(MapList, { graph, statuses: rejected.statuses, cards: rejected.cards, onSelectNode: noop }));
    expect(list).toContain('<span class="map-list-status">Rejected</span>');
    expect(list).not.toContain("Failed");
  });

  it("announces the step as rejected", () => {
    expect(statusAnnouncement({ input: "done", hold: "waiting" }, rejected.statuses!, rejected.cards)).toBe("hold rejected");
  });

  it("still reads Failed for an approval step that failed for another reason", () => {
    expect(broken.cards?.get("hold")?.rejected).toBeUndefined();
    expect(renderToStaticMarkup(createElement(Outline, { graph, statuses: broken.statuses, cards: broken.cards, onSelectNode: noop })))
      .toContain("hold, approval, Failed");
    expect(renderToStaticMarkup(createElement(MapList, { graph, statuses: broken.statuses, cards: broken.cards, onSelectNode: noop })))
      .toContain('<span class="map-list-status">Failed</span>');
  });
});
