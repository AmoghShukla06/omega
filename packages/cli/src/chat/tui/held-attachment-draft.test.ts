import { describe, expect, it } from "vitest";
import { heldAttachmentDraftAction } from "./held-attachment-draft.js";

describe("a message held by a failed image attachment", () => {
  it("goes back into an empty composer for a retry", () => {
    expect(heldAttachmentDraftAction({ operator: true, composerHasText: false })).toBe("restore");
  });

  it("never overwrites text typed while the turn was loading", () => {
    expect(heldAttachmentDraftAction({ operator: true, composerHasText: true })).toBe("remember");
  });

  it("leaves a scheduled or goal turn's prompt out of the composer", () => {
    expect(heldAttachmentDraftAction({ operator: false, composerHasText: false })).toBe("ignore");
    expect(heldAttachmentDraftAction({ operator: false, composerHasText: true })).toBe("ignore");
  });
});
