import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  VERTEX_CREDENTIALS_ENV,
  VERTEX_DEFAULT_MODEL,
  VERTEX_MODEL_ENV,
  resolveVertexChatBackend
} from "./vertex-backend.js";

const VALID_SA = {
  client_email: "omega-vertex@my-gcp-project.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
  project_id: "my-gcp-project"
};

describe("vertex chat backend constants", () => {
  it("derives the house default and model env from the registry's google/vertex endpoint (no drift)", () => {
    expect(VERTEX_DEFAULT_MODEL).toBe("gemini-3.5-flash");
    expect(VERTEX_MODEL_ENV).toBe("OMEGA_AGENT_LOOP_MODEL");
    expect(VERTEX_CREDENTIALS_ENV).toBe("GOOGLE_APPLICATION_CREDENTIALS");
  });
});

describe("resolveVertexChatBackend", () => {
  it("fails with a specific, actionable reason when GOOGLE_APPLICATION_CREDENTIALS is unset", async () => {
    const result = await resolveVertexChatBackend({ env: {} as NodeJS.ProcessEnv });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(result.reason).toContain("OMEGA_VERTEX_CREDS");
    expect(result.reason.toLowerCase()).not.toContain("unknown custom provider");
  });

  it("fails with a specific reason when the file does not exist", async () => {
    const result = await resolveVertexChatBackend({
      env: { GOOGLE_APPLICATION_CREDENTIALS: "/no/such/file.json" } as NodeJS.ProcessEnv
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe(
      'GOOGLE_APPLICATION_CREDENTIALS is set to "/no/such/file.json" but no file exists at "/no/such/file.json".'
    );
  });

  describe("with a fake service-account file", () => {
    let dir: string;
    let file: string;

    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-backend-"));
      file = path.join(dir, "sa.json");
      writeFileSync(file, JSON.stringify(VALID_SA), "utf8");
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it.each([
      ["OMEGA_VERTEX_CREDS alone", (file: string) => ({ OMEGA_VERTEX_CREDS: file })],
      ["OMEGA_VERTEX_CREDS before the other variables", (file: string) => ({
        OMEGA_VERTEX_CREDS: file, OMEGA_VERTEX_SA: "/no/such/sa.json", GOOGLE_APPLICATION_CREDENTIALS: "/no/such/google.json"
      })],
      ["blank OMEGA_VERTEX_CREDS falling through to OMEGA_VERTEX_SA", (file: string) => ({
        OMEGA_VERTEX_CREDS: " \t ", OMEGA_VERTEX_SA: file, GOOGLE_APPLICATION_CREDENTIALS: "/no/such/google.json"
      })]
    ])("resolves %s without making a model request", async (_label, credentialEnv) => {
      const result = await resolveVertexChatBackend({ env: credentialEnv(file) });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reason);
      expect(result.provider.id).toBe("vertex:gemini-3.5-flash");
    });

    it("reports the winning credential variable when its file is invalid, without trying a lower-priority account", async () => {
      const missing = path.join(dir, "missing.json");
      const result = await resolveVertexChatBackend({
        env: { OMEGA_VERTEX_CREDS: missing, OMEGA_VERTEX_SA: file }
      });
      expect(result).toEqual({
        ok: false,
        reason: `OMEGA_VERTEX_CREDS is set to "${missing}" but no file exists at "${missing}".`
      });
    });

    it("builds a real provider using the house default model and the key's own project_id", async () => {
      const result = await resolveVertexChatBackend({
        env: { GOOGLE_APPLICATION_CREDENTIALS: file } as NodeJS.ProcessEnv
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reason);
      expect(result.model).toBe("gemini-3.5-flash");
      expect(result.provider.id).toBe("vertex:gemini-3.5-flash");
    });

    it("honors an explicit model and GOOGLE_CLOUD_PROJECT over the key's project_id", async () => {
      const result = await resolveVertexChatBackend({
        model: "gemini-3.5-pro",
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: file,
          GOOGLE_CLOUD_PROJECT: "explicit-project"
        } as NodeJS.ProcessEnv
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reason);
      expect(result.model).toBe("gemini-3.5-pro");
      expect(result.provider.id).toBe("vertex:gemini-3.5-pro");
    });

    it("prefers OMEGA_VERTEX_SA over GOOGLE_APPLICATION_CREDENTIALS, matching model-resolver.ts", async () => {
      const decoyDir = mkdtempSync(path.join(tmpdir(), "omega-vertex-decoy-"));
      try {
        const result = await resolveVertexChatBackend({
          env: {
            OMEGA_VERTEX_SA: file,
            GOOGLE_APPLICATION_CREDENTIALS: path.join(decoyDir, "missing.json")
          } as NodeJS.ProcessEnv
        });
        expect(result.ok).toBe(true);
      } finally {
        rmSync(decoyDir, { recursive: true, force: true });
      }
    });

    it("fails clearly when neither the key nor the environment names a project", async () => {
      const noProjectFile = path.join(dir, "sa-no-project.json");
      writeFileSync(noProjectFile, JSON.stringify({ client_email: VALID_SA.client_email, private_key: VALID_SA.private_key }), "utf8");
      const result = await resolveVertexChatBackend({
        env: { GOOGLE_APPLICATION_CREDENTIALS: noProjectFile } as NodeJS.ProcessEnv
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toContain("GOOGLE_CLOUD_PROJECT");
    });
  });
});

describe("an inline key the backend cannot parse", () => {
  it("CLI-RED-3: is named without its text, so no key field is printed", async () => {
    const KEY_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
    const inline = `${JSON.stringify({ ...VALID_SA, private_key_id: KEY_ID }, null, 2).slice(0, -1)}, }`;
    const result = await resolveVertexChatBackend({ env: { OMEGA_VERTEX_SA: inline } as NodeJS.ProcessEnv });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("OMEGA_VERTEX_SA is set to a value that is not shown (it looks like key material, not a file path) but could not be parsed as JSON.");
    for (const field of [KEY_ID, VALID_SA.client_email, "MIIB"]) expect(result.reason).not.toContain(field);
  });

  it("CLI-CTL-3: an absolute path is quoted whatever characters it holds", async () => {
    const missing = "/keys/it's [prod] BEGIN.json";
    const result = await resolveVertexChatBackend({ env: { OMEGA_VERTEX_CREDS: missing } as NodeJS.ProcessEnv });
    expect(result).toEqual({ ok: false, reason: `OMEGA_VERTEX_CREDS is set to "${missing}" but no file exists at "${missing}".` });
  });
});

