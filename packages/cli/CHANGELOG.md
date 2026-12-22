# Changelog

All notable changes to the Omega CLI are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions aim to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.7.0] - 2026-12-19

### Security
- **The bundle never loads a package from the `@omega` npm scope.** That scope belongs to an
  unrelated third party. The bundle's startup pre-warm passed its two package names through a
  variable, so the bundler left them as bare imports, and Node resolved them from wherever omega was
  installed: a stranger's core or bench package under that scope, in the project's or the global
  `node_modules`, ran on every command. The pre-warm is now two literal imports (empty modules in the
  bundle), the bundle build and the release staging refuse any run-time load of a held name or any
  unreviewed computed load, and both entries (the CLI and the Studio worker) first install a resolve
  hook that refuses every specifier under that scope, naming the published package to use instead.
- **Worker threads get the same guard.** Module hooks do not reach a worker thread, so a worker the
  CLI or a project starts could still load a stranger's package. Every `worker_threads.Worker` now
  starts with the guard preloaded, in both of its modes, including under Node 22.13 and 22.14.
- **Schema binding and generated client package names.** TypeScript bindings name the core
  library using the npm package name derived from `release/distribution.json`.
  `omega schema bindings` no longer writes Python bindings. With your OpenAPI document,
  `omega schema sdk-codegen` generates client code for your API. Its TypeScript and Python
  package metadata uses `omega-generated-sdk`; the Python import package is `omega_generated_sdk`.
  The Python output is client code for your own API, not an Omega SDK for Python.
- **`omega update --yes` checks the files the next run needs.** Besides the name and version, the
  swap now refuses a download whose bin is not executable (it would install, then `omega` and
  `install.sh uninstall` would fail), or that has no `apply-bundle-swap.sh` or `held-name-guard.cjs`.

### Fixed
- **Full-screen sign-in matches its supported routes.** The menu offers API key then
  Anthropic Console, not saved Codex reuse or the unproven ChatGPT browser login. Import guidance
  names the unchanged `omega auth login --openai --reuse` shell route. Demo sessions refuse every
  menu action before it starts and retain their demo label on idle frames. Failed sign-in and setup
  steps show redacted controller reasons. Remote vim and keymap assignments stay in this terminal.
- **Chat terminal options do what they say.** Line mode has no vim editing, so its
  `/vim`, `/keymap`, `/config vim=` and `/config keymap=` setters are refused with
  `full-screen-terminal-only` and change nothing; bare `/vim` and `/keymap` show the preference.
  `terminalPreferences.vimMode`/`.keymap` in the chat config start the full-screen composer with vim
  keys when no `/vim` choice is saved. In the full-screen terminal, `/keymap vim|default`,
  `/config raw=on|off`, `/clear context|screen`, `/import <path>` and `/import status` run. `--demo`
  is labelled `demo — scripted, no model`, prices nothing and lists its models as demo rows. The
  `/login` menu no longer offers the unproven ChatGPT browser login. Upgrade: set vim keys in the
  full-screen terminal (`/vim on`) or with `terminalPreferences.vimMode`.
- **First-run polish (top 3).** A bare `--model` typo on a catalog-known provider is refused
  legibly instead of silently running the default model; a shell-like tool's approval card reads
  `$ <cmd>` instead of leaking the tool serialization; and a tool parked on the approval overlay no
  longer counts the operator's think time as tool time. A failed startup now prints the real reason
  and the `/login` guidance instead of a bare `TUI-STARTUP-001` code.
- **`omega update --yes` can swap the bundle again.** The swap helper was looked up beside the
  module, but the bundle loads `omega update` from a lazy chunk, so a verified download failed with
  `apply-bundle-swap.sh: No such file or directory` and the old version stayed. The helper is now
  found beside the install being swapped. Only install.sh's install is swapped: without its
  `.omega-install-owner` receipt, `--yes` refuses before sending any request, and
  `apply-bundle-swap.sh` checks the receipt again. The sha256 proves the download is the published
  bytes, so the swap now also proves it is the right artifact: the bundle install.sh installs (its
  internal workspace manifest, no registry release identity) at the version the release server named, by
  manifest and by `--version`. Anything else is refused and nothing changes.

### Added
- **Standalone, npm-installable artifact.** `packages/cli/scripts/bundle.mjs`
  produces `packages/cli/dist-bundle/` — a single-package build with **no
  `workspace:*` dependencies**, so it installs from a plain registry. All of Omega's
  workspace packages, the normal CLI runtime, and the lazy Ink TUI are inlined at build
  time (esbuild, code-split ESM). It is published under the name in
  `release/distribution.json`; the `@omega` scope on the public npm registry belongs to a
  third party.
- **Release packaging (`scripts/release/`).** One config value
  (`release/distribution.json`) names every published package; `build-release.mjs` stages
  the CLI and the libraries under those names, packs them, and writes a CycloneDX SBOM per
  tarball, an unsigned SLSA provenance statement and a MANIFEST of SHA-256/SHA-512 digests.
  `publish-local.mjs` publishes only to a loopback registry or a configured private
  channel, and `install-test.mjs` installs into an empty project from that registry and
  runs `omega --help`, the quickstart, three cookbooks and `omega dev`. Signing and the
  public publish are left to the launch gate.
- **`omega update` knows which install it is by a positive signal, not by path.** The CLI
  package staged for a registry carries a release identity in its manifest (`omegaRelease`);
  only that install is npm's: `omega update` prints the npm command for its published name,
  `--yes` refuses to swap npm's files, and `rollback` names that package. The bundle install.sh
  installs (into its own `node_modules`) keeps updating itself from the release server, and
  neither its update nor its rollback text names an npm package any more (they used to derive
  one from the bundle's internal workspace name, which on npm is a third party's scope).
- **`omega init` from a published CLI scaffolds on the published names.** The generated
  project depends on the published core library at the CLI's own version and imports it
  under that name, and its scripts and next commands use npm. A source checkout keeps
  linking its own core workspace package with pnpm.
- `npm run bundle` script (in the CLI workspace package) and `esbuild` devDependency.
- `OMEGA_RELEASE_VERSION=x.y.z` build override to stamp a release version onto the
  generated artifact without editing the workspace `version` field.
- Offline `npm pack` / isolated-install smoke receipt at
  `packages/cli/scripts/bundle-install-smoke.mjs`, including an installed lazy Ink TUI PTY interaction
  and deterministic installer rollback fault injection.
- Transactional `install.sh` replacement: staged package validation, same-filesystem rename commits,
  atomic command-link replacement, filesystem-derived signal rollback, exact non-nesting renames,
  per-target locking with stale-owner recovery, and restoration of the prior package/link on failure.
- Generic standalone-artifact uninstall lifecycle (`./install.sh uninstall`): paired install/link
  ownership receipts, exact-path and symlink validation, idempotent removal, install/uninstall lock
  serialization, signal-safe rollback, default user-data preservation, and guarded explicit
  `--purge` for the resolved user Omega home only.

### Fixed
- **A too-old Node crashed with an unactionable stack.** `npm i -g` only *warns* about
  the `engines` field, so the CLI installed happily on Node 18/20 and then died on the
  first command with a raw
  `Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite`.
  The failure is an ESM *link* error, so no guard inside `omega.mjs` could ever run —
  the bin is now a CommonJS launcher (`omega-launch.cjs`) that checks the Node major
  and prints how to upgrade before dynamically importing the real entry. The launcher
  points `process.argv[1]` at `omega.mjs`, so `omega update` install detection and the
  CHANGELOG / release-proof lookups still resolve exactly as before. `bundle.mjs`
  asserts the gate at build time by running the launcher against a spoofed old Node,
  so a bundle that fails to refuse cannot be produced.

### Notes
- Requires Node.js >= 22 (uses the built-in `node:sqlite`).
- Browser tools (Playwright) are **opt-in** and not installed by default — see the
  bundle README. They degrade gracefully to "browser: unavailable" when absent.

<!--
Release steps: scripts/release/README.md (stage, pack, SBOM, local-registry install test).
Signing and any public publish belong to the launch gate; nothing here publishes.
-->
