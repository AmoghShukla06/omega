import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type Vitest } from "vitest/node";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
// Ink TUI and hub files that starve each other's input/render turns and runtime polling when they share the host with
// other workers. The package's own `test` script has always run them one at a time after the rest; the "serial" project
// below gives a plain `vitest run` the same order, so a full run neither hangs on them nor needs the script.
const SERIAL = [
  "src/chat/tui/App.test.tsx",
  "src/chat/tui/live-controller.test.ts",
  "src/chat/tui/components/ApiKeyOverlay.test.tsx",
  "src/chat/tui/components/ModelPicker.test.tsx",
  "src/chat/tui/components/CommandPalette.test.tsx",
  "src/hub/hub-check.test.ts"
];

// With --shard, vitest shards each project on its own and stops with an error when one has fewer files than there are
// shards, after the "cli" files have passed and before any SERIAL file has run. This lets a shard have no SERIAL file, so
// the shards together run every file once. vitest makes the sequencer only after it has found at least one file, so a
// filter that matches nothing still fails in every shard.
const sharded = process.argv.some((arg) => /^--shard(?:=|$)/.test(arg));
class ShardSequencer extends BaseSequencer {
  constructor(vitest: Vitest) {
    super(vitest);
    vitest.config.passWithNoTests = true;
  }
}

export default withQuarantine(import.meta.url, defineConfig({
  test: {
    // Credentials in the shell must never opt a contributor run into live spending.
    // The separately selected vitest.live.config.ts keeps the live suite discoverable.
    exclude: [...configDefaults.exclude, "**/*.live.test.ts"],
    // Half the host's cores. The process-heavy files that starve under fan-out run in the serial project instead; a
    // fixed 2 workers made a full run of about 1500 files take about two hours.
    maxWorkers: "50%",
    ...(sharded ? { sequence: { sequencer: ShardSequencer } } : {}),
    minWorkers: 1,
    pool: "forks",
    // Keyless: core's setup removes the Future AGI variables before any test file loads, so no runtime
    // a test builds traces to the real platform with a developer's own keys.
    // The home-write guard (core's vitest.home-guard.ts) fails a test that writes Omega's state under the HOME it
    // started with.
    // The cli's own setup answers `omega init`'s pnpm probe with the pinned version, in-process only; a child process
    // asks the pnpm on its PATH, so WDB-008 puts a stub pnpm first there.
    setupFiles: ["../core/vitest.setup.ts", "../core/vitest.home-guard.ts", "./vitest.setup.ts"],
    projects: [
      { extends: true, test: { name: "cli", exclude: [...configDefaults.exclude, "**/*.live.test.ts", "**/bin/**/*.test.mjs", ...SERIAL] } },
      // Runs after the "cli" project, in one fork, one file at a time.
      { extends: true, test: { name: "cli-serial", include: SERIAL, poolOptions: { forks: { singleFork: true } }, sequence: { groupOrder: 1 } } }
    ]
  }
}));
