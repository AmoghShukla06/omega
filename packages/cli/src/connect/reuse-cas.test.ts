import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaConnectStore, type ConnectCredential } from "./store.js";
import { RedactedSecret } from "./redacted-secret.js";
import { synchronizeReusedCredential } from "./reuse-sync.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
function reused(): ConnectCredential {
  return {
    vendor: "openai",
    authMode: "oauth",
    source: "reuse",
    secret: new RedactedSecret(randomUUID(), "fixture"),
    refreshToken: new RedactedSecret(randomUUID(), "fixture"),
  };
}
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "ref2203-b-"));
  roots.push(dir);
  const store = new OmegaConnectStore({ dir });
  await store.acknowledgeTos("2026-01-01T00:00:00Z");
  await store.setCredential(reused());
  return {
    store,
    peer: new OmegaConnectStore({ dir }),
    config: await store.load(),
    foreign: reused(),
  };
}

describe("reused credential sync: guarded commit against other writers", () => {
  for (const id of ["B01", "B02", "B03", "B04"] as const) {
    it(id, async () => {
      const { store, peer, config, foreign } = await fixture();
      const originalLoad = store.load.bind(store);
      const replacement: ConnectCredential =
        id === "B02"
          ? { ...config.credentials.openai!, source: "login" }
          : {
              vendor: "openai",
              authMode: "apiKey",
              source: "manual",
              secret: new RedactedSecret(randomUUID(), "fixture"),
            };
      // Complete another writer AFTER the pre-check snapshot and BEFORE the guarded commit.
      vi.spyOn(store, "load").mockImplementationOnce(async () => {
        const observed = await originalLoad();
        if (id === "B03") await peer.save({ ...observed, tosAcknowledged: false });
        else if (id === "B04") await peer.clearCredential("openai");
        else await peer.setCredential(replacement);
        return observed;
      });
      const result = await synchronizeReusedCredential({
        vendor: "openai",
        config,
        store,
        readForeignCredential: async () => ({ ok: true, credential: foreign, origin: "fixture" }),
      });
      const after = await peer.load();
      expect(
        after.credentials.openai?.secret.reveal() !== foreign.secret.reveal(),
        "B guarded persistence",
      ).toBe(true);
      expect(result?.secret.reveal() !== foreign.secret.reveal(), "B guarded returned value").toBe(
        true,
      );
      if (id === "B03")
        expect(
          !after.tosAcknowledged && result === undefined,
          "B03 consent revocation honored",
        ).toBe(true);
      else if (id === "B04")
        expect(
          after.credentials.openai === undefined && result === undefined,
          "B04 logout honored",
        ).toBe(true);
      else
        expect(
          result?.secret.reveal() === replacement.secret.reveal() &&
            result.source === replacement.source,
          "B winning login returned",
        ).toBe(true);
    });
  }

  it("B05", async () => {
    const { store, config, foreign } = await fixture();
    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config,
      store,
      readForeignCredential: async () => ({ ok: true, credential: foreign, origin: "fixture" }),
    });
    expect(result?.secret.reveal() === foreign.secret.reveal(), "B05 normal sync usable").toBe(
      true,
    );
    expect(
      (await store.load()).credentials.openai?.secret.reveal() === foreign.secret.reveal(),
      "B05 normal sync persisted",
    ).toBe(true);
    await store.setCredential({ ...foreign, source: "login" });
    expect(
      (await store.load()).credentials.openai?.source === "login",
      "B05 explicit login replacement allowed",
    ).toBe(true);
  });

  it("B06", async () => {
    const { store, config, foreign } = await fixture();
    vi.spyOn(store, "setCredential").mockRejectedValueOnce(
      new Error("fixture persistence failure"),
    );
    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config,
      store,
      readForeignCredential: async () => ({ ok: true, credential: foreign, origin: "fixture" }),
    });
    expect(result === undefined, "B06 unknown commit state refuses foreign generation").toBe(true);
  });
});
