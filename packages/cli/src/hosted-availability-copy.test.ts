import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The hosted Omega server is part of the hosted Future AGI platform. The open-source packages do not
// include it, but the platform itself exists, so runtime text must say "not included in the open-source
// packages" and never that the hosted product is "not available in this release". It must not suggest
// either that a hosted server is there to connect to.
// Wordings that read as an offer of a hosted server; none may appear in these sources.
const AVAILABLE = [
  "the hosted Future AGI product runs one",
  "such as the hosted Future AGI product",
  "Connect this client to a hosted Omega server"
] as const;
const NOT_AVAILABLE = "not available in this release";
const NOT_INCLUDED = /not included in the open-source packages|the open-source packages do not include/;
const sources = [
  "./cli-main.ts",
  "./os-command.ts",
  "./account-command.ts",
  "./chat/realtime-status.ts",
  "./omega-server-unreachable.ts",
  "./realtime-command.ts"
] as const;

describe("hosted availability copy", () => {
  it.each(sources)("%s says the hosted server is not included in the open-source packages", (file) => {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const wording of AVAILABLE) expect(text).not.toContain(wording);
    expect(text).not.toContain(NOT_AVAILABLE);
    expect(text).toMatch(NOT_INCLUDED);
  });

  it("the chat realtime panel and personal supervise recovery say the open-source packages do not include the hosted server", () => {
    const status = readFileSync(new URL("./chat/realtime-status.ts", import.meta.url), "utf8");
    expect(status).toContain("run on a hosted Omega server, which is part of the hosted Future AGI product, not included in the open-source packages.");
    const main = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
    expect(main).toContain("needs the hosted Future AGI product, which the open-source packages do not include; this public CLI cannot start");
  });

  it("omega account points at the Future AGI platform when the hosted server is unreachable", () => {
    const account = readFileSync(new URL("./account-command.ts", import.meta.url), "utf8");
    expect(account).toContain("part of the hosted Future AGI product (https://app.futureagi.com) and is not included in the open-source packages");
  });
});
