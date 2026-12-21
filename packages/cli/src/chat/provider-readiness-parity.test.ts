import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import { createModelSlashCommands, type ChatModelReceipt } from "./model-surface.js";
import { createLiveTuiController } from "./tui/live-controller.js";

describe("provider discovery readiness & remediation per backend type", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function freshHome(): { readonly home: string; readonly env: NodeJS.ProcessEnv } {
    const home = mkdtempSync(path.join(tmpdir(), "omega-readiness-home-"));
    dirs.push(home);
    const omegaHome = path.join(home, ".omega");
    mkdirSync(omegaHome, { recursive: true });
    return { home, env: { HOME: home, OMEGA_HOME: omegaHome, PATH: process.env.PATH ?? "" } };
  }

  async function runModelsCatalog(env: NodeJS.ProcessEnv): Promise<ChatModelReceipt> {
    let out = "";
    const cmds = createModelSlashCommands({
      io: {
        env,
        stdout: {
          write: (chunk: string) => {
            out += chunk;
            return true;
          },
        },
      },
      json: true,
      getModel: () => "echo",
      getProviderId: () => "echo",
      getBackend: () => "echo",
      isSwitchable: () => true,
      switchModel: async () => ({ ok: false, reason: "unused" }),
    });
    await cmds.models.run("/models --json", {} as never);
    return (JSON.parse(out) as { model: ChatModelReceipt }).model;
  }

  it("marks unconfigured gateway as needs-auth, and ready when configured via injected env or stored gateway auth", async () => {
    const { env } = freshHome();
    const unconfigured = await runModelsCatalog(env);
    const gwUnconf = unconfigured.catalog?.find((r) => r.backend === "gateway");
    expect(gwUnconf).toBeDefined();
    expect(gwUnconf?.availability).toBe("needs-auth");
    expect(gwUnconf?.action).toContain("omega login --provider future-agi");

    const withEnv = await runModelsCatalog({ ...env, AGENTCC_API_KEY: "test-gw-key" });
    expect(withEnv.catalog?.find((r) => r.backend === "gateway")?.availability).toBe("ready");

    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.futureagi.com",
        authMode: "api_key",
        accessToken: "stored-gw-key-0001",
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "free" },
      },
      env,
    );
    const withStored = await runModelsCatalog(env);
    expect(withStored.catalog?.find((r) => r.backend === "gateway")?.availability).toBe("ready");
  });

  it("marks local keyless servers (ollama, lmstudio) as ready without sending users to /login", async () => {
    const { env } = freshHome();
    const receipt = await runModelsCatalog(env);
    for (const backend of ["ollama", "lmstudio"]) {
      const row = receipt.catalog?.find((r) => r.backend === backend);
      expect(row, backend).toBeDefined();
      expect(row?.availability, backend).toBe("ready");
      expect(row?.credentialStatus, backend).toBe("not-required");
      expect(row?.loginCommand, backend).not.toContain(`/login ${backend}`);
      expect(row?.action, backend).not.toContain(`/login ${backend}`);
    }
  });

  it("gives Vertex the service-account JSON setup hint instead of gcloud ADC login, and becomes ready when SA file exists", async () => {
    const { home, env } = freshHome();
    const unconf = await runModelsCatalog(env);
    const vertexRow = unconf.catalog?.find((r) => r.backend === "vertex");
    expect(vertexRow).toBeDefined();
    expect(vertexRow?.availability).toBe("needs-auth");
    expect(vertexRow?.loginCommand).not.toContain("gcloud auth application-default login");
    expect(vertexRow?.loginCommand).toMatch(/OMEGA_VERTEX_CREDS|GOOGLE_APPLICATION_CREDENTIALS/);
    expect(vertexRow?.loginCommand).toMatch(/service-account/i);

    const saFile = path.join(home, "vertex-sa.json");
    writeFileSync(
      saFile,
      JSON.stringify({
        type: "service_account",
        project_id: "demo",
        client_email: "a@b.iam.gserviceaccount.com",
        private_key: "dummy",
      }),
    );
    const conf = await runModelsCatalog({ ...env, OMEGA_VERTEX_CREDS: saFile });
    expect(conf.catalog?.find((r) => r.backend === "vertex")?.availability).toBe("ready");
  });

  it("includes custom providers in discovery with env-var setup hints and shows the env-var hint on TUI model switch", async () => {
    const { home, env } = freshHome();
    const omegaHome = env["OMEGA_HOME"]!;
    writeFileSync(
      path.join(omegaHome, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "my-custom-oai",
            label: "My Custom Endpoint",
            kind: "openai-compatible",
            baseUrl: "http://127.0.0.1:8080/v1",
            apiKeyEnv: "MY_CUSTOM_OAI_KEY",
            defaultModel: "custom-model-1",
          },
        ],
      }),
    );

    const unconf = await runModelsCatalog(env);
    const customRow = unconf.catalog?.find((r) => r.backend === "my-custom-oai");
    expect(customRow).toBeDefined();
    expect(customRow?.availability).toBe("needs-auth");
    expect(customRow?.loginCommand).toContain("MY_CUSTOM_OAI_KEY");
    expect(customRow?.loginCommand).not.toContain("/login my-custom-oai");

    const conf = await runModelsCatalog({ ...env, MY_CUSTOM_OAI_KEY: "custom-secret-123" });
    expect(conf.catalog?.find((r) => r.backend === "my-custom-oai")?.availability).toBe("ready");

    // Verify TUI live controller switch refusal names MY_CUSTOM_OAI_KEY (never "log in before switching to it").
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-readiness-ws-"));
    dirs.push(workspace);
    const messages: string[] = [];
    const controller = createLiveTuiController({
      args: ["--backend", "echo", "--no-memory"],
      workspaceRoot: workspace,
      io: { env },
    });
    await controller.start({
      onMessage: (m) => {
        messages.push(m.text);
      },
      onStatus: () => {},
      onModelOptions: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onApproval: () => {},
      onExit: () => {},
    });
    try {
      const res = await controller.switchModel?.("my-custom-oai", "custom-model-1");
      expect(res?.ok).toBe(false);
      if (res && !res.ok) {
        expect(res.reason).toContain("MY_CUSTOM_OAI_KEY");
        expect(res.reason).not.toMatch(/log in before switching/i);
      }
    } finally {
      controller.stop();
    }
  });
});
