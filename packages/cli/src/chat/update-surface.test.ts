import { describe, expect, it, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createUpdateSlashCommand } from "./update-surface.js";

function capture() {
  let text = "";
  return {
    stdout: {
      write(value: string) {
        text += value;
        return true;
      },
    },
    text: () => text,
  };
}

describe("/update", () => {
  it("runs the update command and makes a requested channel explicit", async () => {
    const out = capture();
    const runUpdate = vi.fn(async () => 0);
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createUpdateSlashCommand({
        io: { stdout: out.stdout, env: { OMEGA_RELEASE_BASE_URL: "https://updates.example" } },
        json: false,
        runUpdate,
        detectMethod: () => ({ kind: "npm-bundle", version: "1.0.0" }),
      }),
    );

    await expect(registry.dispatch("/update --check --channel nightly", undefined)).resolves.toBe(
      true,
    );

    expect(out.text()).toContain("channel nightly");
    expect(runUpdate).toHaveBeenCalledWith(
      ["--check"],
      expect.objectContaining({
        env: expect.objectContaining({ OMEGA_RELEASE_CHANNEL: "nightly" }),
      }),
      { kind: "npm-bundle", version: "1.0.0" },
    );
  });

  it("rejects unsafe channel names before invoking the updater", async () => {
    const out = capture();
    const runUpdate = vi.fn(async () => 0);
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createUpdateSlashCommand({ io: { stdout: out.stdout }, json: false, runUpdate }),
    );

    await expect(registry.dispatch("/update --channel ../nightly", undefined)).resolves.toBe(true);

    expect(out.text()).toContain("single release-channel name");
    expect(runUpdate).not.toHaveBeenCalled();
  });
});
