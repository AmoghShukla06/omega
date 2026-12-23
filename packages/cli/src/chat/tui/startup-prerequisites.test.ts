import { describe, expect, it } from "vitest";
import type { ManagedTuiClient } from "./managed-controller.js";
import { loadTuiLaunchPrerequisites } from "./startup-prerequisites.js";

describe("loadTuiLaunchPrerequisites", () => {
  it("starts managed health and connect-store loading before awaiting either result", async () => {
    const client = {} as ManagedTuiClient;
    let releaseManaged!: (value: ManagedTuiClient) => void;
    let releaseConnect!: (value: undefined) => void;
    let connectStarted = false;

    const prerequisites = loadTuiLaunchPrerequisites(
      () =>
        new Promise<ManagedTuiClient>((resolve) => {
          releaseManaged = resolve;
        }),
      () => {
        connectStarted = true;
        return new Promise<undefined>((resolve) => {
          releaseConnect = resolve;
        });
      },
    );

    expect(connectStarted).toBe(true);
    releaseManaged(client);
    releaseConnect(undefined);
    await expect(prerequisites).resolves.toEqual({
      managedClient: client,
      connectConfig: undefined,
    });
  });
});
