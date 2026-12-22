import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkStartupStateDirDoctorRow,
  checkStateDirWritable,
  formatStartupPreflightFailure,
  resolveStartupTlsEndpoint,
  runStartupPreflight,
} from "./startup-preflight.js";

describe("checkStateDirWritable", () => {
  it("passes for a writable OMEGA_HOME without creating missing subdirectories", () => {
    const base = mkdtempSync(path.join(tmpdir(), "omega-preflight-"));
    try {
      const missingNested = path.join(base, "not-created-yet", "state");
      const res = checkStateDirWritable({ OMEGA_HOME: missingNested });
      expect(res.writable).toBe(true);
      expect(res.path).toBe(missingNested);
      expect(res.checkedPath).toBe(base);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("reports unwritable state folders cleanly via accessCheck seam", () => {
    const res = checkStateDirWritable(
      { OMEGA_HOME: "/readonly/omega-home" },
      {
        existsCheck: (dir) => dir === "/readonly/omega-home",
        accessCheck: () => {
          throw new Error("EACCES: permission denied");
        },
      },
    );
    expect(res.writable).toBe(false);
    expect(res.checkedPath).toBe("/readonly/omega-home");
    expect(res.error).toContain("EACCES");
  });
});

describe("resolveStartupTlsEndpoint", () => {
  it("resolves vendor HTTPS endpoints and custom HTTPS base URLs", () => {
    expect(resolveStartupTlsEndpoint({ backend: "openai", env: {} })).toBe(
      "https://api.openai.com/v1/models",
    );
    expect(resolveStartupTlsEndpoint({ backend: "anthropic", env: {} })).toBe(
      "https://api.anthropic.com/v1/models",
    );
    expect(
      resolveStartupTlsEndpoint({
        backend: "gateway",
        env: { OMEGA_MODEL_BASE_URL: "https://gw.example.test/v1" },
      }),
    ).toBe("https://gw.example.test/v1");
  });

  it("skips local/offline backends, non-HTTPS endpoints, and OMEGA_OFFLINE=1", () => {
    expect(resolveStartupTlsEndpoint({ backend: "echo", env: {} })).toBeUndefined();
    expect(resolveStartupTlsEndpoint({ backend: "ollama", env: {} })).toBeUndefined();
    expect(
      resolveStartupTlsEndpoint({ endpointUrl: "http://127.0.0.1:11434/v1", env: {} }),
    ).toBeUndefined();
    expect(
      resolveStartupTlsEndpoint({ backend: "openai", env: { OMEGA_OFFLINE: "1" } }),
    ).toBeUndefined();
  });
});

describe("runStartupPreflight", () => {
  it("succeeds when state dir is writable and TLS HEAD receives any HTTP response (e.g. 401)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-preflight-ok-"));
    try {
      const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
      const res = await runStartupPreflight({
        env: { OMEGA_HOME: home },
        backend: "openai",
        checkTls: true,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(res.ok).toBe(true);
      expect(res.stateDir.writable).toBe(true);
      expect(res.tls).toEqual({
        status: "ok",
        endpoint: "https://api.openai.com/v1/models",
        httpStatus: 401,
      });
      expect(res.issues).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("returns the redacted TLS setup card on certificate verification errors without leaking the endpoint", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-preflight-tls-"));
    try {
      const cause = Object.assign(new Error("self-signed certificate"), {
        code: "DEPTH_ZERO_SELF_SIGNED_CERT",
      });
      const fetchMock = vi.fn(async () => {
        throw new TypeError("fetch failed", { cause });
      });
      const res = await runStartupPreflight({
        env: { OMEGA_HOME: home },
        endpointUrl: "https://private-corp-gateway.example.test/v1",
        checkTls: true,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(res.ok).toBe(false);
      expect(res.tls.status).toBe("tls-error");
      expect(res.issues[0]?.code).toBe("tls-certificate-error");
      const formatted = formatStartupPreflightFailure(res);
      expect(formatted).toContain(
        "Startup failed: Omega could not verify the selected provider endpoint's TLS certificate.",
      );
      expect(formatted).toContain("NODE_EXTRA_CA_CERTS");
      expect(formatted).toContain("Details withheld.");
      expect(formatted).not.toContain("private-corp-gateway.example.test");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports both unwritable state dir and unreachable endpoint cleanly", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 203.0.113.10:443");
    });
    const res = await runStartupPreflight({
      env: { OMEGA_HOME: "/locked/omega" },
      backend: "anthropic",
      checkTls: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
      existsCheck: () => true,
      accessCheck: () => {
        throw new Error("EACCES");
      },
    });
    expect(res.ok).toBe(false);
    expect(res.issues.map((i) => i.code)).toEqual([
      "state-dir-not-writable",
      "endpoint-unreachable",
    ]);
    const formatted = formatStartupPreflightFailure(res);
    expect(formatted).toContain("state folder is not writable");
    expect(formatted).toContain("OMEGA_HOME");
    expect(formatted).toContain("couldn't reach the selected provider endpoint over HTTPS");
  });

  it("emits no doctor state-dir row when OMEGA_HOME is writable", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-preflight-doc-"));
    try {
      expect(checkStartupStateDirDoctorRow({ OMEGA_HOME: home })).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
