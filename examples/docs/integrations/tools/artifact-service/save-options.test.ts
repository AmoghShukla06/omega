// ArtifactSaveOptions.mimeType: option, then part, then text/plain or application/octet-stream;
// a blank value throws before a version is allocated.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactService, createArtifactFs } from "@omega/core";
import { main } from "./save-options.ts";

function tempBase(t: { after: (fn: () => void) => void }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omega-artifact-service-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test("mimeType overrides the default; the defaults follow the content; blank throws", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(tempBase(t)), [
    "plain.txt: text/plain",
    "raw.bin: application/octet-stream",
    "totals.csv: text/csv",
    'mimeType " ": Artifact mimeType must be a non-empty string without NUL.',
    "after the failed save: []"
  ]);
});

test("a part's own mimeType applies when the option is omitted, and the option is declared over it", async (t) => {
  const artifacts = new ArtifactService(createArtifactFs({ root: join(tempBase(t), "artifacts") }));
  const scope = { appName: "a", sessionId: "s" };
  const part = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
  await artifacts.save(scope, "logo", part);
  assert.equal((await artifacts.load(scope, "logo"))?.mimeType, "image/png");
  await artifacts.save(scope, "logo", part, { mimeType: "application/x-test" });
  const declared = await artifacts.load(scope, "logo");
  assert.equal(declared?.declaredMimeType, "application/x-test");
  assert.equal(declared?.mimeType, "image/png", "PNG bytes keep their detected type");
  assert.deepEqual(await artifacts.listVersions(scope, "logo"), [0, 1]);
});
