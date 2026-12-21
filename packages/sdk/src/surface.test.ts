// @omega/sdk - public API surface + fresh-consumer smoke.
//
// 1. Surface lock (8G): the facade's actual runtime exports MUST equal `PUBLIC_SDK_VALUE_EXPORTS`. With
//    `surface.ts`'s compile-time binding + type checks, this makes the public API drift-proof: a rename
//    upstream breaks the build; an added/removed export without updating the manifest breaks this test.
// 2. Smoke: a governed agent is built and run THROUGH THE FACADE ALONE (no @omega/core import here),
//    proving a fresh consumer gets a working, receipt-backed runtime from the one public entrypoint.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as sdk from "./index.js";
import { defineHarness, HarnessSdkError, isHarnessSdkError, PUBLIC_SDK_VALUE_EXPORTS } from "./index.js";
import type { SdkToolDefinition } from "./index.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sdk-facade-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("@omega/sdk public surface (8G)", () => {
  it("exports exactly the manifested value surface (drift-locked)", () => {
    const runtimeValueKeys = Object.keys(sdk)
      .filter((k) => k !== "PUBLIC_SDK_VALUE_EXPORTS")
      .sort();
    expect(runtimeValueKeys).toEqual([...PUBLIC_SDK_VALUE_EXPORTS].sort());
  });

  it("does not export the deps-first harness internals; they are reached through a harness's methods", async () => {
    // These take (deps, definition) and throw when called as `fn(definition)`, so as public values
    // they only misled. The bound forms live on the handle `defineHarness` returns.
    for (const name of ["defineAgentProcess", "defineSociety", "runGovernedCommand", "defineMemoryView"]) {
      expect(Object.keys(sdk), name).not.toContain(name);
      expect(PUBLIC_SDK_VALUE_EXPORTS as readonly string[], name).not.toContain(name);
    }
    const harness = await defineHarness({ name: "sdk-internals", rootDir: scratchDir(), sandbox: "local" }).start();
    for (const method of ["defineAgentProcess", "defineSociety", "runGovernedCommand", "defineMemoryView"] as const) {
      expect(typeof harness[method], method).toBe("function");
    }
  });

  it("every manifested value is defined and of the expected kind", () => {
    for (const name of PUBLIC_SDK_VALUE_EXPORTS) {
      expect((sdk as Record<string, unknown>)[name], `missing export ${name}`).toBeDefined();
    }
    expect(typeof sdk.defineHarness).toBe("function");
    expect(typeof sdk.toManagedAgentSpec).toBe("function");
    expect(typeof sdk.HarnessSdkError).toBe("function"); // class constructor
    expect(typeof sdk.isHarnessSdkError).toBe("function");
    expect(typeof sdk.SandboxError).toBe("function");
    expect(typeof sdk.RealtimeRoomError).toBe("function");
    expect(typeof (sdk as Record<string, unknown>).DeploymentClient).toBe("function");
    expect(typeof (sdk as Record<string, unknown>).DeploymentClientError).toBe("function");
  });

  it("has no client for the hosted platform: the managed client is not part of the public SDK", () => {
    // The hosted platform's client is the Future AGI SDK (`npm i @future-agi/sdk`), not Omega. These are
    // the values the SDK used to export for it; none of them may come back through the facade.
    for (const name of [
      "OmegaClient",
      "OmegaApiError",
      "OmegaResponseValidationError",
      "isOmegaApiError",
      "OMEGA_CLIENT_SURFACE",
      "resolveOmegaClientRoute",
      "OMEGA_MANAGED_RUNS_CHANNEL_ID",
      "OMEGA_MANAGED_RUN_EVENT_TYPES",
      "OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID",
      "OMEGA_MANAGED_TASK_EVENT_TYPES",
      "sendWorkspaceApprovalDecisionCallback"
    ]) {
      expect((sdk as Record<string, unknown>)[name], `${name} must not be public`).toBeUndefined();
      expect(PUBLIC_SDK_VALUE_EXPORTS as readonly string[], name).not.toContain(name);
    }
    for (const name of Object.keys(sdk)) expect(name, "no Omega* value is exported").not.toMatch(/^(?:Omega|OMEGA_|isOmega)/);
  });

  it("exports only the package root, ./react and ./langgraph: no ./client, ./approval-callback or other subpath", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      exports?: Record<string, unknown>;
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(manifest.exports ?? {})).toEqual([".", "./react", "./langgraph"]);
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(["@omega/core", "@omega/studio-protocol"]);
  });

  it("does NOT leak the commercial control plane (daemon / managed service / billing)", () => {
    // The facade is data + define* only. Managed service/registry/executor + daemon must be absent.
    for (const forbidden of [
      "createManagedAgentService",
      "createManagedAgentRegistry",
      "createManagedAgentSpec",
      "startOsDaemon",
      "bootHarnessOs",
      "createBillingEngine"
    ]) {
      expect((sdk as Record<string, unknown>)[forbidden], `${forbidden} must not be public`).toBeUndefined();
    }
  });
});

describe("@omega/sdk fresh-consumer smoke (governed agent from the facade alone)", () => {
  it("boots a durable harness and runs a governed command to a receipt-backed promote", async () => {
    const harness = await defineHarness({ name: "facade-smoke", rootDir: scratchDir(), sandbox: "local" }).start();
    const NODE = process.execPath;
    const result = await harness.runGovernedCommand({
      setup: [{ command: NODE, args: ["-e", "require('fs').writeFileSync('ok.txt','ok')"] }],
      command: NODE,
      args: ["-e", "process.exit(require('fs').existsSync('ok.txt') ? 0 : 1)"],
      collect: ["ok.txt"],
      label: "facade-smoke"
    });
    expect(result.receipt.status).toBe("passed");
    expect(result.decision.decision).toBe("promote");
    expect(harness.os.promotion.ledger.size()).toBeGreaterThanOrEqual(1);
    await harness.stop();
  });

  it("re-exports the typed error taxonomy usably", () => {
    const err = new HarnessSdkError("invalid_config", "bad");
    expect(isHarnessSdkError(err, "invalid_config")).toBe(true);
  });

  it("names a tool definition via the public SdkToolDefinition alias and drives it", async () => {
    const harness = await defineHarness({ name: "facade-tool", rootDir: scratchDir(), sandbox: "local" }).start();
    // The SDK's tool definition type is public under the collision-free alias SdkToolDefinition.
    const def: SdkToolDefinition<{ x: number }, number> = {
      name: "inc",
      description: "adds one",
      handler: async (input) => input.x + 1
    };
    const tool = harness.defineTool(def);
    expect(tool.admitted).toBe(false); // draft (no probes)
    expect(await tool.call({ x: 41 })).toBe(42);
    await harness.stop();
  });
});

describe("SDK facade explicit sandbox requirement", () => {
  it("requires explicit sandbox selection on defineHarness and toManagedAgentSpec", () => {
    expect(() => defineHarness({ name: "implicit-local" })).toThrow(/sandbox: "container"/);
    expect(() =>
      sdk.toManagedAgentSpec(
        {
          id: "proc",
          name: "Proc",
          purpose: "Test",
          main: async () => ({ status: "completed", output: "ok" })
        },
        { accountId: "acct" }
      )
    ).toThrow(/sandboxKind: "container"/);
  });
});
