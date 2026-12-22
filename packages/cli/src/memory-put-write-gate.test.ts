// `omega memory put` screens by default (L08-11 of the 2026-10-22 framework audit, decision D4 (a)).
//
// At e32fc3759 (cloud job 3 of the verify), `omega memory put` of a `ghp_` token exited 0, `search`
// printed the token, and the store file held it twice. Now the store's write gate refuses it, and
// `--no-write-gate` is the explicit way to store content as given. At 61f9fe8bc a masked put said nothing
// about the masking; now it reports the field and kinds masked and names `--no-redact-pii`.

import { readMemoryStoreText } from "./memory-store-reader.test-helper.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

function io(): MemoryCommandIo & { out: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => void buf.push(v) }, stdin: process.stdin, out: () => buf.join("") };
}

describe("omega memory put and the write gate", () => {
  let dir: string;
  let store: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-cli-write-gate-"));
    store = path.join(dir, "memory.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (content: string, ...extra: string[]) =>
    memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", content, ...extra], io());

  it("refuses a GitHub token: nothing is stored and the error says how to opt out", async () => {
    await expect(put(`deploy token is ${TOKEN}`)).rejects.toThrow(/secret\.github-token.*--no-write-gate/s);
    expect(existsSync(store) ? readMemoryStoreText(store) : "").not.toContain(TOKEN);
  });

  it("stores an email masked", async () => {
    await put("escalations go to ada.lovelace@example.com");
    const file = readMemoryStoreText(store);
    expect(file).not.toContain("ada.lovelace@example.com");
    expect(file).toContain("[REDACTED:");
  });

  it("--no-write-gate stores the content as given with a clear warning", async () => {
    const out = io();
    await memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", `deploy token is ${TOKEN}`, "--no-write-gate"], out);
    expect(out.out()).toContain("WARNING: --no-write-gate bypasses secret, personal-data, and poison screening; content is stored as given.");
    expect(out.out()).toContain("gate=ungated");
    const search = io();
    await memoryCommand(["search", "--store", store, "--workspace-id", "ws_1", "--query", "deploy token", "--json"], search);
    expect(search.out()).toContain(TOKEN);
  });

  it("documents --no-write-gate in the put usage", async () => {
    const help = io();
    await memoryCommand(["help"], help);
    expect(help.out()).toContain("--no-write-gate");
  });

  // Masking is never silent (R1-memory-b): a masked put says what it masked, never the value, and names the flag.
  it("a masked put prints the field and kinds masked, not the value, and names --no-redact-pii", async () => {
    const out = io();
    await memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", "escalations go to ada.lovelace@example.com"], out);
    expect(out.out()).toMatch(/masked personal data in content \(pii\.email\)\. Pass --no-redact-pii to keep personal data as written; a detected secret pattern is still refused\./);
    expect(out.out()).not.toContain("ada.lovelace");
  });

  it("--json carries the same report as `masked`", async () => {
    const out = io();
    await memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", "escalations go to ada.lovelace@example.com", "--json"], out);
    const receipt = JSON.parse(out.out()) as { masked?: { fields: string[]; kinds: string[]; optIn: string } };
    expect(receipt.masked).toEqual({ fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("--no-redact-pii") });
    expect(JSON.stringify(receipt.masked)).not.toContain("ada");
  });

  it("--no-redact-pii keeps the email as written, reports nothing masked, and still refuses a secret", async () => {
    const out = io();
    await put("escalations go to ada.lovelace@example.com", "--no-redact-pii");
    expect(readMemoryStoreText(store)).toContain("ada.lovelace@example.com");
    await memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", "pager is ops@example.com", "--no-redact-pii"], out);
    expect(out.out()).not.toContain("masked");
    await expect(put(`deploy token is ${TOKEN}`, "--no-redact-pii")).rejects.toThrow(/secret\.github-token/);
    expect(readMemoryStoreText(store)).not.toContain(TOKEN);
  });

  it("documents --no-redact-pii in the put usage", async () => {
    const help = io();
    await memoryCommand(["help"], help);
    expect(help.out()).toContain("--no-redact-pii");
  });
});
