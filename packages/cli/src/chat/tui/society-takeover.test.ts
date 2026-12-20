import { describe, expect, it } from "vitest";
import { resolveTuiSlash } from "./slash.js";
import { createSocietyRoleTakeover } from "./society-takeover.js";

describe("society role takeover", () => {
  it("returns operator text as the held role and exposes it to later members", async () => {
    const takeover = createSocietyRoleTakeover();

    expect(takeover.takeSocietyRole(" Researcher ").ok).toBe(true);
    expect(takeover.heldSocietyRole()).toBe("researcher");
    expect(takeover.submitSocietyRole("Use the primary source").ok).toBe(true);
    await expect(takeover.waitForSocietyRole("researcher")).resolves.toBe("Use the primary source");
    expect(takeover.consumeSocietyRoleOutput("researcher")).toBeUndefined();
    expect(takeover.lastSocietyRoleOutput("researcher")).toBe("Use the primary source");
  });

  it("can replace a member result when the operator submits during its model call", () => {
    const takeover = createSocietyRoleTakeover();
    takeover.takeSocietyRole("researcher");
    takeover.submitSocietyRole("Use the primary source");

    expect(takeover.consumeSocietyRoleOutput("researcher")).toBe("Use the primary source");
    expect(takeover.consumeSocietyRoleOutput("researcher")).toBeUndefined();
  });

  it("hands the role back and keeps the last operator output as continuation context", async () => {
    const takeover = createSocietyRoleTakeover();
    takeover.takeSocietyRole("critic");
    takeover.submitSocietyRole("The claim needs a citation");

    expect(takeover.giveSocietyRole("critic")).toMatchObject({ ok: true });
    expect(takeover.heldSocietyRole()).toBeUndefined();
    expect(takeover.lastSocietyRoleOutput("critic")).toBe("The claim needs a citation");
    await expect(takeover.waitForSocietyRole("critic")).resolves.toBeUndefined();
  });

  it("unblocks a member waiting for the operator when the role is given back", async () => {
    const takeover = createSocietyRoleTakeover();
    takeover.takeSocietyRole("manager");
    const waiting = takeover.waitForSocietyRole("manager");
    expect(takeover.giveSocietyRole("manager").ok).toBe(true);
    await expect(waiting).resolves.toBeUndefined();
  });

  it("parses explicit take and give commands", () => {
    expect(resolveTuiSlash("/take researcher")).toEqual({ kind: "take", role: "researcher" });
    expect(resolveTuiSlash("/give researcher")).toEqual({ kind: "give", role: "researcher" });
    expect(resolveTuiSlash("/take")).toEqual({ kind: "take" });
  });
});
