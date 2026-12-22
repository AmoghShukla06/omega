// S7: the Studio capture-off docs name the same labels as the UI, not the API placeholder for an edited value.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIMIT_CAPTURE } from "./receipt-content.js";
import { EDITED_VALUE_WITHHELD, INSTRUCTION_WITHHELD, WHY_HIDDEN, captureOffLead } from "./withheld-labels.js";

const readDoc = (file: string) => readFileSync(fileURLToPath(new URL(`../../../../docs/public-docs/${file}`, import.meta.url)), "utf8");
const dev = readDoc("reference/cli/dev.md").split(/^## /m)
  .find((section) => section.split(/\r?\n/, 1)[0] === "Studio content capture off") ?? "";
const approvals = readDoc("components/approvals-and-hitl.md");

describe("S7: shared capture-off labels in the docs", () => {
  it.each([
    { page: "dev.md (Studio content capture off)", body: dev },
    { page: "approvals-and-hitl.md", body: approvals }
  ])("names the Studio labels verbatim in $page", ({ body }) => {
    for (const label of [EDITED_VALUE_WITHHELD, INSTRUCTION_WITHHELD, WHY_HIDDEN]) expect(body).toContain(label);
    expect(body).not.toMatch(/edited values? display as .reviewer note withheld/i);
  });

  it("documents the chat instruction heading and the drawer lead in the dev.md section", () => {
    expect(dev).toContain("INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off)");
    expect(dev).toContain(captureOffLead(false));
  });

  it.each([
    { page: "dev.md (Studio content capture off)", body: dev },
    { page: "approvals-and-hitl.md", body: approvals }
  ])("lists both Run record lead lines verbatim in $page", ({ body }) => {
    expect(body).toContain(captureOffLead(false));
    expect(body).toContain(captureOffLead(true));
  });

  it("says an entry sealed with local capture and read with capture off can label every argument of its edit", () => {
    expect(dev).toMatch(/sealed while local capture was on and read with capture off[^.]*no reviewed arguments to compare[^.]*every argument of the edit/);
  });

  it("quotes the Run record's local-capture line in dev.md, apart from the capture-off disclosure", () => {
    const whole = readDoc("reference/cli/dev.md");
    expect(whole).toContain(LIMIT_CAPTURE);
    const line = whole.split(/\r?\n/).find((item) => item.includes(LIMIT_CAPTURE)) ?? "";
    expect(line).toMatch(/local capture on/i);
    expect(line).not.toContain(WHY_HIDDEN);
  });
});
