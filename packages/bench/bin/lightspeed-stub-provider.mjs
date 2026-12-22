#!/usr/bin/env node
// Kept in source so package managers can link this command before the first build.
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const entry = new URL("../dist/lightspeed-stub-provider-harness.js", import.meta.url);
try {
  statSync(entry);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  console.error(
    'Omega command is not built. Run "pnpm build" from the Omega workspace root, then retry.',
  );
  process.exit(1);
}
// Keep the built entry's main-module guard and argv intact.
process.argv[1] = fileURLToPath(entry);
await import("../dist/lightspeed-stub-provider-harness.js");
