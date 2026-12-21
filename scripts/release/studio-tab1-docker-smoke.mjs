#!/usr/bin/env node
// Docker-enabled CI smoke test for the Studio guide's Tab 1 project ("Local Omega Agent"):
// delegates to starter-release-gate.mjs for `studio-tab1`, verifying install.sh install,
// `npm init -y && npm install @future-agi/omega-core`, `omega deploy --local-docker`, `/health`,
// first documented request (`POST /studio/v1/runs`), second-revision deploy + post-cutover request,
// and full Docker cleanup afterward.
//
//   node scripts/release/studio-tab1-docker-smoke.mjs --release <build-release out> --bundle packages/cli/dist-bundle [--work <dir>] [--registry <url>]

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  TAB1_STUDIO_MANIFEST,
  runStarterReleaseGate,
  tab1AgentSource,
} from "./starter-release-gate.mjs";

export { TAB1_STUDIO_MANIFEST, tab1AgentSource };

/** Run the local-Docker smoke and release gate for the Studio Tab 1 `order-support` starter. */
export async function runStudioTab1DockerSmoke({
  releaseDir,
  bundle,
  work,
  registry,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  const result = await runStarterReleaseGate({
    releaseDir,
    bundle,
    work,
    registry,
    starterIds: ["studio-tab1"],
    log,
  });
  const starter = result.starters[0];
  return {
    version: result.cliVersion,
    baseUrl: starter.revision2.baseUrl,
    health: starter.revision2.health,
    starter,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      release: { type: "string" },
      bundle: { type: "string" },
      work: { type: "string" },
      registry: { type: "string" },
    },
  });
  if (!values.release || !values.bundle) {
    process.stderr.write(
      "Usage: node scripts/release/studio-tab1-docker-smoke.mjs --release <dir> --bundle <dir> [--work <dir>] [--registry <url>]\n",
    );
    process.exit(2);
  }
  await runStudioTab1DockerSmoke({
    releaseDir: path.resolve(values.release),
    bundle: path.resolve(values.bundle),
    work: values.work ? path.resolve(values.work) : undefined,
    registry: values.registry,
  });
}
