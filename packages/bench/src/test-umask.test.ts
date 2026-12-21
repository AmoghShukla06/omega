import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// under Ubuntu's default umask 0002 the bench fixtures were group-writable and the official-results
// readers refused them. vitest.umask.setup.ts masks the group and other write bits for every bench test file.
describe.skipIf(process.platform === "win32")("bench test umask", () => {
  it("writes fixture files and directories without group or other write bits", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-bench-umask-"));
    try {
      const file = path.join(root, "artifact.json");
      await writeFile(file, "{}\n", "utf8");
      expect((await stat(file)).mode & 0o022).toBe(0);
      expect((await stat(root)).mode & 0o022).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
