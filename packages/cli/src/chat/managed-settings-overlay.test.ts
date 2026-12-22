import type * as Fs from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadManagedSettings,
  MANAGED_SETTINGS_ENV_VAR,
  setManagedSettingsSystemPathForTests,
} from "./managed-settings.js";

// Only a file that root owns counts as an overlay, and a test does not run as root.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  return {
    ...fs,
    statSync: (file: string) => {
      const stat = fs.statSync(file);
      return String(file).endsWith("overlay.json")
        ? Object.assign(stat, { uid: 0, mode: 0o100644 })
        : stat;
    },
  };
});

const cleanupDirs: string[] = [];

afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const dir of cleanupDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function load(system: object | undefined, overlay: object) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-managed-overlay-"));
  cleanupDirs.push(dir);
  const systemPath = path.join(dir, "system.json");
  const overlayPath = path.join(dir, "overlay.json");
  if (system !== undefined) await writeFile(systemPath, JSON.stringify(system), "utf8");
  await writeFile(overlayPath, JSON.stringify(overlay), "utf8");
  setManagedSettingsSystemPathForTests(systemPath);
  return loadManagedSettings({ [MANAGED_SETTINGS_ENV_VAR]: overlayPath }).settings;
}

describe("tools.allow in a managed settings overlay", () => {
  const overlay = { tools: { allow: ["shell"], deny: ["shell:wget*"] } };

  it("adds no allow rule to the system file, and still adds its deny rules", async () => {
    const without = await load({ modes: { disableBypassMode: true } }, overlay);
    expect(without.tools).toEqual({ deny: ["shell:wget*"] });
    const own = await load({ tools: { allow: ["shell:npm ci"] } }, overlay);
    expect(own.tools).toEqual({ allow: ["shell:npm ci"], deny: ["shell:wget*"] });
  });

  it("is read as written when there is no system file", async () => {
    expect((await load(undefined, overlay)).tools).toEqual(overlay.tools);
  });
});
