// Fix for "Local workspace base must be a real non-symlink directory": give the governed runtime a
// workspace base resolved with realpathSync. Its default is os.tmpdir(), and /tmp is a symlink on macOS.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHarness } from "@omega/core";

export async function main(stateDir: string) {
  const workspaces = realpathSync(mkdtempSync(join(tmpdir(), "omega-workspaces-"))); // (1)
  const harness = await defineHarness({
    name: "desk",
    rootDir: stateDir,
    sandboxOptions: { baseDir: workspaces },
    sandbox: "local" // (2)
  }).start();
  try {
    const writer = harness.defineAgentProcess({ name: "writer", main: async () => "done" });
    const result = await writer.start();
    return result.record.status;
  } finally {
    await harness.stop();
  }
}
