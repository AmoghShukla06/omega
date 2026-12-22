import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveVertexServiceAccount } from "./vertex-service-account.js";

const VALID_SA = {
  type: "service_account",
  project_id: "my-gcp-project",
  private_key_id: "abc123",
  private_key: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
  client_email: "omega-vertex@my-gcp-project.iam.gserviceaccount.com",
  token_uri: "https://oauth2.googleapis.com/token"
};

describe("resolveVertexServiceAccount", () => {
  it("is empty", () => {
    expect(resolveVertexServiceAccount("").ok).toBe(false);
    expect(resolveVertexServiceAccount("   ")).toMatchObject({ ok: false, reason: "is empty." });
  });

  it("parses inline JSON and surfaces the key's own project_id", () => {
    const result = resolveVertexServiceAccount(JSON.stringify(VALID_SA));
    expect(result).toMatchObject({
      ok: true,
      serviceAccount: {
        client_email: VALID_SA.client_email,
        private_key: VALID_SA.private_key,
        token_uri: VALID_SA.token_uri
      },
      projectId: "my-gcp-project"
    });
  });

  it("rejects malformed inline JSON with a clear reason", () => {
    expect(resolveVertexServiceAccount("{not json")).toMatchObject({
      ok: false,
      reason: "could not be parsed as JSON."
    });
  });

  it("rejects a JSON value that is not an object", () => {
    // Only a `{...}`-shaped string is tried as inline JSON (the SA-detection heuristic); anything
    // else is tried as a path, so a bare array is rejected as neither.
    expect(resolveVertexServiceAccount("[1,2,3]")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("neither JSON nor an absolute file path")
    });
    expect(resolveVertexServiceAccount('{"a":1}')).toMatchObject({
      ok: false,
      reason: expect.stringContaining("client_email/private_key")
    });
  });

  it("rejects JSON missing client_email/private_key", () => {
    expect(resolveVertexServiceAccount(JSON.stringify({ project_id: "p" }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("client_email/private_key")
    });
  });

  it("rejects a relative or otherwise non-JSON, non-absolute-path string", () => {
    expect(resolveVertexServiceAccount("relative/path.json")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("neither JSON nor an absolute file path")
    });
  });

  it("rejects a nonexistent absolute path", () => {
    expect(resolveVertexServiceAccount("/no/such/vertex-sa.json")).toMatchObject({
      ok: false,
      reason: 'no file exists at "/no/such/vertex-sa.json".'
    });
  });

  describe("with a real file on disk", () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-sa-"));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("reads and parses a valid service-account key file by absolute path", () => {
      const file = path.join(dir, "sa.json");
      writeFileSync(file, JSON.stringify(VALID_SA), "utf8");
      const result = resolveVertexServiceAccount(`  ${file}  `);
      expect(result).toMatchObject({
        ok: true,
        serviceAccount: { client_email: VALID_SA.client_email, private_key: VALID_SA.private_key },
        projectId: "my-gcp-project"
      });
    });

    it("rejects a path pointing at a directory", () => {
      expect(resolveVertexServiceAccount(dir)).toMatchObject({
        ok: false,
        reason: `"${dir}" is not a file.`
      });
    });

    it("rejects a file that is not valid JSON", () => {
      const file = path.join(dir, "sa.json");
      writeFileSync(file, "not json at all", "utf8");
      expect(resolveVertexServiceAccount(file)).toMatchObject({
        ok: false,
        reason: `"${file}" could not be parsed as JSON.`
      });
    });

    it("rejects a file whose JSON has no service-account fields (e.g. a bare array)", () => {
      const file = path.join(dir, "sa.json");
      writeFileSync(file, "[1,2,3]", "utf8");
      expect(resolveVertexServiceAccount(file)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("client_email/private_key")
      });
    });

    it("rejects a JSON primitive (not an object at all)", () => {
      const file = path.join(dir, "sa.json");
      writeFileSync(file, "42", "utf8");
      expect(resolveVertexServiceAccount(file)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("not a JSON object")
      });
    });
  });
});

describe("the key's private_key_id", () => {
  const KEY_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
  const KEY = { ...VALID_SA, private_key_id: KEY_ID };

  it("CLI-RED-1: is passed on with the key, so core can mask it in a refused token exchange", () => {
    const result = resolveVertexServiceAccount(JSON.stringify(KEY));
    expect(result).toMatchObject({ ok: true, serviceAccount: { private_key_id: KEY_ID } });
  });

  it("CLI-RED-2: inline key text that is not JSON is named without its text", () => {
    for (const raw of [`'${JSON.stringify(KEY)}'`, `key=${JSON.stringify(KEY)}`, `x${JSON.stringify(KEY, null, 2)}`]) {
      const result = resolveVertexServiceAccount(raw);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("a value that is not shown (it looks like key material, not a file path) is neither JSON nor an absolute file path.");
      for (const field of [KEY_ID, KEY.client_email, "MIIB"]) expect(result.reason).not.toContain(field);
    }
  });

  it("CLI-CTL-1: a relative path is quoted, so the operator sees which path was wrong", () => {
    expect(resolveVertexServiceAccount("keys/sa.json")).toMatchObject({
      ok: false,
      reason: '"keys/sa.json" is neither JSON nor an absolute file path.'
    });
  });
});
