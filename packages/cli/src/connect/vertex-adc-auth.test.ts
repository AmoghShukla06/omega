import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authCommand, type AuthCommandIo } from "../auth-command.js";
import { OmegaConnectStore } from "./store.js";

function output(): AuthCommandIo["stdout"] {
  return { write: () => true };
}

describe("Vertex ADC auth command", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("imports the foreign ADC file read-only into Omega's credential store", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-vertex-auth-"));
    dirs.push(home);
    const config = path.join(home, "gcloud");
    mkdirSync(config, { recursive: true });
    const adcPath = path.join(config, "application_default_credentials.json");
    const adcText = JSON.stringify({
      type: "authorized_user",
      client_id: "fixture-client",
      client_secret: "fixture-secret",
      refresh_token: "fixture-refresh",
      quota_project_id: "fixture-project",
    });
    writeFileSync(adcPath, adcText);
    const store = new OmegaConnectStore({ dir: path.join(home, "omega") });
    const code = await authCommand(["login", "--vertex", "--adc"], {
      stdout: output(),
      stderr: output(),
      env: { CLOUDSDK_CONFIG: config } as NodeJS.ProcessEnv,
      store,
      fetch: (async () =>
        Response.json({ access_token: "fixture-access", expires_in: 3600 })) as typeof fetch,
      execGcloud: async (args) => (args[0] === "config" ? "fixture-project" : ""),
    });
    expect(code).toBe(0);
    expect(readFileSync(adcPath, "utf8")).toBe(adcText);
    const credential = (await store.load()).credentials.vertex;
    expect(credential?.authMode).toBe("oauth");
    expect(credential?.source).toBe("login");
    expect(credential?.refreshToken?.reveal()).toBe("fixture-refresh");
    expect(credential?.meta?.projectId).toBe("fixture-project");
    expect(credential?.secret.reveal()).toBe("fixture-access");
  });
});
