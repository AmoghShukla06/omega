import { defineConfig } from "vitest/config";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
export default withQuarantine(import.meta.url, defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Core's setup: keyless env and the sign-in guard (no test may open a browser, read the Keychain or
    // start a real codex/claude).
    setupFiles: ["../core/vitest.setup.ts"],
    // The default `forks` pool ends this suite with an unhandled `ERR_IPC_CHANNEL_CLOSED` from tinypool's
    // teardown (a worker's IPC channel is gone while the pool is still sending to it), reproduced 3/3 on
    // 2026-09-02 with every test green — the last file reported is memory-expired-purge.test.ts. Under
    // `threads` the same 100 files pass 3/3 with a clean exit. Only memory-file-concurrency.test.ts spawns
    // children (plain node processes, outside the pool) and nothing calls process.exit, so this is the
    // runner's transport, not a product behaviour;
    // the pool is pinned here so `pnpm verify` reports test results rather than the runner's own exit.
    pool: "threads"
  }
}));
