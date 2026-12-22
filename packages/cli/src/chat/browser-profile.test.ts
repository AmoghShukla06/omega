import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createChatBrowserProfile } from "./browser-profile.js";

const roots: string[] = [];

describe("chat browser profiles", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("stores a workspace profile in a private Omega directory and reloads it", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-browser-workspace-"));
    roots.push(home, workspace);
    const profile = createChatBrowserProfile("workspace", { OMEGA_HOME: home }, workspace)!;

    expect(profile.save({ cookies: [{ name: "sid", value: "session" }] })).toBe(true);
    expect(profile.load()).toEqual({ cookies: [{ name: "sid", value: "session" }] });
    expect(statSync(path.dirname(profile.path)).mode & 0o077).toBe(0);
    expect(statSync(profile.path).mode & 0o077).toBe(0);
    expect(readFileSync(profile.path, "utf8")).toContain('"sid"');
  });

  it("does not read a symlink or a group-readable profile", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-browser-workspace-"));
    const outside = mkdtempSync(path.join(tmpdir(), "omega-browser-outside-"));
    roots.push(home, workspace, outside);
    const profile = createChatBrowserProfile("work", { OMEGA_HOME: home }, workspace)!;
    expect(profile.save({ cookies: [] })).toBe(true);
    chmodSync(profile.path, 0o644);
    expect(profile.load()).toBeUndefined();
    expect(existsSync(outside)).toBe(true);
  });

  it("clears only the selected profile", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-browser-workspace-"));
    roots.push(home, workspace);
    const profile = createChatBrowserProfile("work", { OMEGA_HOME: home }, workspace)!;
    expect(profile.clear()).toBe(false);
    expect(profile.save({ origins: [] })).toBe(true);
    expect(profile.clear()).toBe(true);
    expect(profile.load()).toBeUndefined();
  });
});
