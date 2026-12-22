import {
  listRemoteSandboxProviders,
  parseSwarmPools,
  resetRemoteSandboxProvidersForTests,
  resolveSwarmPoolDriver,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";

import { swarmWorkerEgressAllowlist } from "./egress-guard.js";
import { registerExtendedHostedSandboxProviders } from "./register-extended.js";

const CONTEXT = { swarmUrl: "https://hub.example.com/", swarmId: "swarm-a" } as const;

afterEach(() => resetRemoteSandboxProvidersForTests());

describe("swarm pools on hosted providers", () => {
  it("resolves modal and omega pools through the remote provider registry, then holds them at the gate", () => {
    resetRemoteSandboxProvidersForTests();
    const pools = parseSwarmPools({
      pools: ["modal", "omega", "e2b", "daytona"].map((driver) => ({ driver, min: 0, max: 100 })),
    });
    for (const pool of pools)
      expect(() => resolveSwarmPoolDriver(pool, CONTEXT)).toThrow(/is not registered/u);

    registerExtendedHostedSandboxProviders();
    expect(listRemoteSandboxProviders()).toEqual(["daytona", "e2b", "modal", "omega"]);
    for (const pool of pools)
      expect(() => resolveSwarmPoolDriver(pool, CONTEXT)).toThrow(/single-use tokens/u);
  });

  it("defaults a worker's egress to the hub host plus configured mirrors, with the metadata guard on", () => {
    expect(
      swarmWorkerEgressAllowlist("https://hub.example.com:8443/swarm/v1", [
        "registry.npmjs.org",
        "https://hub.example.com",
      ]),
    ).toEqual(["hub.example.com", "registry.npmjs.org"]);
    expect(swarmWorkerEgressAllowlist("https://hub.example.com", ["mirror.example.com:8080"])).toEqual([
      "hub.example.com",
      "mirror.example.com",
    ]);
    expect(() => swarmWorkerEgressAllowlist("http://169.254.169.254/")).toThrow(/refused/u);
    expect(() =>
      swarmWorkerEgressAllowlist("https://hub.example.com", ["metadata.google.internal"]),
    ).toThrow(/refused/u);
    expect(() => swarmWorkerEgressAllowlist("http://127.0.0.1:8787")).toThrow(/refused/u);
  });
});
