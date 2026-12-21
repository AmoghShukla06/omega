import { describe, expect, it } from "vitest";

import type { HarnessOs } from "../../harness-os-runtime.js";
import type { SandboxProvider } from "../../harness-os-sandbox.js";
import { HarnessSdkError } from "./errors.js";
import {
  errorMessageOf,
  isSandboxProvider,
  requireArtifacts,
  resolveBudget,
  resolveSandboxProvider,
  toAntiTheaterPolicy,
  validateConfig
} from "./internal.js";

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HarnessSdkError);
    return (error as HarnessSdkError).code;
  }
  throw new Error("expected HarnessSdkError");
}

const provider = { kind: "custom", createWorkspace: async () => ({}), exec: async () => ({}) } as unknown as SandboxProvider;

describe("validateConfig", () => {
  it("accepts a minimal config and the documented options", () => {
    expect(() => validateConfig({ name: "h" } as never)).toThrow(/sandbox is required/i);
    expect(() => validateConfig({ name: "h", sandbox: "local" } as never)).not.toThrow();
    expect(() => validateConfig({ name: "h", rootDir: "/tmp/x", rootLock: false, sandbox: "local" } as never)).not.toThrow();
    expect(() => validateConfig({ name: "h", rootLock: { takeOver: true }, sandbox: provider } as never)).not.toThrow();
    expect(() => validateConfig({ sandbox: "local", name: "h", oracles: [{ id: "o", run: () => undefined }] } as never)).not.toThrow();
  });

  it.each([
    ["not an object", null],
    ["blank name", { name: "  " }],
    ["numeric name", { name: 5 }],
    ["blank rootDir", { name: "h", rootDir: " " }],
    ["rootLock true", { name: "h", rootLock: true }],
    ["rootLock array", { name: "h", rootLock: [] }],
    ["rootLock null", { name: "h", rootLock: null }],
    ["rootLock takeOver type", { name: "h", rootLock: { takeOver: "yes" } }],
    ["unknown sandbox string", { name: "h", sandbox: "vm" }],
    ["sandbox object without exec", { name: "h", sandbox: { kind: "x", createWorkspace: () => 1 } }],
    ["oracles not an array", { name: "h", oracles: {} }],
    ["oracle without id", { name: "h", oracles: [{ run: () => 1 }] }],
    ["oracle without run", { name: "h", oracles: [{ id: "o" }] }],
    ["null oracle", { name: "h", oracles: [null] }]
  ])("refuses %s as invalid_config", (_name, config) => {
    expect(codeOf(() => validateConfig(config as never))).toBe("invalid_config");
  });

  describe("container sandbox", () => {
    it("refuses an unknown workspaceDeletion mode", () => {
      expect(codeOf(() => validateConfig({ name: "h", sandbox: "container", container: { workspaceDeletion: { mode: "yolo" } } } as never))).toBe("invalid_config");
    });

    it("dedicated-uid needs Linux, a positive in-range uid, and a canonical absolute marker path", () => {
      const base = { mode: "dedicated-uid", expectedUid: 1000, deploymentMarkerPath: "/etc/omega/marker" };
      const attempt = (deletion: Record<string, unknown>) => () => validateConfig({ name: "h", sandbox: "container", container: { workspaceDeletion: deletion } } as never);
      if (process.platform !== "linux") {
        expect(codeOf(attempt(base))).toBe("invalid_config");
        return;
      }
      expect(attempt(base)).not.toThrow();
      for (const bad of [
        { ...base, expectedUid: 0 },
        { ...base, expectedUid: -4 },
        { ...base, expectedUid: 1.5 },
        { ...base, expectedUid: 0x80000000 },
        { ...base, deploymentMarkerPath: "relative/marker" },
        { ...base, deploymentMarkerPath: "/etc/../etc/marker" },
        { ...base, deploymentMarkerPath: "/etc/omega/\0marker" },
        { ...base, deploymentMarkerPath: "" }
      ]) {
        expect(codeOf(attempt(bad))).toBe("invalid_config");
      }
    });

    it("portable mode is accepted on non-Windows hosts", () => {
      if (process.platform === "win32") return;
      expect(() => validateConfig({ name: "h", sandbox: "container", container: { workspaceDeletion: { mode: "portable" } } } as never)).not.toThrow();
    });
  });
});

describe("sandbox selection", () => {
  it("isSandboxProvider needs kind, createWorkspace and exec", () => {
    expect(isSandboxProvider(provider)).toBe(true);
    expect(isSandboxProvider({ kind: "x", exec: () => 1 })).toBe(false);
    expect(isSandboxProvider({ createWorkspace: () => 1, exec: () => 1 })).toBe(false);
    expect(isSandboxProvider(null)).toBe(false);
  });

  it("local (the default) reuses the runtime's own provider instance; a custom provider is used as-is", () => {
    const os = { sandbox: { kind: "runtime-local" } } as unknown as HarnessOs;
    expect(resolveSandboxProvider({ name: "h" } as never, os)).toBe(os.sandbox);
    expect(resolveSandboxProvider({ name: "h", sandbox: "local" } as never, os)).toBe(os.sandbox);
    expect(resolveSandboxProvider({ name: "h", sandbox: provider } as never, os)).toBe(provider);
  });

  it("a container provider that cannot be constructed surfaces as sandbox_unavailable with the cause", () => {
    const os = { sandbox: {} } as unknown as HarnessOs;
    let error: unknown;
    try {
      resolveSandboxProvider({ name: "h", sandbox: "container", container: { runtime: "/definitely/not/a/runtime", image: "" } } as never, os);
    } catch (caught) {
      error = caught;
    }
    // Either construction is lazy (no throw) or it is refused as sandbox_unavailable - never another error type.
    if (error !== undefined) {
      expect((error as HarnessSdkError).code).toBe("sandbox_unavailable");
      expect((error as Error).message).toMatch(/^Container sandbox unavailable: /u);
    }
  });
});

describe("policy and budget mapping", () => {
  it("toAntiTheaterPolicy maps only the fields that were set and yields undefined for none", () => {
    expect(toAntiTheaterPolicy(undefined)).toBeUndefined();
    expect(toAntiTheaterPolicy({} as never)).toBeUndefined();
    expect(toAntiTheaterPolicy({ minTrustTier: "strong", maxReceiptAgeMs: 5, allowBenchmarkGold: false, allowPrivateData: true, allowSelfAuthoredGrader: false, releaseTier: "x" } as never)).toEqual({
      minTrustTier: "strong", maxReceiptAgeMs: 5, allowBenchmarkGold: false, allowPrivateData: true, allowSelfAuthoredGrader: false
    });
    expect(toAntiTheaterPolicy({ allowBenchmarkGold: false } as never)).toEqual({ allowBenchmarkGold: false });
  });

  it("resolveBudget merges a per-process override over the defaults and kills on breach unless told otherwise", () => {
    expect(resolveBudget(undefined, undefined)).toEqual({ policy: { killOnBudgetExceeded: true } });
    expect(resolveBudget({ maxCostUsd: 1, maxTokens: 100 }, { maxTokens: 5, maxWallMs: 9 })).toEqual({
      budget: { maxCostUsd: 1, maxTokens: 5, maxWallMs: 9 },
      policy: { killOnBudgetExceeded: true }
    });
    expect(resolveBudget({ maxCostUsd: 1, killOnExceeded: false }, undefined).policy.killOnBudgetExceeded).toBe(false);
    expect(resolveBudget({ killOnExceeded: false }, { killOnExceeded: true }).policy.killOnBudgetExceeded).toBe(true);
    expect(resolveBudget({ maxCostUsd: 0 }, undefined).budget).toEqual({ maxCostUsd: 0 });
  });
});

describe("small helpers", () => {
  it("requireArtifacts returns the FS or throws artifacts_unavailable naming the durability", () => {
    const fs = { put: () => 1 };
    expect(requireArtifacts({ artifacts: fs } as never)).toBe(fs);
    expect(codeOf(() => requireArtifacts({ artifacts: undefined, durable: false } as never))).toBe("artifacts_unavailable");
  });

  it("errorMessageOf takes an Error's message and stringifies anything else", () => {
    expect(errorMessageOf(new Error("boom"))).toBe("boom");
    expect(errorMessageOf("plain")).toBe("plain");
    expect(errorMessageOf({ a: 1 })).toBe("[object Object]");
    expect(errorMessageOf(undefined)).toBe("undefined");
  });
});
