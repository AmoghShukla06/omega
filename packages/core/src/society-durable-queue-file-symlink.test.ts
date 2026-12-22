import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openSocietyDurableQueueFile, societyDurableQueueDirectory } from "./society-durable-queue-file.js";

describe("society durable queue file symlink check", () => {
  it("refuses to reopen a symlink at the latest run-*.jsonl path when resume is true", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-ref1077-"));
    try {
      const target = path.join(root, "outside-secret.txt");
      writeFileSync(target, "sensitive\n", "utf8");
      const dir = societyDurableQueueDirectory(root, "soc-symlink");
      mkdirSync(dir, { recursive: true });
      const linkPath = path.join(dir, "run-000000000000001-00000000.jsonl");
      symlinkSync(target, linkPath);

      const opened = openSocietyDurableQueueFile({ societyId: "soc-symlink", resume: true, root });
      expect("error" in opened).toBe(true);
      if ("error" in opened) {
        expect(opened.error).toMatch(/symlink|non-regular|ELOOP/i);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
