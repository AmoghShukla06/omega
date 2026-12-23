import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { npmPackageDir } from "./staged-install.js";

/**
 * Tests only: write what `npm i -g --prefix <prefix>` writes for one version of omega. The omega it installs is a
 * shell script, so a start check really runs it; `chat` and `versionLine` are the shell it runs for `omega chat` and
 * `omega --version`. `optional` names its optional dependencies, `installs` those npm really puts there.
 */
export function writeNpmInstall(
  prefix: string,
  version: string,
  {
    packageName = "@future-agi/omega",
    chat = "echo ready; exit 0",
    versionLine = `echo ${version}`,
    bin = "omega-launch.cjs",
    optional = [] as readonly string[],
    installs = undefined as readonly string[] | undefined,
  } = {},
): void {
  const dir = npmPackageDir(prefix, packageName);
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: packageName,
      version,
      ...(optional.length === 0
        ? {}
        : { optionalDependencies: Object.fromEntries(optional.map((name) => [name, "1.0.0"])) }),
    }),
  );
  for (const name of installs ?? optional) {
    mkdirSync(path.join(dir, "node_modules", name), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", name, "package.json"), JSON.stringify({ name }));
  }
  writeFileSync(
    path.join(dir, bin),
    `#!/bin/sh\nif [ "$1" = chat ]; then ${chat}; fi\n${versionLine}\n`,
  );
  chmodSync(path.join(dir, bin), 0o755);
  rmSync(path.join(prefix, "bin", "omega"), { force: true });
  symlinkSync(`../lib/node_modules/${packageName}/${bin}`, path.join(prefix, "bin", "omega"));
}
