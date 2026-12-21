/**
 * The Hub runner preload. `omega hub check` runs every entry's test and every recording as
 *
 *   node --import tsx --import scripts/hub/preload.mjs [--test] <file>
 *
 * and `omega hub run` (keyless) loads it too. It:
 *
 * 1. installs the test sign-in guard, unchanged (scripts/lib/no-sign-in-preload.mjs): a test that
 *    would open a browser, prompt for the macOS Keychain, or start the real `codex` or `claude` CLI
 *    fails instead, and Node children load the guard through NODE_OPTIONS;
 * 2. registers workspace resolution (resolve.mjs), so `@omega/*` packages resolve to `dist/`;
 * 3. installs the network guard from `@omega/core/testing`: anything past loopback is refused, so a
 *    keyless run cannot reach a vendor.
 *
 * Nothing here is optional or configurable: the guard is the same one every other test runner in the
 * repository loads.
 */

import "../lib/no-sign-in-preload.mjs";
import "./resolve.mjs";
const { installNetworkGuard } = await import("@omega/core/testing");

installNetworkGuard();
globalThis[Symbol.for("omega.hub.runner")] = true;
