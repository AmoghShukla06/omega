import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createFsIdentityStore, createFsPairingStore, loadGatewayConfig } from "@omega/gateway";
import { isGatewaySubcommand, runGatewayManage } from "./gateway-manage.js";
import type { ChatCommandIo } from "../chat/types.js";

function harness(env?: NodeJS.ProcessEnv): { io: ChatCommandIo; text: () => string; env: NodeJS.ProcessEnv } {
  let buf = "";
  const resolvedEnv = env ?? ({ OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-gwm-")) } as NodeJS.ProcessEnv);
  const io: ChatCommandIo = { env: resolvedEnv, stdout: { write: (s: string) => { buf += s; return true; } } };
  return { io, text: () => buf, env: resolvedEnv };
}

describe("isGatewaySubcommand", () => {
  it("recognizes the management verbs and rejects the local-run flags", () => {
    expect(isGatewaySubcommand("connect")).toBe(true);
    expect(isGatewaySubcommand("approve")).toBe(true);
    expect(isGatewaySubcommand("unpair")).toBe(true);
    expect(isGatewaySubcommand("--platform")).toBe(false);
    expect(isGatewaySubcommand(undefined)).toBe(false);
  });
});

describe("omega gateway connect", () => {
  it("persists a webhook platform to gateway.json", async () => {
    const h = harness();
    const code = await runGatewayManage("connect", ["connect", "telegram", "--bot-token", "111:abc", "--webhook-secret", "s3cr3t"], h.io);
    expect(code).toBe(0);
    expect(h.text()).toMatch(/telegram connected \(webhook\)/);
    const cfg = loadGatewayConfig(h.env);
    expect(cfg.platforms.telegram).toEqual({ botToken: "111:abc", webhookSecret: "s3cr3t" });
  });

  it("defaults to long-poll mode when no webhook secret is given", async () => {
    const h = harness();
    await runGatewayManage("connect", ["connect", "telegram", "--bot-token", "111:abc"], h.io);
    expect(h.text()).toMatch(/long-poll/);
    expect(loadGatewayConfig(h.env).platforms.telegram).toEqual({ botToken: "111:abc" });
  });

  it("says it configures the gateway SERVER, not the local bot (no local-daemon promise)", async () => {
    const h = harness();
    await runGatewayManage("connect", ["connect", "telegram", "--bot-token", "111:abc"], h.io);
    expect(h.text()).not.toMatch(/The daemon will long-poll|Restart the Omega server/);
    expect(h.text()).toMatch(/for the hosted gateway server/);
    // the OSS local bot reads the token from the environment, never from gateway.json
    expect(h.text()).toMatch(/local bot .*TELEGRAM_BOT_TOKEN/);
  });

  it("errors without a platform or without any credential", async () => {
    const h = harness();
    expect(await runGatewayManage("connect", ["connect"], h.io)).toBe(1);
    expect(await runGatewayManage("connect", ["connect", "telegram"], h.io)).toBe(1);
  });
});

describe("omega gateway approve", () => {
  it("claims a pending code and links the user to an account", async () => {
    const h = harness();
    // Simulate the daemon having issued a code for a telegram user (writes the shared pairing file with the
    // SAME persisted salt the approve path uses — the cross-process contract).
    const pairing = createFsPairingStore(h.env, { generate: () => "PAIR42" });
    pairing.issue({ platform: "telegram", chatId: "42", userId: "9", chatType: "dm", userName: "ada" });

    const code = await runGatewayManage("approve", ["approve", "PAIR42", "--account", "acct-9"], h.io);
    expect(code).toBe(0);
    expect(h.text()).toMatch(/linked telegram user ada \(9\) → account acct-9/);

    // status (same home) now shows the link and no pending pairings.
    const s = harness(h.env);
    await runGatewayManage("status", ["status"], s.io);
    expect(s.text()).toMatch(/linked users: 1/);
    expect(s.text()).toMatch(/telegram ada \(9\) → acct-9/);
    expect(s.text()).toMatch(/pending pairings: 0/);
  });

  it("rejects an unknown code", async () => {
    const h = harness();
    expect(await runGatewayManage("approve", ["approve", "NOPE"], h.io)).toBe(1);
    expect(h.text()).toMatch(/unknown code/);
  });
});

describe("omega gateway unpair", () => {
  it("revokes a linked user and reports the explicit outcome", async () => {
    const h = harness();
    const identity = createFsIdentityStore(h.env);
    identity.link({ platform: "telegram", platformUserId: "777", accountId: "acct-ana", userName: "ana" });

    expect(await runGatewayManage("unpair", ["unpair", "telegram", "777"], h.io)).toBe(0);
    expect(h.text()).toMatch(/revoked telegram user 777/);
    expect(identity.resolve("telegram", "777")).toBeUndefined();
  });

  it("reports not-found and validates both user identifiers", async () => {
    const h = harness();
    expect(await runGatewayManage("unpair", ["unpair", "telegram"], h.io)).toBe(1);
    expect(h.text()).toMatch(/usage: omega gateway unpair <platform> <platform-user-id>/);

    const missing = harness();
    expect(await runGatewayManage("unpair", ["unpair", "telegram", "missing"], missing.io)).toBe(1);
    expect(missing.text()).toMatch(/telegram user missing not found/);
  });
});

// W-048: the positional was the first argument not starting with "--", so a value flag placed before it
// had its VALUE taken as the positional (approve claimed the account id; connect saved platform "t").
describe("omega gateway: flag values placed before the positional are not read as it", () => {
  it("approve --account acct-ana ABC123 claims ABC123 for acct-ana", async () => {
    const h = harness();
    const pairing = createFsPairingStore(h.env, { generate: () => "ABC123" });
    pairing.issue({ platform: "telegram", chatId: "7", userId: "7", chatType: "dm", userName: "ana" });

    expect(await runGatewayManage("approve", ["approve", "--account", "acct-ana", "ABC123"], h.io)).toBe(0);
    expect(h.text()).toMatch(/linked telegram user ana \(7\) → account acct-ana/);
  });

  it("connect --bot-token T telegram saves platform telegram with that token", async () => {
    const h = harness();
    expect(await runGatewayManage("connect", ["connect", "--bot-token", "T", "telegram"], h.io)).toBe(0);
    expect(h.text()).toMatch(/telegram connected/);
    expect(loadGatewayConfig(h.env).platforms).toEqual({ telegram: { botToken: "T" } });
  });

  it("connect with every value flag first still finds the platform", async () => {
    const h = harness();
    const args = ["connect", "--webhook-secret", "s", "--verify-token", "v", "--phone-number-id", "p", "--bot-token", "b", "whatsapp"];
    expect(await runGatewayManage("connect", args, h.io)).toBe(0);
    expect(loadGatewayConfig(h.env).platforms).toEqual({
      whatsapp: { botToken: "b", webhookSecret: "s", verifyToken: "v", phoneNumberId: "p" }
    });
  });

  it("a flag value alone is still not a positional (usage, exit 1)", async () => {
    const h = harness();
    expect(await runGatewayManage("approve", ["approve", "--account", "acct-ana"], h.io)).toBe(1);
    expect(h.text()).toMatch(/usage: omega gateway approve <CODE>/);
    const c = harness();
    expect(await runGatewayManage("connect", ["connect", "--bot-token", "T"], c.io)).toBe(1);
    expect(c.text()).toMatch(/usage: omega gateway connect <platform>/);
    expect(loadGatewayConfig(c.env).platforms).toEqual({});
  });
});

describe("omega gateway status", () => {
  it("reports configured platforms, pending pairings, and linked users", async () => {
    const h = harness();
    await runGatewayManage("connect", ["connect", "telegram", "--bot-token", "111:abcdef", "--webhook-secret", "sekret"], h.io);
    const code = await runGatewayManage("status", ["status"], h.io);
    expect(code).toBe(0);
    expect(h.text()).toMatch(/configured platforms/);
    expect(h.text()).toMatch(/telegram/);
    // the bot token is redacted, never printed in full
    expect(h.text()).not.toContain("111:abcdef");
  });

  it("is read-only: on an empty home it writes no file (no gateway-salt) and reports no pairings", async () => {
    const h = harness();
    const home = h.env.OMEGA_HOME!;
    expect(await runGatewayManage("status", ["status"], h.io)).toBe(0);
    expect(readdirSync(home)).toEqual([]);
    expect(h.text()).toMatch(/pending pairings: 0/);
  });

  it("still lists a pending pairing issued by the server", async () => {
    const h = harness();
    createFsPairingStore(h.env).issue({ platform: "telegram", chatId: "c1", userId: "u1", userName: "Ana", chatType: "dm" });
    await runGatewayManage("status", ["status"], h.io);
    expect(h.text()).toMatch(/pending pairings: 1/);
    expect(h.text()).toMatch(/telegram Ana/);
  });
});

describe("omega gateway <subcommand> --help", () => {
  it.each([
    ["status", ["status", "--help"]],
    ["list", ["list", "-h"]],
    ["connect", ["connect", "telegram", "--bot-token", "111:abc", "--help"]]
  ] as const)("%s --help prints the usage, exits 0, and writes NO gateway files", async (sub, args) => {
    const h = harness();
    const home = h.env.OMEGA_HOME!;
    expect(await runGatewayManage(sub, [...args], h.io)).toBe(0);
    expect(readdirSync(home)).toEqual([]);
    expect(h.text()).toMatch(/omega gateway connect <platform>/);
    expect(h.text()).toMatch(/\(hosted\)/);
  });
});

// Status shows a saved gateway secret by the CLI's last-4 display convention: the
// final 4 characters of one of 20 or more characters, never any of its start; a shorter one is only bullets.
describe("omega gateway status: the last-4 display convention", () => {
  it("a 20-character bot token shows its final 4 only; a 19-character webhook secret shows none of it", async () => {
    const h = harness();
    const token = "111:ABCDEFGHIJKL9xyz"; // 20
    const secret = "WHSEC-ABCDEFGH-5678".slice(0, 19); // 19
    await runGatewayManage("connect", ["connect", "telegram", "--bot-token", token, "--webhook-secret", secret], h.io);
    const before = h.text().length;
    expect(await runGatewayManage("status", ["status"], h.io)).toBe(0);
    const status = h.text().slice(before);
    expect(status).toContain("bot …9xyz");
    expect(status).toContain("secret ••••");
    for (const start of ["111:", "111:ABC", "WHSEC", "WHSEC-"]) expect(status).not.toContain(start);
    expect(status).not.toContain("5678");
  });
});

describe("omega gateway status: one partial disclosure of a secret, never another", () => {
  it("no 4-character run of a saved token other than its final 4, and none of a short secret", async () => {
    const h = harness();
    const token = "QZ7KXW2VJR8MPL4TNYB9xyz"; // 23
    const secret = "WJ5RT8KQ3MZ6PXN2HV1"; // 19
    await runGatewayManage("connect", ["connect", "telegram", "--bot-token", token, "--webhook-secret", secret], h.io);
    const before = h.text().length;
    expect(await runGatewayManage("status", ["status"], h.io)).toBe(0);
    const status = h.text().slice(before);
    for (let index = 0; index + 4 < token.length; index += 1) expect(status, token.slice(index, index + 4)).not.toContain(token.slice(index, index + 4));
    for (let index = 0; index + 4 <= secret.length; index += 1) expect(status, secret.slice(index, index + 4)).not.toContain(secret.slice(index, index + 4));
    expect(status.split("9xyz").length - 1).toBe(1);
  });
});
