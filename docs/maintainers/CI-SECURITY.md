# CI security: workflow policy, scanners and the owner-approved publish

This page is for maintainers. It explains how the repository's GitHub Actions are locked down, which
scanners gate a pull request, and the steps only the owner can take before anything is published.

## What runs on a pull request

| Workflow | Job | What it proves |
| --- | --- | --- |
| `ci.yml` | `verify`, `verify-examples`, `lint`, `docs-cookbooks`, `docs-snippets`, `docs-examples`, `docs-outputs-part`, `docs-outputs`, `workspace-tests`, `postgres`, `live-containers`, `memory-postgres`, `docker-image`, `hub`, `browser-engines`, `subagents-windows` | build, type-check, the unit and live suites, every docs gate, the blocking Windows subagent suites (`platform-macos` passes but is not required yet; it and the Windows smoke steps report without gating), and the browser `allowedOrigins` boundary in Chromium and Firefox, with WebKit's refusal of it (`browser-engines`) |
| `ci.yml` | `cli-bundle-update` | install.sh's bundle builds (`bundle.mjs` refuses a load site outside `packages/studio/src/module-scope.ts`, except the forged-tool realm module, pinned whole by `FORGED_CONTEXT_MODULE_DIGEST` in `scripts/release/load-sites.mjs` and the only module that may load `node:vm`), and with the real `install.sh` (`installer-update-proof.mjs`): `omega update --yes` swaps in a newer version and keeps the copy it replaced, `omega update rollback` puts that copy back, a second rollback returns, and the four user files the proof plants (in the install directory, beside the CLI, next to the command and in the working directory) keep their type, mode and sha256. It builds and proves on every push to main and every manual run, and on a pull request or merge group that touches a path `scripts/ci/cli-bundle-update-scope.mjs` lists (the workspace packages the bundle inlines, the installers, `scripts/release/`, the scope script, and the CI, release and publish workflows); on any other change it passes, and its summary says it had nothing to build or prove |
| `repository-hygiene.yml` | `repository-hygiene` | the tracked tree's hygiene rules |
| `confinement.yml` | `confinement-macos`, `confinement-linux` | the live sandbox tests ran on macOS and Linux and none was skipped (`scripts/confinement-tests.mjs`); runs on changes to confinement code and on every push to `develop` |
| `docker-publish.yml` | `docker-smoke` | the six Docker images build (CLI, agent server, Studio, sandbox, computer-use, browser take-over), carry their OCI title and run as non-root; the server and Studio become healthy and refuse the API without the bearer token; the sandbox has its tools with no network on a read-only root. On a `v*` tag its `docker-publish` job, in the `ghcr-publish` environment after the owner's approval, pushes five images to GHCR |
| `security-gitleaks.yml` | `gitleaks` | plain gitleaks over the working tree with `.gitleaks.toml`, inline allow comments ignored |
| `security.yml` | `workflow-policy` | every workflow, and every local action a workflow uses, passes the workflow policy, actionlint and zizmor |
| `security.yml` | `secrets` | no unreviewed secret in this change's commits or in the commit's tree (gitleaks) |
| `security.yml` | `dependencies` | no high or critical advisory the baseline does not accept (OSV-Scanner) |
| `security.yml` | `sast` | no Semgrep finding the baseline does not list |
| `security.yml` | `codeql-part`, `codeql` | CodeQL's default security suite over the JavaScript, TypeScript and Python of the commit, divided over parallel jobs; `codeql` fails unless every part passed and together they ran the whole suite (see "CodeQL in parallel parts") |

The Studio page's browser suite (`packages/studio-ui/e2e`, Chromium, Firefox and WebKit) is not wired in `ci.yml` yet; run it locally with `pnpm --filter "@omega/cli..." build`, Playwright's browsers installed, then `pnpm --filter @omega/studio-ui test:e2e`.

`security.yml` also runs `secrets-history` (gitleaks over commit history) every Tuesday and on manual dispatch.

## CodeQL in parallel parts

One CodeQL job needed 103 minutes for a push to `main` (7a8d395b): reading the TypeScript 10, importing it
4, the JavaScript queries 85, Python 1.3 and the database upload 2. So `security.yml` runs it as `codeql-part`,
one job for Python and ten for JavaScript, and `codeql`, which joins them. Every part reads the same commit and
the same files with the pinned bundle; only the queries are divided.

- `scripts/ci/security/codeql-parts.json` lists the query ids of every JavaScript part but `javascript-rest`,
  which runs the default suite without the listed ones. A query that a new bundle adds runs there with no edit;
  move it to a listed part when that part becomes the slowest.
- CodeQL reads TypeScript on one thread, whatever `threads` says. `codeql.mjs extract` runs its extractor on four
  groups of directories at once. The last one takes every path the others were not given, so a new directory is
  always read. The facts it writes are the same, file for file, as those of one extractor.
- Each part records the queries that left a result in its database and the bundle's default suite. `codeql.mjs
  merge` refuses a missing or repeated part, another commit, a query of the suite that did not run, one that ran
  twice, and a merge that lost a result.
- On a pull request with fewer than 300 changed files CodeQL reports only on the changed lines, and every part asks
  GitHub for those lines itself. If a part gets no answer, it scans everything; `merge` refuses such a mix. Rerun all
  jobs then.
- On a pull request the action leaves out queries that CodeQL tags `exclude-from-incremental`. The pinned bundle has
  none. If a newer bundle has one, every pull request fails with "did not run": check this when you change the
  bundle, and let `record` leave those queries out of the suite on pull requests.
- `codeql` keeps the name `CodeQL (public repository only)`, which the ruleset requires. It has `always()`, because
  a skipped check does not block a merge, and accepts nothing but success from every part.

GitHub knows an analysis by its workflow file, job id, matrix and category (`.github/workflows/security.yml:codeql`,
none, `omega-oss`), and compares a pull request with the same analysis on its base. The parts upload no results; the
`codeql` job uploads the joined ones once under those same values, so no alert is closed or opened by the split.
Do not rename the job or the category, and do not let the parts upload on their own: the old analysis would stay
on the Security page, and its alerts would stay open there even once fixed, until somebody deletes it.

Measured on 7a8d395b: the divided and the undivided analysis give the same 651 alerts (rule, file, line, column and
fingerprint). In three rules that can name several sources (`js/insufficient-password-hash`,
`js/polynomial-redos`, `js/shell-command-injection-from-environment`) CodeQL's choice of the source in the message
differs from run to run; two undivided runs over one commit differ in the same way.

To try a new division, change the lists and run a part's queries against one database; `--evaluator-log` with
`codeql generate log-summary` gives the time of each step and the queries that need it. About 1,100 thread-seconds
are needed by every data-flow query and repeated in each part, so more parts help less and less.

## The workflow policy

`scripts/ci/workflow-policy/check.mjs` reads every file in `.github/workflows`, every tracked local
action (`action.yml` or `action.yaml`), and every local action a workflow or an action names
(`uses: $/<path>` or `uses: ./<path>`), against `.github/workflow-policy.json`. A composite action's
steps get the same supply and injection rules as a job's, so a mutable third-party reference or an
event field in a `run:` inside `.github/actions/...` is refused like one in a workflow. Each rule has a
seed under `scripts/ci/security/selftest/fixtures` (workflows, and local actions under `actions/`) on
which it is the only finding. Every entry in `.github/workflows` must be a regular file named `*.yml` or
`*.yaml` in lower case: anything else (an upper-case `ZZ.YML`, a README, a subdirectory, a symlink) stops
the policy check and `workflow-scan.mjs` with exit 2, "nothing was checked", because no gate would
read it and GitHub does not document whether it runs one.

| Rule | Refuses |
| --- | --- |
| `action-not-pinned` | a `uses:` that is a tag or branch instead of a full commit SHA (`docker://` needs a digest), and a workspace-relative `./` reference: write `$/<path>`, GitHub's self-repository form, which resolves at the workflow's own commit so no earlier step can change what runs |
| `action-not-locked` | a SHA that is not the commit `scripts/ci/security/actions.lock.json` reviewed, or a missing or wrong `# <tag>` comment |
| `unpinned-container-image` | a `services:` or `container:` image without `@sha256:`, and a Docker action whose image is a tag or a Dockerfile built at run time |
| `long-lived-publish-token` | any npm, PyPI or twine secret in any spelling (`secrets.X`, `secrets['X']`, any letter case), a secret by a computed name (`secrets[inputs.x]`) or the whole `secrets` context, `NODE_AUTH_TOKEN`, an npm `_auth`, `_authToken` or `_password` setting (an `npm_config_*` variable such as `npm_config_//registry.npmjs.org/:_authToken`, or written into an `.npmrc`), and a password for the PyPI publish action: publishing is trusted publishing only |
| `forbidden-trigger` | `pull_request_target` and `workflow_run` |
| `untrusted-expression-in-run` | `${{ }}` in a `run:` script (or github-script's `script:`) that reads an event field, an input, a step output, `env`, `secrets` or any other value an outsider can set, in any letter case (GitHub compares context names case-insensitively); pass it through `env:` and quote the variable |
| `secrets-in-untrusted-trigger` | a secret other than `GITHUB_TOKEN` in any spelling GitHub accepts (any letter case, an expression split over lines, the whole context as in `toJSON(secrets)`, an `if:`), or `secrets: inherit`, in a workflow a pull request, issue, comment, discussion or wiki edit can start |
| `top-level-permissions` | a workflow-level token that is not `permissions: {}` |
| `job-permissions-missing` | a job that does not name its own `permissions:` |
| `write-permission-not-allowed` | a write scope the policy's `writeScopes` does not list for that workflow file and job |
| `self-hosted-runner` | any runner label that is not GitHub-hosted; no staging or test VM is ever a runner here |
| `checkout-persists-credentials` | `actions/checkout` without `persist-credentials: false` |
| `job-timeout-missing` | a job without `timeout-minutes` |
| `publish-without-protected-environment` | a job that publishes (it holds `id-token: write`, uses the PyPI publish action or runs a publish command) outside `publish.yml`'s `publish-npm` job and its environment, and a local action that publishes (a publish command inside it would be invisible to the job that uses it) |
| `publish-trigger-not-dispatch-only` | a publish workflow that anything but `workflow_dispatch` can start, except a `push` trigger in `publish.yml` limited to exactly `branches: [<publish.releaseBranch>]` |
| `publish-approval-not-verified` | a publish job whose first script is not exactly `node scripts/ci/publish/verify-approval.mjs --environment <its environment>` with only `name`, `id`, `env` (the job's own token) and `run` (so no `\|\| true`, second command, other script, `if:`, `continue-on-error`, `shell:` or `working-directory:`); a job or workflow that lets a step run after that step fails (`continue-on-error`, a status function such as `always()` or `success() \|\| true` in a later `if:`) or changes what it runs (`defaults.run`, `NODE_OPTIONS`, a checkout of another repository, ref or path before it) |
| `local-action-unreadable` | a local reference the policy cannot read: no `action.yml` or `action.yaml` there, a path outside the repository or with an `@ref`, or a reusable workflow outside `.github/workflows` |
| `scanner-suppression-comment` | a `# shellcheck disable=` directive or a `# zizmor: ignore[...]` comment anywhere in a workflow or action: a workflow finding is fixed, never accepted |
| `unsupported-yaml` | anchors, aliases, merge keys, explicit tags, duplicate keys, several documents: YAML a reviewer could read differently from GitHub |

Expressions are delimited the way GitHub's template reader delimits them (`parseScalar` in
actions/languageservices' workflow-parser, read on 2026-10-21: a `'` toggles "inside a literal" and only
a `}}` outside one closes the expression), so `${{ format('}}{0}', X) }}` is one expression that
references `X`; actionlint 1.7.12 and zizmor 1.30.1 read it the same way.
A computed index (`secrets[inputs.name]`) is read as a reference to any property of that context, and
the index's own references are read too.

Local actions today: the repository has none. actionlint 1.7.12 predates GitHub's `$/` syntax (July
2026) and refuses it with its `action` rule, and zizmor's `self-repository` audit refuses `./`, so with
the pinned tools no local action reference passes the workflow gate. Adding the first one needs an
actionlint release that reads `$/`, pinned by SHA-256 like the other scanner tools (at least 14 days old).

To pin or bump an action: pick a release at least 14 days old, resolve its tag to a commit with
`gh api repos/<owner>/<repo>/git/ref/tags/<tag>` (and `git/tags/<sha>` when the tag is annotated), add
or update its entry in `actions.lock.json`, and write the `uses:` line as
`owner/repo@<commit> # <tag>`. The policy's unit tests fail on a pin younger than 14 days or a lock entry
no workflow uses.

## The scanners

Every scanner binary is pinned with its SHA-256 digests in `scripts/ci/security/tools.lock.json`
(gitleaks 8.30.1, OSV-Scanner 2.6.0, actionlint 1.7.12 with ShellCheck 0.11.0, zizmor 1.30.1, Semgrep
1.185.0 with semgrep-rules `a84ff9cc`; the CodeQL bundle 2.27.1 for the public repository).
`install.mjs` checks each artifact's sha256 before extracting it and each binary's after, into a
private directory. No scanner's marketplace action is used.

Each scan job first runs `selftest.mjs` for its own tool: the tool must report its seed (a fake AWS
key, lodash 4.17.11 and PyYAML 5.3, SQL built by concatenation in JavaScript, TypeScript and Python,
and the workflow seeds) and nothing else under the seed directory, or the job fails before it scans.
The real scan reads the commit's tracked files written byte for byte from git's object store, not a
`git archive` export (that applies the tree's own `.gitattributes`, so a committed `export-ignore`
would drop files from every tree scan), and drops a finding in the seed directory only on a file whose
bytes are the recorded seed.

`baseline.json` is the only way a finding passes. The kit's own files under `scripts/ci/security`
(its scanner configs, rules and scripts) also decide what is reported; they are reviewed like the
baseline, and a test pins the two configs that could let something through (`gitleaks.toml`'s one
digest allowlist, `zizmor.yml`'s hash-pin policy). Every other way a wired scanner can be told, from
inside the tree it scans, to skip a finding is closed, by a flag where the tool has one and otherwise by
refusing the file anywhere in the scanned tree (`scripts/ci/security/suppressions.mjs` holds this
table; the self-test proves each row against the pinned binary with seeds written at run time):

| Scanner | In-tree suppression | How it is closed |
| --- | --- | --- |
| gitleaks | an inline `gitleaks:allow` comment | `--ignore-gitleaks-allow` |
| gitleaks | a `.gitleaksignore` file | an empty `--gitleaks-ignore-path`; history and change scans run from an empty directory with `GIT_DIR`; a tree holding one anywhere is refused |
| gitleaks | a secret inside an archive (gitleaks opens none by default) | `--max-archive-depth 8`: a `.zip`, `.tar`, `.tar.gz` or `.gz` is opened, in a tree and in history. Limits: gitleaks 8.30.1 does not open a `.tgz`, and skips a file it classes as binary (one NUL byte is enough), so a key after a NUL byte is not reported |
| OSV-Scanner | an `osv-scanner.toml` beside a lockfile or at the root (`IgnoredVulns`, `PackageOverrides`) | `--config` names an empty file the kit writes, which replaces the per-directory lookup; a tree holding one anywhere is refused |
| Semgrep | a `nosemgrep` comment | `--disable-nosem` |
| Semgrep | a `.semgrepignore` in any directory (1.178.0 reads nested ones) | refused anywhere in the tree |
| Semgrep | its default skip list (`test/`, `tests/`, `build/`, `dist/`, `vendor/`, `node_modules/`, `*.min.js`), applied when no `.semgrepignore` exists | the kit writes its own empty `.semgrepignore` at the scanned root for the run |
| Semgrep | the 1 MB file size limit | `--max-target-bytes 0` |
| actionlint | a `.github/actionlint.yaml` whose `paths: ignore:` silences findings | `-config-file` names an empty file the kit writes |
| actionlint | a `.shellcheckrc` | actionlint runs ShellCheck with `--norc` |
| actionlint | a `# shellcheck disable=` directive in a `run:` script | refused by the policy (`scanner-suppression-comment`): ShellCheck has no switch that disregards it |
| zizmor | an inline `# zizmor: ignore[...]` comment, or ignore rules in a config | `--no-ignores`; the policy refuses the comment too |
| zizmor | a discovered `zizmor.yml`, `.gitignore` during collection | `--config scripts/ci/security/zizmor.yml` and explicit files, never a directory |

CI runs actionlint and zizmor through `scripts/ci/security/workflow-scan.mjs`, over the policy's own
file list (every workflow, every local action, `.github/dependabot.yml`), never as bare binaries.

OSV-Scanner reads every dependency lockfile among the commit's tracked files, found by enumeration
(`scripts/ci/security/lockfiles.mjs`), not a list of paths: by name per ecosystem (`pnpm-lock.yaml`,
`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `poetry.lock`, `uv.lock`, `Pipfile.lock`,
`pdm.lock`, `pylock*.toml`, `Cargo.lock`, `go.mod`, with a `go.sum` read through the `go.mod` beside
it, and pip's `*requirements*` and `*constraints*` files and any `.txt` under a `requirements/`
directory), and by content for a pip lock under any other name (every line pip requirement syntax with
at least one exact pin, as in the kit's own hashed `python-requirements.lock`). The scan fails when a tracked file looks like a lock it cannot read (any other
`*.lock`, `*.lockb` or `*.lockfile`, or a `go.sum` with no `go.mod`) and when OSV-Scanner's own
discovery over the same tree reads a file the enumeration did not list; the self-test plants lockfiles
under each name the gate once dropped and proves each blocks. The boundary: a pip file under a name that
is neither pip's (`*requirements*`, `*constraints*`, `requirements/`) nor `*.lock`, `*.lockb` or
`*.lockfile`, and that holds a line the content test does not accept (a bare URL or a local path, say), is
neither scanned nor refused, and OSV-Scanner's own discovery does not read such a name either. Give a pip
lock one of those names: under a pip name it is scanned whatever its lines, and under a `*.lock` name a
line the content test does not accept fails the scan.

The one exception is the scan scope, `scripts/ci/security/scan-scope.json`: a reviewed list of exclusions,
each a single path glob for one tool (`*` within a path segment, `**` across segments, optionally limited
to lockfile `kinds`) with a `reason`, an `owner` listed in `baseline.json`, the `accepted` date and an
`expires` date at most 30 days later. Today it holds one: pip requirement files under any `fixtures/`
directory (proof environments for test fixtures, never installed by the CLI, the SDKs or a published
package). Like a baseline entry it fails closed: once `expires` is past, or when an entry lacks a reason
or owner or lives longer than 30 days, `scan.mjs` fails (exit 1) instead of scanning less. Nothing under
`scripts/ci/security/` (the kit's hashed lock and the seeds) can be excluded, and OSV-Scanner's own
discovery reading an excluded file is not a miss, but reading any other unlisted file still is. The scan
receipt (`--out`) records the applied `scopeExclusions` and every `excludedLockfiles` entry (path, kind,
pattern, owner, expiry), and its `scope` line says how many lockfiles were left out. Renewing an entry
is a reviewed edit like a baseline entry (a second reviewer who is not the author); the way to retire it
is to pin or hash-lock each fixture and delete it. Advisories on a lockfile that is now excluded no
longer match any baseline entry; the baseline's entries for such a file are reported as stale and are
removed by a reviewed edit.

A scan must also have read what it scanned. OSV-Scanner must list at least one package for every
lockfile it was given (`--all-packages`), so a lockfile it read as empty fails the scan; Semgrep must
list every tracked JavaScript, TypeScript and Python file as scanned (Semgrep 1.178.0 does not read
`.mts`/`.cts` files, of which three are tracked, all `.d.mts` type declarations); and the
gate blocks a complete scan in which a tool reported no finding at all while its baseline entries went
stale.

`gate.mjs` then blocks every gitleaks finding, every high-impact Semgrep finding (severity ERROR or
impact HIGH) and every high or critical advisory (or one with no score) that
`scripts/ci/security/baseline.json` does not list by its exact fingerprint (an entry's `fingerprint`
field, the value `adapters.mjs` computes for the finding: the sha256, as 64 lowercase hex, of its
identity string, rule, file and the sha256 of the matched value for gitleaks and Semgrep, package and
advisory id for OSV; an advisory also by any alias OSV groups with it, for the same package and version: osv.dev adds aliases, such as a PYSEC record beside a
GHSA one, and OSV-Scanner may then name the advisory by the new one); the rest are reported. An
advisory is accepted for the lockfile its entry names and no other: the same advisory in another
lockfile is another install with its own reason, so it blocks until it has its own entry. A secret entry is
a reviewed false positive, fingerprinted through the sha256 of the matched value, never the value; so is a Semgrep
entry with `kind: "false-positive"`, through the sha256 of the matched source. The rule and the file
have their own fields; the fingerprint is a bare digest so that nothing in `baseline.json` reads as a
credential. The field was called `key`, and its value was the identity string itself
(`<rule>:<path>:<sha256>`), which gitleaks 8.30.1's default rules (49 matches) and the repository's
`.gitleaks.toml` (36) reported as a key followed by a token, through the rule id (`generic-api-key`) or
a path naming a key, a token or a secret. The gate refuses an entry that still carries `key`, or whose
fingerprint is not 64 lowercase hex (exit 2, naming the entry by index and tool, never its value), and
`node scripts/ci/security/baseline-migrate.mjs` replaces each value with its sha256 in place, renaming
a remaining `key`: no rescan is needed, since the sha256 of the old value is what the adapter computes
for the same finding. It leaves a digest as it is, refuses a value in neither form and prints counts
only. The gitleaks self-test checks that `baseline.json` reports nothing under gitleaks' default
config, the repository's `.gitleaks.toml` and the kit's `gitleaks.toml`, and, with values generated at
run time, that the first two still report an old-form value at that path and nothing once it is
digested. Every other entry is an
accepted risk with an owner (a person: a GitHub login listed in the baseline's `owners`, never a lane),
the work that fixes it (`tracking`) and an `expires` date at most 30 days after it was accepted, after
which it blocks again. A new advisory against a dependency that has not changed turns `dependencies`
red on every pull request until it is fixed or accepted here: that is the gate working. Changing
the baseline, the policy, the locks or a workflow is a security-sensitive change: it needs a second
reviewer who is not the author. That covers everything under `scripts/ci/` (the kit's configs,
rules and scripts as well as the baseline, the policy and the locks) and `.github/`.

Reproduce a job on a workstation (Node 22, from the repository root):

```sh
npm ci --ignore-scripts --prefix scripts/ci
node scripts/ci/security/install.mjs --tools /tmp/omega-tools            # add --semgrep on Linux x64 with Python 3.12
node scripts/ci/security/selftest.mjs --tools /tmp/omega-tools --only workflows,gitleaks,osv-scanner
node scripts/ci/workflow-policy/check.mjs
node scripts/ci/security/workflow-scan.mjs --tools /tmp/omega-tools
node scripts/ci/security/scan.mjs --tools /tmp/omega-tools --tool gitleaks --mode tree --out /tmp/gitleaks.json
node scripts/ci/security/gate.mjs --findings /tmp/gitleaks.json
```

## The owner-approved publish

`publish.yml` is the only workflow that can publish. It starts in one of two ways:

- **A push to `publish.releaseBranch` (`main`).** `guard` skips cleanly when the commit already carries
  a `v*` tag or its message says `[skip release]`. Otherwise the version is the release dry-run's plan
  at that commit (`scripts/version-policy/release-plan.mjs`: the last release recorded in
  `release/version-policy.json`, the pending changesets and the Breaking entries), never a version
  derived from tags: a plan with problems (for example a Breaking entry in a non-major release)
  refuses, and a plan with nothing to release skips. `reserve-tag` then creates `v<version>` at the
  commit before any publish job starts (an atomic ref create that fails when the tag exists), so a
  later merge never plans the same version for another commit; until that release is recorded in
  `release/version-policy.json` and its changesets are shipped, every later push release refuses on
  the existing tag. The PyPI and GHCR jobs also refuse a version the registry already holds.
- **A hand dispatch on a release tag `v<version>`** (minor, major and RC releases).

Then:

1. `guard` refuses unless the tag's commit is the commit being built (on a dispatch), the repository is public, it
   is the canonical repository named in `.github/workflow-policy.json` (`publish.repository`: `future-agi/omega`),
   and the release notes that the release dry-run (`scripts/version-policy/release-plan.mjs`, with `--version <version>`) plans
   at that commit keep no relative link. They keep every relative link when `publish.repository` is
   unset, and any relative link that leaves the repository once it is set.
   It then runs `verify-green-checks.mjs` (see below).
2. `reserve-tag` creates the tag on a push release, and on a dispatch only confirms the tag the guard
   verified; every publish job needs it.
3. `build` packs the release with no token and no write scope, using the release packaging
   (`scripts/release/build-release.mjs`, `release/distribution.json`), and writes the npm publish plan.
   The plan refuses any Python artifact, any npm name that does not derive from the configured
   `names.npm` coordinate, any third-party-held npm name (`@omega/*`), another version,
   changed bytes, a `private` package, a package staged for any registry but npm's, and a build from a
   dirty tree.
4. `publish-npm` runs in the protected environment `npm-publish`.
   Its first script, `verify-approval.mjs`, reads back from GitHub that admins cannot bypass the
   environment and that only tags matching `v*` or the branch `main` can deploy to it. One model serves
   both triggers: when the environment has required reviewers, they include a policy approver and an
   approver approved this run (push or dispatch); when it has none (hands-free), a push to `main`
   passes and a dispatch passes only when GitHub names a policy approver as the run's triggering
   actor. Any gap or API error refuses. It holds `id-token: write`, `actions: read` and `contents: read` only.
5. npm publishes with trusted publishing and provenance (the pinned npm CLI 11.21.2 in
   `scripts/ci/publish`). The workflow uses npm trusted publishing rather than a stored registry token.

### Green CI before a new major

A commit's required CI is the newest run of each of **Omega OSS CI**, **Version policy** and
**Repository hygiene** on that commit (`REQUIRED_WORKFLOWS` in
`scripts/ci/publish/verify-green-checks.mjs`; this repository's own runs only, never a pull request's).
It is green when each of those runs completed with `success`. A failed, cancelled or skipped run is
red, and so is a required workflow with no run on the commit. Every release path runs
`verify-green-checks.mjs` with the release version, and the version decides what it does:

- **A release that opens a new major line** (`N.0.0`, or a pre-release of it) publishes only from a
  green commit. Any other state refuses, and so does any error reading the runs from GitHub.
- Omega stays on 1.x: `MAX_MAJOR` in `scripts/ci/publish/guard.mjs` refuses a 2.0.0 first. So the
  rule above applies once the owner raises `MAX_MAJOR` for a new major. `guard` does not wait for CI,
  and Omega OSS CI on main takes hours. Release a new major by a dispatch of `publish.yml` on its tag,
  once CI on the tagged commit has finished green.
- **Every other release** (a 1.x minor or patch, and each release on merge to main) is report-only.
  The script reads the commit's runs once and prints each required workflow that is not green as a
  warning on the run. It passes, even when the read fails. The release on merge starts while that
  commit's CI is still running, and main's CI is often red or cancelled by the next merge. A hard
  gate there would stop every 1.x release.

Where it runs:

- `publish.yml`: `guard` runs the check once the version is resolved. Every public publish job (npm,
  PyPI, GHCR, the GitHub Release with the CLI tarball and Homebrew formula, VS Code) needs `guard`.
- `docker-publish.yml` (images on a pushed `v*` tag) and `release-npm.yml` (the npm release dry
  run): a new major waits up to 120 minutes for its commit's required CI, then refuses unless it is
  green. Re-run the job once CI is green. Any other version is report-only.
- Nobody publishes by hand (`npm publish` from a laptop, `docker push`, `twine upload`). A manual
  publish skips this check. npm `@future-agi/omega` 1.0.1 was published at 03:59:45Z on 2026-12-11
  by no workflow run, while that commit's CI was red. If an emergency forces a manual publish, check
  the commit's required runs first and record them in the release notes.

### Owner steps before the first publish

These are settings and registrations only the owner can make. Until each is done, the publish refuses.

1. Create the public repository and set `publish.repository` in `.github/workflow-policy.json` to it.
2. Confirm the approver logins in `publish.approvers` (today `nik13` and `NVJKKartik`).
3. In the repository's settings, create the environment `npm-publish` with:
   "Allow administrators to bypass" off, and deployment branches and tags = selected, with the tag rule
   `v*` and the branch rule `main` (and no other rule). Required reviewers = the approver (not a team)
   makes every release, including each push release, wait for the approver's click; leave required
   reviewers empty for hands-free push releases (a hand dispatch then has to be started by the approver).
4. Register the npm trusted publisher.
   - npm has no pending publisher: a trusted publisher can be added only to a package that already exists, and one that
     has not published within 2 days of being added expires (it must then be deleted and added again).
     Checked against docs.npmjs.com/trusted-publishers and the `npm trust` page on 2026-10-20. So each
     npm package the release publishes (the `npm` list of the build job's publish plan) is bootstrapped once by the owner:
     1. From the owner's own npm account with two-factor authentication, publish a placeholder `0.0.0`
        of the package: a directory holding only a `package.json` (the name, `"version": "0.0.0"`, a
        description saying the name is reserved and the first release is published from CI with
        provenance, the license and the repository) and a README, then `npm publish --access public`.
        The owner authenticates npm and follows its publish prompts. This bootstrap procedure is separate from CI trusted publishing.
     2. When the release is ready to go out within 2 days, add the trusted publisher: on npmjs.com,
        Packages > the package > Settings > Trusted publishing (this repository, workflow `publish.yml`,
        environment `npm-publish`), or `npm trust github <package> --repo <owner>/<repo> --file
        publish.yml --env npm-publish --allow-publish` (npm 11.15.0 or later; the pinned CLI in
        `scripts/ci/publish` is 11.21.2).
     3. Run the publish (below) within those 2 days.
     4. Once it has published: Settings > Publishing access > "Require two-factor authentication and
        disallow tokens", and `npm deprecate <package>@0.0.0 "placeholder; use the latest release"`.
        Then `node scripts/release/registry-leftovers.mjs` (anonymous, from a machine with no credentials) must
        exit 0: no public version other than a release is left undeprecated, and no test image repository is public
        (`scripts/release/README.md`, "Public registries hold only releases").
   - `publish-npm.mjs` checks every package of the plan before publishing any: one that is not on npm
     yet refuses the run, naming this step, so a missed bootstrap never leaves a half-published release.
5. Confirm that no stored npm or PyPI token exists in the repository or organization secrets. (The npm
   organization `future-agi` (the `@future-agi` scope) is Future AGI's, as the owner confirmed on 2026-11-01.)
6. Make the gates block merges. A red job stops nothing until it is a required status check. In a
   ruleset for the default branch: require a pull request with at least one approval from someone other than
   the author, block force pushes and deletions, and require these status checks to pass,
   each with the source set to GitHub Actions (so no other app or commit status with the same name can
   satisfy it): `workflow policy, actionlint and zizmor`, `gitleaks over this change and this commit's tree`,
   `OSV-Scanner over every lockfile`, `Semgrep (the SAST gate)` (security.yml); `gitleaks over the working tree`
   (security-gitleaks.yml); `docker-smoke` (docker-publish.yml); `repository-hygiene`
   (repository-hygiene.yml); `verify`, `verify-examples`, `lint`, `docs-cookbooks`, `docs-examples` (it fails unless `docs-cookbooks` and
   every part of `docs-snippets` passed), `docs-outputs` (it fails unless every part of `docs-outputs-part` passed),
   `workspace-tests` (one check per shard, `workspace-tests (core-1)` to `workspace-tests (providers)`; require each),
   `subagents-windows`, `postgres`,
   `live-containers`, `memory-postgres`, `docker-image`, `hub`, `browser-engines`, `cli-bundle-update` (ci.yml);
   `api-reports` (version-policy.yml). The list is `requiredChecks` in `.github/workflow-policy.json`; a test fails when
   a job every pull request runs is missing from it, unless the job has `continue-on-error: true`: such a job
   reports without gating merges (version-policy.yml's `node-lines`, the Node lines not yet in the support
   matrix), so it need not be required. Require `CodeQL (public repository only)` (security.yml) too, but none of its
   `codeql-part` jobs: it fails unless all of them passed. It is not in that list, because it runs only while the
   repository is public. Require code scanning results (CodeQL) on the default branch.
7. Restrict release tags. In a tag ruleset targeting `refs/tags/v*`: restrict creations, updates and
   deletions, with only the approver on the bypass list. The environment reviewer is still the gate on
   every publish; this stops a writer from pushing a release tag on a commit whose `publish.yml` was
   changed, so the approver is not the only check on what that tag runs.
8. Let releases reach the Homebrew tap. `publish.yml`'s `publish-homebrew-tap` job opens a pull request on
   `future-agi/homebrew-tap` with the release's `omega.rb`, after `publish-github-release`. It is skipped until
   all of this exists:
   - The GitHub App `futureagi-release-bot` installed on `future-agi/homebrew-tap` (it needs Contents and
     Pull requests: read and write, which it already has).
   - The repository variable `HOMEBREW_TAP_APP_CLIENT_ID` set to that app's client ID (`futureagi-release-bot`: `Iv23li9oUGtCilw9uynN`). A job-level `if:` cannot read a
     secret, so this variable is the switch.
   - The environment `homebrew-tap`, set up as in step 3 (no administrator bypass, the tag rule `v*` and the
     branch rule `main`), holding the secret `HOMEBREW_TAP_APP_PRIVATE_KEY`: a private key of that app.
   The token it mints can reach only `future-agi/homebrew-tap`. The tap's ruleset requires a pull request on
   `main`, so a person still merges each one.

9. Provision and pin the standalone CLI release signing key (details below). `RELEASE_SIGNING_PRIVATE_KEY` is
   provisioned in the `github-release` environment and its SPKI public key (`scripts/release/release-signing-public.pem`,
   SHA-256 `50eb095bb24bf6b7d407f1a614bff020a31de79d652e4cfc39bf749f84730c18`) is pinned in `scripts/release/release-signing-key.json`. Repository variable
   `REQUIRE_RELEASE_SIGNING=true` will be flipped only after the next release dry run signs and verifies cleanly.
10. Publish the VS Code extension (optional). `publish.yml`'s `publish-vscode` job runs only when dispatched by hand
    with `publish_vscode`. Create the environment `vscode-publish`, set up as in step 3, with the secret `VSCE_PAT`: a
    VS Code Marketplace token for the publisher `future-agi`. Without it the job refuses. The job also publishes the
    same `.vsix` to Open VSX, and skips that step until both of these exist:
    - The secret `OVSX_PAT` in the same environment: an open-vsx.org access token whose account owns the
      `future-agi` namespace (create it once with `npx ovsx@0.10.2 create-namespace future-agi`). Without it the
      step prints a notice and passes.
    - The repository variable `OVSX_PUBLISH_ENABLED` set to `true`.
    After the first publish succeeds, update `docs/public-docs/get-started/editor-extension.md`, which says that the
    extension is not on either marketplace yet.

The npm trusted publisher is bound to the file name `publish.yml` and the `npm-publish` environment:
renaming any of them breaks publishing until the registrations are updated.

### CLI release archive signing key (long-lived Ed25519 custody, pinning, and rotation)

`publish.yml`'s `publish-github-release` job signs the standalone Omega CLI archive, SLSA v1.0 provenance
statement, CycloneDX 1.5 SBOM, `SHA256SUMS.txt`, and `release-metadata.json` using a **long-lived Ed25519
keypair** (not keyless OIDC / Fulcio signing) so clean machines can verify releases with zero-dependency
`openssl pkeyutl` or `scripts/release/cli-archive-provenance.mjs verify`.

1. **Generate and provision the private key (owner only, offline):**
   - Generate an Ed25519 private key and derive its SPKI public key and SHA-256 fingerprint offline on a
     trusted owner machine:
     ```bash
     umask 077
     openssl genpkey -algorithm ED25519 -out /tmp/omega-release-signing-private.pem
     openssl pkey -in /tmp/omega-release-signing-private.pem -pubout -out /tmp/release-signing-public.pem
     sha256sum /tmp/release-signing-public.pem
     ```
   - Store the contents of `/tmp/omega-release-signing-private.pem` in the protected `github-release` GitHub
     Environment secret `RELEASE_SIGNING_PRIVATE_KEY` (never as a repository-wide or organization secret, and
     never committed to git). Shred the temporary private key file from local disk after backing it up in the
     owner's encrypted offline vault / hardware-backed password manager.
   - The `publish-github-release` job reads `RELEASE_SIGNING_PRIVATE_KEY` only from the environment in memory,
     never writes the private key to disk, and never uploads it as a release asset or workflow artifact.
2. **Pin the derived public key SHA-256 fingerprint out of band in the repository:**
   - Commit `scripts/release/release-signing-public.pem`, record its 64-hex SHA-256 digest (`50eb095bb24bf6b7d407f1a614bff020a31de79d652e4cfc39bf749f84730c18`) in
     `scripts/release/release-signing-key.json` (`pinnedPublicKeySha256`), and update the pinned fingerprint
     reference in `docs/maintainers/release-verification.md`.
   - After merging that PR and confirming the next release dry run signs and verifies cleanly, set the repository
     variable `REQUIRE_RELEASE_SIGNING` to `true`. Once set,
     `publish-github-release` fails closed if `RELEASE_SIGNING_PRIVATE_KEY` is missing, malformed, or derives a
     public key whose SHA-256 does not match `scripts/release/release-signing-key.json`.
   - Out-of-band pinning is mandatory: `release-signing-public.pem` attached to a GitHub Release is not trusted
     until its SHA-256 matches the pinned value in the repository (or `--expected-key-sha256`).
3. **Custody, access control, rotation, and emergency revocation:**
   - **Custody & access control:** Only repository approvers listed in `publish.approvers` may access the
     offline backup of the private key or modify secrets in the `github-release` environment. Keep the
     `github-release` environment locked down as in step 3 (no administrator bypass, `v*` tag and `main` branch
     rules only).
   - **Planned rotation:** Generate a new Ed25519 keypair offline, append the previous key's SHA-256 and active
     release range to `rotatedFrom` in `scripts/release/release-signing-key.json`, update `pinnedPublicKeySha256`
     to the new key's SHA-256, update `docs/maintainers/release-verification.md`, merge the PR to `main`, and
     replace `RELEASE_SIGNING_PRIVATE_KEY` in the `github-release` environment before cutting the next release.
   - **Emergency revocation (suspected key compromise):** Immediately delete or replace `RELEASE_SIGNING_PRIVATE_KEY`
     in the `github-release` environment, mark the compromised key's entry in `scripts/release/release-signing-key.json`
     (`rotatedFrom`) and `docs/maintainers/release-verification.md` as revoked with the last-known-good release
     tag, audit GitHub Release assets and `github-release` workflow runs since the compromise window, and cut a
     fresh signed patch release with the newly pinned key.

## Not covered here

- Container vulnerability scanning (Trivy), SBOM signing (Syft/cosign), and DAST baseline scans (ZAP) are
  not yet wired into this repository's workflows, although `ci.yml` builds a Docker image (`docker-image`)
  and Trivy's SHA-256 digests are pinned in `scripts/ci/security/tools.lock.json`.
- gitleaks skips a file it classes as binary and does not open a `.tgz` (the suppression table above).
- CODEOWNERS for the second-reviewer rule on `scripts/ci/` and `.github/` is a repository file the owner
  adds with the people who review them.
