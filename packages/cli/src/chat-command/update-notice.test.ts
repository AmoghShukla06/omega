import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { maybeShowChatUpdateNotice } from "./update-notice.js";

const maybeShowUpdateNotice = vi.fn();
vi.mock("../update/update-command.js", () => ({ maybeShowUpdateNotice }));

describe("chat update notice", () => {
  const roots: string[] = [];
  afterEach(() => {
    maybeShowUpdateNotice.mockReset();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("still checks for updates when telemetry is disabled", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-update-notice-"));
    roots.push(home);
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ telemetry: false }), "utf8");
    const env = { OMEGA_HOME: home };
    const io = { env, workspace: home };

    await maybeShowChatUpdateNotice([], io);

    expect(maybeShowUpdateNotice).toHaveBeenCalledWith(io, home, env);
  });
});
