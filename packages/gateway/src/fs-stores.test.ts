import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFsIdentityStore, createFsPairingStore, gatewayHomeDir, gatewayPairingSalt, listPendingGatewayPairings, loadGatewayConfig, removeGatewayPlatform, saveGatewayPlatform
} from "./fs-stores.js";

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "omega-gw-")); env = { OMEGA_HOME: home }; });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });
const mode = (p: string) => statSync(p).mode & 0o777;

describe("gateway file stores", () => {
  it("OMEGA_HOME wins (resolved), blank falls back to ~/.omega", () => {
    expect(gatewayHomeDir({ OMEGA_HOME: "  rel/dir " })).toBe(path.resolve("rel/dir"));
    expect(gatewayHomeDir({ OMEGA_HOME: "   " }).endsWith(`${path.sep}.omega`)).toBe(true);
  });

  it("writes secrets owner-only (0600 files in a 0700 directory) and leaves no temp file behind", () => {
    saveGatewayPlatform("slack", { botToken: "xoxb-1", webhookSecret: "s" }, env);
    gatewayPairingSalt(env);
    expect(mode(path.join(home, "gateway.json"))).toBe(0o600);
    expect(mode(path.join(home, "gateway-salt"))).toBe(0o600);
    expect(mode(home)).toBe(0o700);
    expect(readdirSync(home).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it("quarantines corrupt stores and retains the last-known-good gateway config", () => {
    saveGatewayPlatform("slack", { botToken: "xoxb-1", webhookSecret: "s" }, env);
    const file = path.join(home, "gateway.json");
    const recovery = `${file}.last-known-good`;
    expect(readFileSync(recovery, "utf8")).toContain('"xoxb-1"');

    writeFileSync(file, "{not json");
    expect(loadGatewayConfig(env).platforms).toEqual({});
    const quarantined = readdirSync(home).find((name) => name.startsWith("gateway.json.corrupt-"));
    expect(quarantined).toBeDefined();
    expect(readFileSync(path.join(home, quarantined!), "utf8")).toBe("{not json");
    expect(readFileSync(recovery, "utf8")).toContain('"xoxb-1"');
  });

  it("the pairing salt is stable across calls and survives a restart; a blank salt file is replaced", () => {
    const a = gatewayPairingSalt(env);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(gatewayPairingSalt(env)).toBe(a);
    writeFileSync(path.join(home, "gateway-salt"), "  \n");
    expect(gatewayPairingSalt(env)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("a pairing issued by one store instance is claimed exactly once by a fresh instance (resume)", () => {
    const first = createFsPairingStore(env);
    const issued = first.issue({ platform: "telegram", chatId: "c1", userId: "u1", chatType: "dm" });
    expect(listPendingGatewayPairings(env)).toHaveLength(1);
    expect(readFileSync(path.join(home, "gateway-pairing.json"), "utf8")).not.toContain(issued.code); // only a hash is stored
    const second = createFsPairingStore(env);
    expect(second.claim(issued.code)).toMatchObject({ ok: true, record: { platformUserId: "u1" } });
    expect(createFsPairingStore(env).claim(issued.code)).toMatchObject({ ok: false });
    expect(listPendingGatewayPairings(env)).toHaveLength(0);
  });

  it("an identity link persists across instances and unlink persists too", () => {
    createFsIdentityStore(env).link({ platform: "slack", platformUserId: "U1", accountId: "acct-1" });
    expect(createFsIdentityStore(env).resolve("slack", "U1")).toBe("acct-1");
    expect(createFsIdentityStore(env).unlink("slack", "U1")).toBe(true);
    expect(createFsIdentityStore(env).resolve("slack", "U1")).toBeUndefined();
  });

  it("corrupt or wrongly shaped files read as empty instead of crashing the gateway", () => {
    for (const content of ["{not json", "[]", "null", "7", '"s"', '{"rows":null}', '{"platforms":null}', '{"rows":"x"}', '{"platforms":"x"}', '{"platforms":[1,2]}', ""]) {
      for (const file of ["gateway-pairing.json", "gateway-identity.json", "gateway.json"]) writeFileSync(path.join(home, file), content);
      expect(listPendingGatewayPairings(env)).toEqual([]);
      expect(Object.keys(loadGatewayConfig(env).platforms)).toEqual([]);
      expect(createFsIdentityStore(env).resolve("x", "y")).toBeUndefined();
    }
  });

  it("saving a platform onto a corrupt platforms value keeps the new platform intact and nothing else", () => {
    writeFileSync(path.join(home, "gateway.json"), '{"platforms":"abc"}');
    const next = saveGatewayPlatform("slack", { botToken: "t" }, env);
    expect(next.platforms).toEqual({ slack: { botToken: "t" } });
  });

  it("saving onto a non-object platform entry does not spread its characters", () => {
    for (const bad of ['"abc"', "null", "[1,2]", "5"]) {
      writeFileSync(path.join(home, "gateway.json"), `{"platforms":{"slack":${bad}}}`);
      expect(saveGatewayPlatform("slack", { botToken: "t" }, env).platforms).toEqual({ slack: { botToken: "t" } });
    }
  });

  it("save merges into an existing platform, never touches another, and remove reports whether it removed", () => {
    saveGatewayPlatform("slack", { botToken: "t1" }, env);
    saveGatewayPlatform("slack", { webhookSecret: "w" }, env);
    saveGatewayPlatform("telegram", { botToken: "t2" }, env);
    expect(loadGatewayConfig(env).platforms).toEqual({ slack: { botToken: "t1", webhookSecret: "w" }, telegram: { botToken: "t2" } });
    expect(removeGatewayPlatform("slack", env)).toBe(true);
    expect(removeGatewayPlatform("slack", env)).toBe(false);
    expect(Object.keys(loadGatewayConfig(env).platforms)).toEqual(["telegram"]);
  });

  it("a damaged pairing file with a null row still lists and claims the good pairing", () => {
    const store = createFsPairingStore(env);
    const issued = store.issue({ platform: "telegram", chatId: "c1", userId: "u1", chatType: "dm" });
    const file = path.join(home, "gateway-pairing.json");
    const rows = (JSON.parse(readFileSync(file, "utf8")) as { rows: unknown[] }).rows;
    writeFileSync(file, JSON.stringify({ rows: [null, "junk", ...rows] }));
    expect(listPendingGatewayPairings(env)).toHaveLength(1);
    expect(createFsPairingStore(env).claim(issued.code)).toMatchObject({ ok: true });
  });
});
