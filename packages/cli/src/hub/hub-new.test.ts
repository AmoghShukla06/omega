// `omega hub new`: a scaffold passes `omega hub check --record` once the author is set; a remix
// records what it came from.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

describe("omega hub new", () => {
  it("scaffolds an entry that check refuses until the author is set", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    const created = captureIo({ env });
    expect(await hubCommand(["new", "my-agent", "--kind", "agent"], created.io)).toBe(0);
    expect(created.text()).toContain("set author.github in");
    const checked = captureIo({ env });
    expect(await hubCommand(["check", "my-agent", "--json"], checked.io)).toBe(1);
    const rules = JSON.parse(checked.text()).entries[0].findings.map((found: { rule: string }) => found.rule);
    expect(rules).toContain("R1");
    expect(rules).toContain("R3");
  }, 120_000);

  it.each(["agent", "skill", "mcp"])("a %s scaffold with an author passes check --record", async (kind) => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    expect(await hubCommand(["new", `my-${kind}`, "--kind", kind, "--author", "octocat"], captureIo({ env }).io)).toBe(0);
    const checked = captureIo({ env });
    expect(await hubCommand(["check", `my-${kind}`, "--record"], checked.io)).toBe(0);
    expect(checked.text()).toContain(`PASS my-${kind} (R1-R15)`);
    expect(await hubCommand(["check", `my-${kind}`], captureIo({ env }).io)).toBe(0);
  }, 120_000);

  it("remixes an entry: remix_of set, the recording left behind", async () => {
    const hub = tempHub(["cafe-chat-page"]);
    cleanups.push(hub.cleanup);
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    expect(await hubCommand(["new", "my-cafe", "--from", "cafe-chat-page", "--author", "octocat"], captureIo({ env }).io)).toBe(0);
    const manifest = JSON.parse(readFileSync(path.join(hub.hubDir, "my-cafe", "omega.hub.json"), "utf8"));
    expect(manifest).toMatchObject({ id: "my-cafe", remix_of: "cafe-chat-page", added: "2026-10-08", author: { github: "octocat", kind: "community" } });
    const rules = captureIo({ env });
    await hubCommand(["check", "my-cafe", "--json"], rules.io);
    expect(JSON.parse(rules.text()).entries[0].findings.map((found: { message: string }) => found.message)).toEqual(["demo.cast is missing"]);
  }, 120_000);

  it("refuses a bad id, an unknown kind and an existing folder", async () => {
    const hub = tempHub(["cafe-chat-page"]);
    cleanups.push(hub.cleanup);
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    expect(await hubCommand(["new", "Bad_Id"], captureIo({ env }).io)).toBe(2);
    expect(await hubCommand(["new", "my-thing", "--kind", "robot"], captureIo({ env }).io)).toBe(2);
    expect(await hubCommand(["new", "cafe-chat-page"], captureIo({ env }).io)).toBe(1);
  });
});
