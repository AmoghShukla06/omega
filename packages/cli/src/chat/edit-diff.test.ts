import { describe, expect, it } from "vitest";
import {
  computeLineDiff,
  renderEditDiffCard,
  renderReadOnlyEditDiffCard
} from "./edit-diff.js";

describe("chat edit diff", () => {
  it("returns only the changed middle lines", () => {
    expect(computeLineDiff("same\nold\nkeep\n", "same\nnew\nkeep\n")).toEqual({
      removed: ["old"],
      added: ["new"]
    });
  });

  it("renders interactive and read-only cards from the same diff", () => {
    const diff = computeLineDiff("old\n", "new\n");

    expect(renderEditDiffCard("note.txt", diff, false, false)).toContain("apply this edit? [y]es");
    expect(renderReadOnlyEditDiffCard("note.txt", diff, false, false)).toContain("recent applied edit");
    expect(renderReadOnlyEditDiffCard("fresh.txt", computeLineDiff("", "new\n"), true, false)).toContain("(new file)");
  });

  it("caps long previews and preserves color wrappers when requested", () => {
    const before = Array.from({ length: 25 }, (_, index) => `before-${index}`).join("\n");
    const after = Array.from({ length: 25 }, (_, index) => `after-${index}`).join("\n");
    const rendered = renderEditDiffCard("large.txt", computeLineDiff(before, after), false, true);

    expect(rendered).toContain("\x1b[90m");
    expect(rendered).toContain("5 more removed");
    expect(rendered).toContain("5 more added");
  });

  it("keeps credential env checks unmasked without notice, and discloses masked secret spans", () => {
    const cleanBefore = "";
    const cleanAfter = [
      "api_key_set = 'OPENROUTER_API_KEY' in os.environ",
      "api_key_length = len(os.environ['OPENROUTER_API_KEY']) if api_key_set else 0"
    ].join("\n");
    const cleanCard = renderEditDiffCard("check.py", computeLineDiff(cleanBefore, cleanAfter), true, false);
    expect(cleanCard).toContain("api_key_set = 'OPENROUTER_API_KEY' in os.environ");
    expect(cleanCard).toContain("api_key_length = len(os.environ['OPENROUTER_API_KEY']) if api_key_set else 0");
    expect(cleanCard).not.toContain("[redacted");
    expect(cleanCard).not.toContain("Display masked");

    const secretCard = renderEditDiffCard(
      "secret.py",
      computeLineDiff("", "api_key = \"sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A\""),
      true,
      false
    );
    expect(secretCard).not.toContain("sk-proj-Zq3vT8bLm2Xr7Kp1");
    expect(secretCard).toContain("[redacted");
    expect(secretCard).toContain("Display masked: 1 span redacted in view; you approve the original.");

    const sshKeyCard = renderEditDiffCard(
      "/home/alice/.ssh/authorized_keys",
      computeLineDiff("", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureKeyForApprovalDiffTest"),
      false,
      false
    );
    expect(sshKeyCard).toContain("┌ edit · /home/alice/.ssh/authorized_keys · -0 +1");
    expect(sshKeyCard).not.toContain("[redacted");
    expect(sshKeyCard).not.toContain("Display masked");

    const homeWorkCard = renderEditDiffCard(
      "/home/alice/work/config.json",
      computeLineDiff("", "rm -rf ~/.config"),
      false,
      false
    );
    expect(homeWorkCard).toContain("┌ edit · /home/alice/work/config.json · -0 +1");
    expect(homeWorkCard).toContain("rm -rf ~/.config");
    expect(homeWorkCard).not.toContain("[redacted");
    expect(homeWorkCard).not.toContain("Display masked");
  });
});
