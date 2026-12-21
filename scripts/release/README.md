# Release packaging

How Omega's npm packages are built under their published names, described, and proven installable,
without publishing anything. Signing and the public publish belong to the launch gate.

## The one config value

`release/distribution.json` holds the npm coordinate `names.npm` (`@future-agi/omega`). Release tooling
derives the configured npm package names from it (`coordinates.mjs`):

| Workspace package | Published as |
| --- | --- |
| `@omega/cli` | `@future-agi/omega` (the `omega` command, `omega dev` included) |
| `@omega/<name>` (each library in `ship.libraries` of `release/distribution.json`) | `@future-agi/omega-<name>` |

The workspace keeps its internal `@omega/*` names. Do not install those coordinates from the public
registry. Release tooling maps the configured shipped npm packages at pack time; see
`coordinates.mjs`. Configured release names are not proof of registry publication.

The same file holds the two URLs anything published points at, both https on a zone Future AGI holds
(`OWNED_ZONES` in `coordinates.mjs`: `futureagi.com`; `futureagi.dev` has no NS or SOA record, so it is
never used):

- `links.docs` (`https://docs.futureagi.com/`): every package's `homepage` and README link.
  `links.repository` (`https://github.com/future-agi/omega`) populates package `repository` metadata for
  npm provenance, and `bugs` is written once `links.issues` is configured.
- `releaseServer.baseUrl` (empty today): the default of the release's `curl | sh` installer and of
  `make-release-manifest.mjs`. Empty means none: the installer then refuses to run without `--base-url`,
  `OMEGA_RELEASE_BASE_URL` or `--github`, and the manifest needs `--base-url`. No Future AGI host serves
  releases yet (`releases.futureagi.com` has no DNS record), so set it only once one serves the
  contract in `docs/maintainers/RELEASE-SERVER-CONTRACT.md`.

## Steps and commands

Run from the repository root with Node 22.18 or later: the staged packages declare `node >=22.18.0`
(`NODE_ENGINES` in `stage-npm.mjs`, the floor of `release/support-matrix.json`), and the install
test runs TypeScript files with plain `node`, as `omega dev` does for a TypeScript project, which needs
the type stripping Node turns on by default from 22.18.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@omega/cli...' $(node -p "require('./release/distribution.json').ship.libraries.map((n) => '--filter ' + n + '...').join(' ')") --sort build
                                                # the CLI, everything it inlines, and every shipped library (scripts/ci/publish/build.mjs does the same)
node packages/cli/scripts/bundle.mjs            # the self-contained CLI bundle (+ bundle-inputs.json)

# install.sh's bundle updates itself from a release server, to a newer version too, keeps the copy it replaced,
# rolls back to it and returns, and leaves four planted user files unchanged (real install.sh, loopback server).
node scripts/release/installer-update-proof.mjs --bundle packages/cli/dist-bundle --work <empty dir> --receipt <file>

# Stage under the published names, pack, and write SBOMs, provenance and MANIFEST.json. Publishes nothing.
# Refuses uncommitted changes unless --allow-dirty (the tree is then recorded as dirty).
node scripts/release/build-release.mjs --out <dir>      # [--version x.y.z] [--repo <other release line> --source-commit <sha>]

# A stranger's package under every @omega/* name in the project, the global prefix and above: none runs.
node scripts/release/hostile-tree-proof.mjs --release <dir>/npm --work <empty dir> --receipt <file>

# The first omega deploy --local-docker from the release, inside a planted workspace (a real Docker daemon).
DOCKER_CONTEXT=<your docker context> node scripts/release/deploy-first-proof.mjs --release <dir>/npm --work <empty dir> \
  --base-image <a node:22 image on that host> --receipt <file>

# Every place the release CLI loads code goes through its one resolver, except the pinned forged-tool realm module.
node scripts/release/load-sites.mjs <dir>/npm/<the CLI tarball>

# The release's own curl | sh installer (<dir>/release-server/install.sh): plants above the install,
# omega init on the published names, the generated code never reaching a plant, and self-update.
node scripts/release/release-installer-proof.mjs --release <dir> --bundle packages/cli/dist-bundle --work <empty dir> --receipt <file>

# The Studio e2e kit for the platform's private integration CI, and the consumer's check of it.
node scripts/pack-studio-e2e-kit.mjs --release <dir>/npm --out <kit dir>
node scripts/pack-studio-e2e-kit.mjs --check <kit dir>

# The Studio UI package: packing test (dry run is the default).
node scripts/publish-studio-ui.mjs --release <dir>/npm

# The install test against a throwaway private registry, on this host and in a Linux container.
DOCKER_CONTEXT=<your docker context> node scripts/release/registry-proof.mjs \
  --release <dir>/npm --work <scratch dir> --receipt <file>

# Who holds each name on the public registries (read-only GETs).
node scripts/release/name-lookup.mjs --receipt <file>

# The omega serve runtime image (after a workspace build): its build context and SBOM; --dry-run also builds
# linux/amd64 and linux/arm64 into <dir>/runtime.oci.tar with an unsigned statement, and pushes nothing;
# --local-registry then signs it with a throwaway key on a loopback registry:2 (needs cosign). --plan prints the commands.
node scripts/release/runtime-image.mjs --out <dir> [--dry-run [--local-registry]] [--plan]

pnpm test:release                                # unit tests of all of the above
```

Only the publish workflow's `scripts/ci/publish/build.mjs` passes `--public-registry` to `build-release.mjs`, selecting public npm manifests and README install steps and recording that registry in MANIFEST and provenance; without the flag, staging keeps the loopback placeholder and channel instructions.
This staging option publishes nothing and does not change `publish-local.mjs`, which still refuses public registries.

## Public registries hold only releases

What an anonymous user sees on npm and Docker Hub is what Omega releases: the `x.y.z` versions of the
32 `@future-agi/omega*` packages that `.github/workflows/publish.yml` publishes with trusted publishing, and
the five images (`omega-cli`, `omega-server`, `omega-studio`, `omega-sandbox`, `omega-computer`) with release
tags and `latest`: `docker-publish.yml` pushes them to GHCR on a `v<version>` tag, and the `futureagi`
Docker Hub organisation carries the same names (nothing in this repository pushes to Docker Hub). A
rehearsal of the release never publishes to any of them:

- **npm.** Rehearse with `build-release.mjs` (publishes nothing), `publish-local.mjs` against the loopback
  registry (`local-registry.mjs`) or the private channel (`channel.privateHosts`), or publish.yml's
  `publish_private_staging` (an `x.y.z-rc.N` to the private Artifact Registry). Never `npm publish` a
  rehearsal or staging build (such as `0.0.0-stage`) to registry.npmjs.org: npm keeps a published version
  number forever, even after an unpublish, and a version that is not deprecated is offered to anyone who
  pins it. The owner's one-time `0.0.0` bootstrap placeholder (`docs/maintainers/CI-SECURITY.md`, owner
  step 4) is deprecated as soon as the first release is out.
- **Docker.** Test images stay in the builder's local Docker (as `docker-publish.yml`'s `docker-smoke` job
  builds and smoke-tests them, pushing nothing) or a private repository. Never push a test tag or a test
  repository (such as `futureagi/omega-cliatest`) to a public Docker Hub or GHCR namespace.

After every release, and after any rehearsal, check what is public from a machine with no credentials:

```sh
node scripts/release/registry-leftovers.mjs     # [--json true]; exit 0 clean, 1 leftovers, 2 a registry did not answer
```

It reads every published package's npm document and the `futureagi` Docker Hub repository list
anonymously and reports each npm version that is not a release (`x.y.z`, `x` of 1 or more) and is not
deprecated, each dist-tag that points at one, each `omega*` Docker Hub repository that is not one of the
five image names, and each tag on those five that is neither `x.y.z` nor `latest`, with the owner's command
that removes it. (GHCR is not listed anonymously; its tags come only from `docker-publish.yml`.) It changes nothing: the cleanup needs the owner's
npm account (two-factor) and Docker Hub organisation. When deprecating or removing rehearsal leftovers:

```sh
node scripts/release/registry-leftovers.mjs     # lists npm deprecate commands and non-release image repositories
# As the owner, run each printed npm deprecate line and remove any temporary image repositories.
node scripts/release/registry-leftovers.mjs     # exit 0
```

## What each step guarantees

- **One resolver decides where the CLI's code comes from.** Three verification rounds found the published
  CLI running code from the user's directories, each on a path no proof exercised (a computed `import()`
  over `@omega/*` names, a worker thread the guard did not reach, and the deploy runtime build, which
  walked up to a planted `pnpm-workspace.yaml` and ran pnpm there). So the CLI has exactly one module
  that may decide where code comes from, `packages/studio/src/module-scope.ts`: omega's own files
  (inside the installed package that holds the calling module, found from its nearest `package.json` at
  most four levels up, never by walking the user's tree; symlinks resolved; a script, a shell script such
  as the update's swap helper, or the bin), a module or script the user named (a project entry, a kit
  module), a capability pack's doctor and eval commands, which the user opts into with
  `--run-doctor`/`--run-eval` (their own `--doctor-command`/`--eval-command`, or else omega's default for
  that kind of pack, which runs the pack's own scripts in its directory), a dependency a project declares (resolved as the project's own code would resolve it: Node's algorithm
  from the project's directory, so a hoisted install above the project counts, exactly as it does for the
  project), and the Omega checkout omega is built in (only when its own package is `packages/<name>` of
  an Omega workspace, which no planted directory can make an installed package). Nothing under the held
  scope, by name or by a file in one. `load-sites.mjs` reads every shipped JavaScript file with
  TypeScript's parser and refuses any load site outside that module: `import()`, `require()` (and
  esbuild's aliases), `require.resolve()`, `createRequire(…)()`, `import.meta.resolve()`, a static import
  of a bare name, `fork()`, `new Worker()`, `process.execPath`/`argv0`, `node:vm` compiling code,
  `process.dlopen`, and a `child_process` call whose command names Node or a JavaScript package manager
  or runner (followed through variables, template text, a parameter's default and its callers in the
  same file), a wrapper (`env`, `xargs`, ...) with one among its arguments, or a shell (`exec`, a `shell`
  option, `sh`/`bash`/`cmd`/...) with one anywhere in its literal text. A call to a local helper or an
  injected executor that merely shares a `child_process` name is not one. Outside the resolver only a
  builtin, a relative path to a file the package ships, or Playwright (the opt-in browser tools' engine)
  may be named. The one reviewed exception is the forged-tool realm in `@omega/core`: its module is pinned whole
  in `FORGED_CONTEXT_MODULE_DIGEST` (a digest of its bundled text with only the names it binds canonicalised), it is
  the only module that may load `node:vm`, and any change to its bundled text other than a consistent renaming of the
  names it binds fails until it is reviewed and re-pinned. Three kinds of site are listed in the report
  instead of refused, so a new one is seen and each is read: a shell command whose text is computed (a
  spec's verification commands, a bench workspace's host command, a third-party terminal-size probe),
  which no check can read; a non-shell command the check cannot reduce to any string (on the 7c50c07d5
  release 25: the Docker or Podman binary, psql, open/xdg-open, the clipboard and sleep-inhibitor tools,
  launchctl/systemctl/powershell for the personal service, and what the user or their spec names: an MCP
  server's command, `$EDITOR`, a notify hook, a sandbox or spec command, a bench runner; the two that run
  Node take their command from the resolver); and code made from a string (`new Function`, `eval`: core's forge compiler, the browser tools'
  page script), whose `import()` Node resolves against the module that made it, and whose `require` (a
  direct `eval` can reach its chunk's) has a file of omega's package as its parent, so the run-time guard
  below governs both (the bundle build proves the `import()` case, with a control). Every file the package ships is
  classified or the check fails: JavaScript, a POSIX shell script, data (JSON, Markdown, the licence) or
  the Studio page's browser assets. A shell script is read with a small POSIX tokenizer
  (`shell-load-sites.mjs`, also inside `$(...)`, backquotes and double quotes), and may start JavaScript
  in exactly two shapes: `node -e '<program>'` whose program names only Node builtins, and `node
  "${DIR}/<file>"` on the directory it extracted its (sha256-verified) tarball into; any other launcher,
  a shell, `eval`, `.`, a command named by an expansion (`"${NODE}" x.js`), a heredoc or a construct it
  cannot follow fails it. The bundle build and the
  release staging run it, `hostile-tree-proof.mjs` runs it on the package as npm installed it, and
  `node scripts/release/load-sites.mjs <tgz>` runs it on a tarball (the release before this rule fails
  with 21 sites, the deploy's pnpm among them).
- **No run-time load of a held name, and none outside the package.** Both bundle entries (the CLI and
  the Studio worker it forks) import `held-name-guard.cjs` first: a Node resolve hook that refuses any
  `@omega/…` specifier, import or require, with the published name to use instead, so a user's own code
  or a typed `omega model kit @omega/x` cannot reach one either; and that refuses a bare name a file of
  omega's own package imports, requires or `require.resolve()`s when it resolves outside the package
  (`ERR_OMEGA_OUTSIDE_PACKAGE`; Playwright excepted, the same list as `load-sites.mjs`). Module hooks do
  not reach a worker thread, so the guard wraps `worker_threads.Worker` to preload itself in every
  worker first. The bundle build proves both rules in both of the guard's modes (`module.registerHooks`,
  and the Node 22.13/22.14 `module.register` fallback) against controls: a planted held package, and a
  stranger's package one level above a package directory, which the package's code is refused and a
  user's file outside it still loads. ws's optional native add-ons are bundled as absent, so they are
  never looked up by name. `hostile-tree-proof.mjs` and the install test plant a stranger's package under
  every `@omega/*` workspace name in the project, the global prefix and the directory above both, prove
  with a positive control that each plant loads from inside the installed CLI package, then run `omega
  --version`, `--help`, `init`, `validate`, `run` and `dev`, and start worker threads after the installed
  guard: no plant may run.
- **`deploy-first-proof.mjs`**: the published CLI's first `omega deploy --local-docker` (no runtime image
  for its tag on the host) inside a planted Omega workspace (`pnpm-workspace.yaml`, the `packages/cli`,
  `core` and `agent-server` manifests, a recording `.pnpmfile.cjs`, a stranger's package under every
  `@omega/*` name) with recording `pnpm`, `npm`, `npx`, `yarn`, `corepack` and `bun` shims first on
  PATH. The runtime image is built from omega's own installed package
  (`packages/agent-server/src/deploy/runtime-source.ts`: its `files`, copied into a temporary directory,
  nothing installed or run), labelled `org.omega.runtime.source=package`, and holds exactly the
  package's files; the deployment answers `/health` and a run; teardown leaves nothing; no trap records.
  Built in an Omega checkout, the runtime is still staged with `pnpm deploy`, in that checkout only.
- **`build-release.mjs`** stages the CLI bundle and each library from its `files` whitelist (source maps
  and tests dropped), rewrites `@omega/*` module specifiers with TypeScript's scanner
  (`rewrite-specifiers.mjs`), and rewrites what a reader sees (`rewriteProse`): in every comment (JSDoc,
  so IDE hovers on the `.d.ts` files) and every string that is prose (it contains whitespace: an error
  message, a tool summary, a code template), a shipped package's name becomes its published name and any
  other `@omega/<name>` becomes `omega-internal:<name>`, which no package manager can install. A string
  that is exactly a name or label (an OpenTelemetry scope `"@omega/core"`, a provenance id
  `"@omega/core/subagents"`) is data a consumer may key on: it is left alone and counted
  (`labelMentions` in MANIFEST.json). The Studio page's browser assets are never edited (their sizes are
  in `asset-manifest.json`). It gives every package exact-version dependencies on the other staged
  packages, `homepage` (and `repository`/`bugs` once public ones are configured) from `links`, and
  `publishConfig.registry` on the loopback placeholder by default, and generates a README from the configured names.
  A manifest's `description` and `keywords` get the same mapping, and the README repeats the mapped
  description. The guard file is shipped byte for byte: its prose is about the held scope, and a mapped
  name inside a warning would turn the warning upside down. Then `held-text-lint.mjs` reads every staged
  text file of every package and refuses the release on: an install instruction for a held name
  (for example, a held npm package) or a link to the internal repository (URL or
  `owner/repo` slug), in any file; in Markdown and plain text, any held name apart from the one warning
  each README carries; in JSON, any held name in any key or value; in JavaScript and declaration files, a
  held mention a reader sees that the mapping could not change (a wildcard such as `@omega/*`), a
  sentence that warns about third-party names yet names a published package, a string that would write
  code, a dependency or a Python import, project or path under a held name (`from "@omega/…"`,
  `"@omega/…": "…"`, or a held Python import/path), or install guidance held as data (a
  held name as a `packageHint`-like property, or as the `name` of a generated package manifest).
  `HELD_TEXT_OWED` lists reviewed instances another lane owns, each matched exactly as often as it says:
  today three strings in the Hub command's chunk (`packages/hub`), which the published CLI never prints:
  every `omega hub` subcommand (`list`, `show`, `check`, `new`, `test`, `run`, `install`) exits 2 with
  "omega hub runs entries only from an Omega checkout" first, and `omega hub` alone (or `--help`) prints
  help that names no `@omega/` package (checked on the 27ca4d105 release). Core writes the published names into users' projects
  (`omega schema bindings`), so `generate-published-names.mjs` generates them into
  `packages/core/src/published-names.ts` from the same config; `test:release` checks the module is
  fresh, and the build refuses a stale module or a core build that predates it.
  It also writes `release-server/install.sh`: `scripts/install-remote.sh` with
  `releaseServer.baseUrl` stamped in (`installer-stamp.mjs`; recorded with its sha256 as `installer` in
  MANIFEST.json). The in-tree script has no default and stops before any download without `--base-url` or
  `OMEGA_RELEASE_BASE_URL`; it accepts only https (plain http on 127.0.0.1 or localhost). It parses the
  base URL and the manifest's tarball `url` (scheme, then the authority up to the first `/`, `?` or `#`),
  never globs them: userinfo (`http://127.0.0.1:x@evil.example`, whose host is evil.example), a
  percent-escape in the host or any byte outside a URL is refused (`url_ok` in `scripts/install-remote.sh`).
- **Source state**: MANIFEST.json and the provenance record `sourceTree`: `clean` (checked), `dirty`
  (only with `--allow-dirty`; the provenance then carries no commit digest), or `asserted`
  (`--source-commit` for a tree with no git of its own, such as a `git archive` export). The launch-gate
  signer must require `clean`.
- **SBOM** (`sbom.mjs`): one CycloneDX 1.5 file per tarball. The CLI's components are what esbuild
  actually inlined into the bundle and into the Studio page it serves; the page pass is accepted only
  when its content-hashed outputs equal the shipped `asset-manifest.json`.
- **Provenance** (`attest.mjs`): one in-toto Statement v1 with an SLSA v1 predicate naming each
  tarball by SHA-512 and the source commit. It is unsigned; the launch gate signs.
- **Runtime image** (`runtime-image.mjs`): the build context a local deploy builds (`stageRuntimeContext`, one
  Dockerfile and contract label), staged from a checkout only and refused when it holds a native `*.node` file, since
  one context serves both architectures. Every command passes `assertNothingLeavesHost`: no registry login, and no push,
  signature or attestation anywhere but this host's loopback. Nothing publishes the image; the exported Dockerfile of
  an installed release builds FROM it only once its digest is in `PUBLISHED_RUNTIME_DIGESTS` and `PUBLISHED_RUNTIME_REPOSITORY`
  is set (@omega/agent-server). Both are unset until a runtime image is published, so the npm package names no image repository.
- **`publish-local.mjs`** publishes only to loopback or a host listed in `channel.privateHosts` (empty
  unless a private package channel is configured; `registryVerdict` in `coordinates.mjs`). It binds the registry
  npm actually uses, not only the flag: npm runs in an isolated home (no `.npmrc` of the caller's, the
  directory it is started from included), the scope's registry is passed on the command line beside
  `--registry`, and npm's resolved value must equal the approved URL before anything is sent. It checks
  each tarball against MANIFEST.json, publishes in dependency order, and requires the registry's
  `dist.integrity` to equal the packed one. Credentials come from `OMEGA_PUBLISH_AUTH` or
  `OMEGA_PUBLISH_TOKEN`, never argv.
- **`registry-proof.mjs`** starts Verdaccio 6.10.4 (pinned by digest) bound to 127.0.0.1 with no uplinks,
  seeds decoys under `@omega/*` that throw and leave a marker if loaded, publishes, checks access (anonymous
  refused; an org identity revoked mid-run is refused at once; another org still reads), runs
  `install-test.mjs` on this host and in `node:22.23.3-bookworm-slim` sharing the registry's loopback, runs
  a negative control (a decoy installed on purpose is caught, and its reads show in the log), and asserts
  the registry log holds zero reads of a held name during the installs.
- **`install-test.mjs`**: an empty project with `.npmrc` pointing the scope at the registry;
  `npm install` of the CLI, core and studio-protocol; nothing named `@omega/*` in the tree or lockfile;
  `omega --version` and `--help` (project and `-g --prefix` installs); `omega update` naming the npm
  command, `--yes` swapping nothing and `rollback` naming only the published package; `omega init`
  (`lib/init-probe.mjs`) writing a project on the published names only, the documented
  validate/run/eval output of `docs/public-docs/get-started/project-structure.md`, and the project's own
  `npm install`, `npm start` and `npm run typecheck` (its public dev dependencies, tsx and typescript,
  come from the public npm registry; the Omega scope and `@omega` itself resolve only from the proving
  registry, so a regression loads a decoy); the quickstart's output equal to
  `docs/public-docs/get-started/quickstart.md`; three cookbooks' keyless tests; `omega dev` serving and
  running the Studio `router` entry through its HTTP API.
- **`installer-update-proof.mjs`** installs the bundle with the real `install.sh` (which installs it
  with npm into its own `node_modules`) and proves `omega update` treats it as the self-updating bundle:
  no request without a configured server; `--check` and `--yes` read the server's `latest.json` and
  download nothing while it is up to date; `rollback` points back at install.sh; a newer version whose
  download does not match its sha256 is refused with the installed version unchanged, and so is one that
  matches but is the wrong artifact (the installed version under the newer name, the registry
  package, which install.sh would no longer recognise or uninstall as its own, or the newer version with
  a bin that lost its exec bit, without `apply-bundle-swap.sh` or without `held-name-guard.cjs`), each
  leaving no staging copy beside the install; the same bundle
  repacked at the next patch version is reported by `--check`, downloaded by `--yes` (exactly
  `latest.json` and the tarball) and swapped in place, after which the same `omega` command prints the new
  version and install.sh's receipt is untouched; `--yes` keeps the replaced copy at
  `<install dir>/node_modules/@omega/.cli.previous`, `omega update rollback` (no request) puts it back through
  the same command and keeps the release it replaced, and a second rollback returns to that release; four
  user files the proof plants (in the install directory, in a directory beside the CLI under
  `node_modules/@omega`, next to the command and in the working directory) keep their type, mode and sha256
  through the refused downloads, the swap and both rollbacks; `install.sh uninstall` then removes the
  swapped install and its kept copy; and no output names an npm command or an `@omega/*` package. Only an
  install with the ownership receipt (`<install dir>/.omega-install-owner`, which install.sh and the
  `curl | sh` installer both write) is swapped: without it `--yes` refuses before sending any request
  (`packages/cli/src/update/install-owner.ts`, checked again by `apply-bundle-swap.sh`); `--check` stays a
  read-only request to the configured server.
- **`release-installer-proof.mjs`** runs the stamped `<out>/release-server/install.sh` (checked against
  the sha256 MANIFEST.json records) against a loopback server serving `npm pack` of the bundle, in an
  isolated HOME with a hostile package under every `@omega/*` workspace name in `HOME/node_modules` (a
  positive control loads them from the installed package). `omega --version`/`--help` run none of them;
  `omega init` writes npm next commands and depends on exactly the published core library at the
  bundle's version, and its sources import that name only; `node tools.ts` before any install fails
  looking for the published name, with no plant run; `omega update --check` and `--yes` reach the server
  the installer recorded (no `OMEGA_RELEASE_BASE_URL`) and swap to the next patch version through the
  same command and receipts; `omega update rollback` puts the installed version back; and the clone's
  `install.sh uninstall` removes the install.

Verdaccio's htpasswd reload merges new entries into the ones it knows, so deleting a line does not revoke
an identity until a restart; `local-registry.mjs` revokes by overwriting the identity's hash. On a configured
private channel, revoking is deleting that org's token or service-account key.

## Public release text and the source snapshot

`public-snapshot/build-snapshot.mjs` builds the public source snapshot as one commit whose tree is
byte-identical to the release tip's tree, so the release tip itself carries the public release text.
The curated release notes (`docs/public-docs/releases/<version>.md`) are that text; raw changesets and
hand-written changelogs stay out of the snapshot. The release order is:

1. Run the version step on the release branch (it reads the pending `.changeset/*.md` files).
2. Run `node scripts/release/public-snapshot/curate-release-text.mjs` (or `--root <dir>`) on the release
   tip. It deletes every `.changeset/*.md` except `.changeset/README.md` (other files there stay),
   writes the root `CHANGELOG.md` and each `packages/*/CHANGELOG.md` that exists as the pointer text
   `RELEASE_TEXT_POINTER` exported by that module, and prints each file it changed. A second run
   changes nothing.
3. Commit the result together with the release record: in the same commit, append the release to
   `release/version-policy.json` with the version-step commit from step 1 (which still holds every
   changeset unchanged) as its commit. This commit is the release tip. Keep the version step as its own
   commit, so the record names a commit that holds the changesets the curation deletes.
4. Build the snapshot from that commit with `build-snapshot.mjs --ref <release tip> --out <dir>`.

The snapshot's `release-text` gate (`releaseTextGate` in `public-snapshot/snapshot-gates.mjs`) fails the
build when the tree holds a Markdown file in a `.changeset` directory (at any depth) other than the
root's `.changeset/README.md`, or a
`CHANGELOG` file (any case; bare, `.md`, `.markdown`, `.mdx`, `.txt` or `.rst`; at any depth) that is
not a regular file holding exactly the pointer text. Links under those names fail it as well.

The version-policy gate (`scripts/version-policy/check-api-changes.mjs`, run on pushes to `main` and
`release/**`) accepts a deleted changeset only from a change that appends a release to
`release/version-policy.json` whose recorded commit holds that changeset with the same text. Step 3
meets that: the curation and the release record land in one commit, and the record names the
version-step commit. A curation committed on its own, without the record, makes that gate report
each changeset it deletes.
