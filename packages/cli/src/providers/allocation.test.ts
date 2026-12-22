import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@omega/core"; // the store loads it on its first write: loaded here, that wait is not counted against a test
import * as accountIds from "./account.js";
import { OmegaProviderStore } from "./provider-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

// RED-first regressions. Never interpolate runtime needles into titles or assertion messages.
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "ref2203-a-"));
  roots.push(dir);
  return new OmegaProviderStore({ dir, env: {} });
}
function input(seed?: string) {
  return {
    providerId: "openai",
    label: "fixture",
    authMethod: "api-key" as const,
    material: { kind: "api-key" as const, secret: new RedactedSecret(randomUUID(), "fixture") },
    ...(seed === undefined ? {} : { idSeed: seed }),
  };
}

describe("provider store: account id allocation", () => {
  it("A01", async () => {
    const store = await fixture();
    const first = input("repeat");
    const second = input("repeat");
    const a = await store.addAccount(first);
    const b = await store.addAccount(second);
    const secretA = await store.resolveSecret(a.id);
    const secretB = await store.resolveSecret(b.id);
    expect(a.id !== b.id, "A01 distinct allocation").toBe(true);
    expect(
      secretA?.kind === "api-key" && secretA.secret.reveal() === first.material.secret.reveal(),
      "A01 original retained",
    ).toBe(true);
    expect(
      secretB?.kind === "api-key" && secretB.secret.reveal() === second.material.secret.reveal(),
      "A01 new credential usable",
    ).toBe(true);
    expect((await store.list()).defaults.openai === a.id, "A01 default retained").toBe(true);
  });

  it("A02", async () => {
    const store = await fixture();
    const first = input("orphan");
    const a = await store.addAccount(first);
    const disk = JSON.parse(await readFile(store.file, "utf8"));
    disk.accounts = [];
    disk.defaults = {};
    await writeFile(store.file, JSON.stringify(disk), { mode: 0o600 });
    const b = await store.addAccount(input("orphan"));
    const kept = await store.resolveSecret(a.id);
    expect(b.id !== a.id, "A02 occupied secret slot skipped").toBe(true);
    expect(
      kept?.kind === "api-key" && kept.secret.reveal() === first.material.secret.reveal(),
      "A02 orphan retained",
    ).toBe(true);
  });

  it("A03", async () => {
    const store = await fixture();
    const a = await store.addAccount(input("fixed"));
    const before = await readFile(store.file, "utf8");
    vi.spyOn(accountIds, "mintAccountId").mockReturnValue(a.id);
    let refused = false;
    try {
      await store.addAccount(input());
    } catch {
      refused = true;
    }
    expect(refused, "A03 exhausted allocator refuses").toBe(true);
    expect((await readFile(store.file, "utf8")) === before, "A03 no overwrite on exhaustion").toBe(
      true,
    );
  });

  it("A04", async () => {
    const store = await fixture();
    const a = await store.addAccount(input());
    const b = await store.addAccount({ ...input(), makeDefault: true });
    expect((await store.list()).defaults.openai === b.id, "A04 explicit default works").toBe(true);
    expect(await store.removeAccount(a.id), "A04 removal works").toBe(true);
    expect((await store.resolveSecret(b.id))?.kind === "api-key", "A04 surviving login works").toBe(
      true,
    );
  });
});
