# Install and build
<!-- page: type=troubleshooting status=ready applies-to=cli,sdk -->

Errors while you install the prerequisites, build the checkout and import its packages, in the order you meet them. The steps themselves are on [Installation](../../get-started/installation.md).

## `Omega requires Node.js 22.18.0 or later (found 20.18.0). The runtime uses node:sqlite and runs TypeScript with Node's type stripping.`

**What you see** from `./install.sh` on a Node.js older than the floor:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.ts old-node -->
```text
$ ./install.sh
Omega requires Node.js 22.18.0 or later (found 20.18.0). The runtime uses node:sqlite and runs TypeScript with Node's type stripping.
```

**Why.** The runtime uses Node's built-in `node:sqlite` module. `install.sh` runs the shared Node.js check, which stops on versions below 22.18.0 before checking for pnpm.

**Fix.** Install Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later ([Before you start](../../get-started/installation.md#before-you-start)), then run `./install.sh` again. The `omega` command checks the same 22.18.0 floor each time it starts, so `omega doctor` does not run on an older release; the doctor's own Node.js check compares against 22.18.0 too.

```text title="Not run by CI: one way to install it"
nvm install 22
```

**Related:** [Diagnostics](diagnostics.md#run-omega-doctor-first)

<details><summary>Source</summary>

`install.sh:46`, `packages/cli/bin/check-node.mjs:6-10`, `packages/cli/src/doctor/checks.ts:21-22`, `packages/cli/src/doctor/checks.ts:76-92`. The README asks for 22.18 or later: `README.md:266`.

</details>

## `✗ pnpm not found. Run: npm install -g pnpm@10.12.1`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.ts no-pnpm -->
```text
$ ./install.sh
✗ pnpm not found. Run: npm install -g pnpm@10.12.1 (or pass --tarball <url> --sha256 <hex>)
```

**Why.** The build needs pnpm, the version the root `package.json` pins. `install.sh` runs `corepack enable` first, and stops when `pnpm` is still not on your `PATH`.

**Fix.** Run the pinned npm install command in the message:

```text title="Not run by CI: installs pnpm globally"
npm install -g pnpm@10.12.1
```

**Related:** [Installation](../../get-started/installation.md#before-you-start)

<details><summary>Source</summary>

`install.sh:47-48`, `package.json:144`.

</details>

## `npm error code ENOTEMPTY` from `npm i -g @future-agi/omega`

**What you see.** `npm i -g @future-agi/omega` stops with `npm error code ENOTEMPTY` and `npm error syscall rename`, each time you run it.

**Why.** An earlier `npm i -g` failed part way, for example on a full disk. It left the old copy beside the package, in a folder named `.omega-` and eight characters, and npm cannot move the installed copy to that name again. `omega update` works with the folder there and removes it once it is an hour old. It leaves a newer one, because an npm that is still running may own it.

**Fix.** Check that no npm is running, then remove the folders with `rm -rf "$(npm root -g)"/@future-agi/.omega-*` and install again.

**Related:** [Upgrading](../upgrading.md)

<details><summary>Source</summary>

`npmRetiredPath` and `clearLeftovers` in `packages/cli/src/update/staged-install.ts`.

</details>

## A workspace command says it is not built

**What you see.** `pnpm exec omega --version` (or another workspace command) exits 1 and says: `Omega command is not built. Run "pnpm build" from the Omega workspace root, then retry.`

**Why.** Install links the checked-in launchers; it does not compile. A launcher reports this message only when its built entry is missing. Errors while loading or running a built command are not replaced by this message.

**Fix.** Run `pnpm build` from the checkout root. No second install is needed.

A current checkout should not print `WARN Failed to create bin at … ENOENT` on a clean `pnpm install --frozen-lockfile`. If it does, inspect the named path for a missing launcher or incomplete checkout; do not suppress the warning. Older checkouts pointed at `dist/` and needed a build followed by another install to create links.

**Related:** [Clone and build](../../get-started/installation.md#clone-and-build)

<details><summary>Source</summary>

`packages/cli/package.json:27-29`, `packages/cli/bin/omega.mjs:1-21`.

</details>

## SyntaxError: The requested module '@omega/core' does not provide an export named 'createOmegaApp'

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.ts missing-export -->
```text
SyntaxError: The requested module '@omega/core' does not provide an export named 'createOmegaApp'
```

**Why.** The built package does not export that name. The name is wrong or was renamed, or a build is running: it replaces the files in `dist/` one at a time, so a process that starts meanwhile can load some new files and some old ones.

**Fix.** Do not run a build and a program on the same checkout at once. Re-run after the build ends; if the error stays, look the name up in the [SDK reference](../../reference/sdk/index.md) or the [core API](../../reference/core/index.md). `node examples/cookbook/run-all.mjs` runs every recipe, to show whether other code fails the same way.

**Related:** [Installation](../../get-started/installation.md)

<details><summary>Source</summary>

The build compiles into a staging directory and renames each file over its old version: `scripts/build-package-dist.mjs:1-25`, `scripts/lib/dist-publish.mjs:1-25`.

</details>

## Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@omega/agent-server'

**What you see** from a script at the checkout's root, or in a folder of your own inside it, that imports a workspace package the root does not list, such as `@omega/agent-server`, by name:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.ts unlinked-package -->
```text
Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@omega/agent-server' imported from <your file>
```

**Why.** The root `package.json` depends on six packages, so only `@omega/core`, `@omega/memory`, `@omega/cli`, `@omega/sdk` and the two workflow providers resolve by name there. `@omega/agent-server` and the rest do not.

**Fix.** Import from `@omega/core` when it has what you need, or import the package's build by its absolute path, from any folder:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.ts by-path -->
```text
$ cat my-agent.mjs
import { runAgent } from "<checkout>/packages/sdk/dist/index.js";
console.log(`runAgent: ${typeof runAgent}`);

$ node my-agent.mjs
runAgent: function
```

**Related:** [Your own agent file](../../get-started/installation.md#your-own-agent-file-npm-or-source-checkout)

<details><summary>Source</summary>

`package.json:122`, `package.json:143-150`.

</details>

## Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@omega/core'

**What you see** from a file outside the checkout:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.ts outside-checkout -->
```text
Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@omega/core' imported from <your file>
```

**Why.** This example uses a workspace package name. Outside the checkout, Node cannot resolve it unless you link that workspace package into your project. Workspace names differ from the published npm names.

**Fix.** To use the example's package import, keep your file inside the checkout or link the workspace package; otherwise, import `<checkout>/packages/core/dist/index.js` by absolute path.

**Related:** [Your own agent file](../../get-started/installation.md#your-own-agent-file-npm-or-source-checkout)

<details><summary>Source</summary>

`packages/core/package.json:4`, `packages/sdk/package.json:4`.

</details>

## The first pnpm install of an omega init project fails in CI

**What you see:** a frozen install (`pnpm install --frozen-lockfile`, or a CI install, which pnpm makes frozen) in a project `omega init` wrote stops with `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`: the "overrides" configuration does not match the lockfile.

**Why.** A frozen install needs a `pnpm-lock.yaml` that matches the project's overrides. For a pnpm project whose core links a local checkout by path, `omega init` writes one from the checkout's own lockfile. A project from an older `omega init`, or one whose `package.json` has changed, has no matching lockfile. Where the checkout's lockfile pins no version a range needs, `omega init` writes none, and its `.npmrc` sets `frozen-lockfile=false`; a frozen setting from elsewhere, such as `npm_config_frozen_lockfile`, beats that `.npmrc`.

**Fix.** Run `pnpm install --no-frozen-lockfile` once, commit the `pnpm-lock.yaml` it writes, and remove any `frozen-lockfile=false` line from `.npmrc`.

<details><summary>Source</summary>

`packages/cli/src/init-command.ts:1288-1291,1248-1257`; the test that removes a runner's `npm_config_frozen_lockfile` before the install, because it beats the scaffold's setting, is `examples/docs/get-started/project-dev.test.ts:44-46`.

</details>

## Plain npm global install exits 9 on a missing --env-file

**What you see:** running `omega --env-file missing.env ...` from a plain `npm i -g @future-agi/omega` install exits `9` with Node's own error instead of Omega's exit `1` message.

**Why.** The npm bin keeps `#!/usr/bin/env node` so the same launcher works with Windows `cmd-shim` and Alpine/BusyBox (`env` lacks `-S`). On Node 22+, Node's CLI parser reads `--env-file` before the launcher runs.

**Fix.** Check the path, or create the file. To get Omega's own message for a missing file, install via Homebrew (`brew install future-agi/tap/omega`), `scripts/install-remote.sh`, or `./install.sh`, which invoke `node -- <launcher>` so Omega handles `--env-file` directly.

<details><summary>Source</summary>

`packages/cli/scripts/launcher-env-file.mjs:8-15`.

</details>

## Related

- [Installation](../../get-started/installation.md): the supported way to build and check a checkout.
- [Diagnostics](diagnostics.md): `omega doctor` checks your Node.js and configuration.
- [Running agents](running-agents.md): errors once the build works.
