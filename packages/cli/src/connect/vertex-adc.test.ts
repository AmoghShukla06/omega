import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGoogleAdcTokenSource,
  exchangeGoogleAdcRefreshToken,
  googleAdcPath,
  readGoogleAdcAuthorizedUser,
  resolveGoogleAdcCredential,
} from "./vertex-adc.js";

const ADC = {
  type: "authorized_user",
  client_id: "fixture-client.apps.googleusercontent.com",
  client_secret: "fixture-client-secret",
  refresh_token: "fixture-refresh-token",
  quota_project_id: "fixture-project",
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Google Vertex gcloud ADC sign-in", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reads an authorized-user application default credential without modifying the file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-adc-"));
    dirs.push(dir);
    const config = path.join(dir, "gcloud");
    const adcPath = path.join(config, "application_default_credentials.json");
    // The resolver honors CLOUDSDK_CONFIG and never writes the foreign credential file.
    const fileDir = path.dirname(adcPath);
    mkdirSync(fileDir, { recursive: true });
    writeFileSync(adcPath, JSON.stringify(ADC));
    const before = readFileSync(adcPath, "utf8");
    const result = readGoogleAdcAuthorizedUser({ CLOUDSDK_CONFIG: config } as NodeJS.ProcessEnv);
    expect(result).toMatchObject({ ok: true, path: adcPath });
    expect(readFileSync(adcPath, "utf8")).toBe(before);
    expect(googleAdcPath({ CLOUDSDK_CONFIG: config } as NodeJS.ProcessEnv)).toBe(adcPath);
  });

  it("exchanges the ADC refresh token with the embedded public client registration", async () => {
    let body = "";
    const result = await exchangeGoogleAdcRefreshToken({
      credential: {
        type: "authorized_user",
        clientId: ADC.client_id,
        clientSecret: ADC.client_secret,
        refreshToken: ADC.refresh_token,
      },
      fetch: (async (_url, init) => {
        body = String(init?.body);
        return response({
          access_token: "adc-access",
          refresh_token: "adc-refresh-rotated",
          expires_in: 1800,
        });
      }) as typeof fetch,
      now: () => 10_000,
    });
    const params = new URLSearchParams(body);
    expect(params.get("grant_type")).toBe("refresh_token");
    expect(params.get("client_id")).toBe(ADC.client_id);
    expect(params.get("client_secret")).toBe(ADC.client_secret);
    expect(params.get("refresh_token")).toBe(ADC.refresh_token);
    expect(result).toEqual({
      accessToken: "adc-access",
      refreshToken: "adc-refresh-rotated",
      expiresAt: 1_810_000,
    });
  });

  it("imports the fixture, prefills gcloud project, and caches then refreshes the bearer token", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-adc-"));
    dirs.push(dir);
    const config = path.join(dir, "gcloud");
    const adcPath = path.join(config, "application_default_credentials.json");
    mkdirSync(config, { recursive: true });
    writeFileSync(adcPath, JSON.stringify(ADC));
    let tokenCalls = 0;
    const fetch = (async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://oauth2.googleapis.com/token");
      expect(String(init?.body)).toContain("fixture-refresh-token");
      tokenCalls += 1;
      return response({ access_token: `access-${tokenCalls}`, expires_in: 3600 });
    }) as typeof globalThis.fetch;
    let clock = 1_000;
    const imported = await resolveGoogleAdcCredential({
      env: { CLOUDSDK_CONFIG: config } as NodeJS.ProcessEnv,
      fetch,
      now: () => clock,
      execGcloud: async (args) => (args[0] === "config" ? "fixture-project" : ""),
    });
    expect(imported).toMatchObject({ ok: true, projectId: "fixture-project", path: adcPath });
    if (!imported.ok) return;
    const source = createGoogleAdcTokenSource({
      env: { CLOUDSDK_CONFIG: config } as NodeJS.ProcessEnv,
      fetch,
      now: () => clock,
      initialAccessToken: imported.token.accessToken,
      initialExpiresAt: imported.token.expiresAt,
    });
    expect(await source()).toBe("access-1");
    expect(await source()).toBe("access-1");
    expect(tokenCalls).toBe(1);
    clock = imported.token.expiresAt + 1;
    expect(await source()).toBe("access-2");
    expect(tokenCalls).toBe(2);
  });

  it("falls back to gcloud print-access-token when the ADC file is unavailable", async () => {
    const calls: string[][] = [];
    const result = await resolveGoogleAdcCredential({
      env: { CLOUDSDK_CONFIG: "/does-not-exist" } as NodeJS.ProcessEnv,
      now: () => 500,
      execGcloud: async (args) => {
        calls.push([...args]);
        return args[0] === "auth" ? "gcloud-access-token" : "gcloud-project";
      },
    });
    expect(result).toMatchObject({ ok: true, projectId: "gcloud-project" });
    expect(calls).toEqual([
      ["auth", "application-default", "print-access-token"],
      ["config", "get-value", "project"],
    ]);
  });
});
