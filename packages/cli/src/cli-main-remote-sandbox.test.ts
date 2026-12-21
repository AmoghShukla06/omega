import { afterEach, describe, expect, it } from "vitest";
import { listRemoteSandboxProviders, resetRemoteSandboxProvidersForTests } from "@omega/core";
import { main } from "./cli-main.js";

describe("omega CLI entry and sandbox.mode 'remote'", () => {
  afterEach(() => resetRemoteSandboxProvidersForTests());

  it("registers all hosted providers so remote specs can use each supported backend", async () => {
    resetRemoteSandboxProvidersForTests();
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await main(["--help"]);
    } finally {
      process.stdout.write = write;
    }
    expect(listRemoteSandboxProviders()).toEqual(["daytona", "e2b", "modal", "omega"]);
  });
});
