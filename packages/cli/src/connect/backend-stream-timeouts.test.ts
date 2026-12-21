import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ModelRequest } from "@omega/core";
import { clearAzureCliTokenCache, readAzureCliToken } from "./azure-cli.js";
import { resolveConnectBackend } from "./backend.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "./store.js";

const REQUEST: ModelRequest = {
  agent: { id: "test", name: "test", instructions: "Reply briefly.", model: "test" },
  messages: [{ role: "user", content: "ping" }],
  tools: [],
  modalities: ["text"],
};

function silentSseFetch(onCall?: () => void): typeof fetch {
  return (async () => {
    onCall?.();
    return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

async function expectStalledAtFirstByte(stream: AsyncIterable<unknown>): Promise<void> {
  let caught: unknown;
  try {
    for await (const _event of stream) {
      // Intentionally silent stream.
    }
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  const direct = caught as {
    code?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown };
  };
  const code = direct.code ?? direct.cause?.code;
  const message = String(direct.message ?? direct.cause?.message ?? caught);
  expect(code).toBe("MODEL_STREAM_STALLED");
  expect(message).toContain("0.02 s");
}

describe("connect backend stream timeout passthrough", () => {
  const dirs: string[] = [];

  afterEach(() => {
    clearAzureCliTokenCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("passes firstByteTimeoutMs and streamIdleTimeoutMs on the Vertex ADC path", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-connect-timeout-vertex-"));
    dirs.push(dir);
    const store = new OmegaConnectStore({ dir });
    await store.setCredential({
      vendor: "vertex",
      authMode: "oauth",
      secret: new RedactedSecret("fixture-vertex-access-token"),
      expiresAt: Date.now() + 3_600_000,
      source: "login",
      meta: { projectId: "fixture-project" },
    });

    let calls = 0;
    const resolved = await resolveConnectBackend({
      vendor: "vertex",
      model: "gemini-3.5-flash",
      store,
      env: { OMEGA_HOME: dir, OMEGA_MODEL_RETRY: "off" } as NodeJS.ProcessEnv,
      fetch: silentSseFetch(() => {
        calls += 1;
      }),
      firstByteTimeoutMs: 20,
      streamIdleTimeoutMs: 0,
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.reason);
    await expectStalledAtFirstByte(resolved.provider.stream!(REQUEST));
    expect(calls).toBe(1);
  });

  it("passes firstByteTimeoutMs and streamIdleTimeoutMs on the configured-OAuth path", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-connect-timeout-oauth-"));
    dirs.push(dir);
    const providersFile = path.join(dir, "providers.json");
    writeFileSync(
      providersFile,
      JSON.stringify({
        providers: [
          {
            id: "team-oauth",
            label: "Team OAuth",
            baseUrl: "http://127.0.0.1:9/v1",
            oauth: {
              clientId: "public-client",
              authorizeUrl: "https://issuer.example/authorize",
              tokenUrl: "https://issuer.example/token",
              scopes: ["openid"],
              flow: "browser",
            },
          },
        ],
      }),
    );
    const store = new OmegaConnectStore({ dir });
    await store.setCredential({
      vendor: "team-oauth" as ConnectVendor,
      authMode: "oauth",
      secret: new RedactedSecret("fixture-configured-oauth-token"),
      expiresAt: Date.now() + 3_600_000,
      source: "login",
    });

    let calls = 0;
    const resolved = await resolveConnectBackend({
      vendor: "team-oauth" as ConnectVendor,
      model: "team-model",
      store,
      env: {
        OMEGA_HOME: dir,
        OMEGA_PROVIDERS_FILE: providersFile,
        OMEGA_MODEL_RETRY: "off",
      } as NodeJS.ProcessEnv,
      fetch: silentSseFetch(() => {
        calls += 1;
      }),
      firstByteTimeoutMs: 20,
      streamIdleTimeoutMs: 0,
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.reason);
    await expectStalledAtFirstByte(resolved.provider.stream!(REQUEST));
    expect(calls).toBe(1);
  });

  it.skipIf(process.platform === "win32")(
    "passes firstByteTimeoutMs and streamIdleTimeoutMs on the Azure CLI OAuth path",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-connect-timeout-azure-"));
      dirs.push(dir);
      const fakeAz = path.join(dir, "az");
      writeFileSync(
        fakeAz,
        `#!/bin/sh\necho '{"accessToken":"fixture-azure-cli-token","expiresOn":"2099-01-01T00:00:00Z"}'\n`,
      );
      chmodSync(fakeAz, 0o755);

      const store = new OmegaConnectStore({ dir });
      await store.setCredential({
        vendor: "azure",
        authMode: "oauth",
        secret: new RedactedSecret("azure-cli-placeholder"),
        source: "login",
        meta: { resourceName: "fixture-azure-resource" },
      });

      const azureEnv = {
        OMEGA_HOME: dir,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        OMEGA_MODEL_RETRY: "off",
      } as NodeJS.ProcessEnv;
      // Warm the Azure CLI token cache so subprocess startup does not race the 20 ms first-byte timer.
      await readAzureCliToken({ env: azureEnv, resourceName: "fixture-azure-resource" });

      let calls = 0;
      const resolved = await resolveConnectBackend({
        vendor: "azure",
        model: "gpt-4o-mini",
        store,
        env: azureEnv,
        fetch: silentSseFetch(() => {
          calls += 1;
        }),
        firstByteTimeoutMs: 20,
        streamIdleTimeoutMs: 0,
      });

      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.reason);
      await expectStalledAtFirstByte(resolved.provider.stream!(REQUEST));
      expect(calls).toBe(1);
    },
  );
});
