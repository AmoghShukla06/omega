import { createEnvironmentOmegaSecretProvider } from "@omega/core";
import { describe, expect, it } from "vitest";

import { createOmegaSonioxOmnioProvider } from "./index.js";
import type { OmegaSonioxOmnioSocket } from "./index.js";

describe("createOmegaSonioxOmnioProvider", () => {
  it("describes a server-side WebSocket provider that needs SONIOX_API_KEY", () => {
    const { adapter } = createOmegaSonioxOmnioProvider();
    expect(adapter.id).toBe("soniox-omnio");
    expect(adapter.descriptor).toMatchObject({
      name: "Soniox Omnio",
      provider: "soniox",
      runtimes: ["server"],
      protocols: ["websocket"],
      requiredEnv: ["SONIOX_API_KEY"],
      capabilities: {
        audio: true,
        text: true,
        data: true,
        duplex: true,
        interruptionSignals: true,
        video: false,
        browserClient: false,
        telephony: false,
      },
    });
  });

  it("resolves the key through a secret provider, and reports it blocked when the variable is unset", async () => {
    const provider = createOmegaSonioxOmnioProvider();
    const ready = await provider.resolveCredentials(
      createEnvironmentOmegaSecretProvider({ env: { SONIOX_API_KEY: "test-key-not-real" } }),
    );
    expect(ready.status).toBe("ready");
    expect(ready.values["soniox-api-key"]).toBe("test-key-not-real");
    const missing = await provider.resolveCredentials(
      createEnvironmentOmegaSecretProvider({ env: {} }),
    );
    expect(missing.status).toBe("blocked");
    expect(missing.values).toEqual({});
  });

  it("connects with the resolved key and refuses a blocked resolution before any socket opens", async () => {
    const keys: string[] = [];
    const provider = createOmegaSonioxOmnioProvider({
      url: "wss://example.test/v1/interactions-websocket",
      connectSocket: (url, apiKey) => {
        keys.push(`${url} ${apiKey}`);
        const listeners: Record<string, Array<(event: unknown) => void>> = {};
        const socket: OmegaSonioxOmnioSocket = {
          send: () => undefined,
          close: () => undefined,
          addEventListener: (type, listener) => {
            (listeners[type] ??= []).push(listener as (event: unknown) => void);
          },
        };
        queueMicrotask(() => listeners.close?.forEach((l) => l({ code: 1000, reason: "" })));
        return socket;
      },
    });
    const blocked = await provider.resolveCredentials(
      createEnvironmentOmegaSecretProvider({ env: {} }),
    );
    await expect(
      provider.connect({
        credentialResolution: blocked,
        create: { voice: "Emma", instructions: "x" },
      }),
    ).rejects.toThrow("credentials are not ready");
    expect(keys).toEqual([]);
    const ready = await provider.resolveCredentials(
      createEnvironmentOmegaSecretProvider({ env: { SONIOX_API_KEY: "test-key-not-real" } }),
    );
    await expect(
      provider.connect({
        credentialResolution: ready,
        create: { voice: "Emma", instructions: "x" },
      }),
    ).rejects.toThrow("closed the connection");
    expect(keys).toEqual(["wss://example.test/v1/interactions-websocket test-key-not-real"]);
  });
});
