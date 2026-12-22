# Running the version policy

How maintainers keep Omega's version promise ([Versioning](../public-docs/help/versioning.md)) day to
day, at a release, and when a long-lived branch merges. The checks are in `scripts/version-policy/`
and run in `.github/workflows/version-policy.yml`.

## The files

| File | What it holds | Who writes it |
| --- | --- | --- |
| `release/version-policy.json` | The rules, and `releases`: one `{ version, date, commit }` per published release | The release step below, after a publish |
| `release/export-stability.json` | The tier of every typed entry point of every published library | A reviewed change, with a changeset |
| `release/support-matrix.json` | Node lines, operating systems, Docker and Python, with the CI jobs behind each | A reviewed change; the docs table must follow |
| `api-reports/<package>/<entry>.api.md` | API Extractor's report of each entry point | `pnpm api:reports`, never by hand |
| `.changeset/*.md` | One file per change, until the release that ships it | The pull request that makes the change |
| `tools/api-extractor/` | API Extractor 7.59.2, pinned in its own npm lockfile, outside the workspace | A dependency update, resolved with `--before` two weeks back |

## A pull request that changes an API

```sh
node scripts/version-policy/build-filters.mjs --build
# runs pnpm --filter <library>... --sort build for every library in release/export-stability.json
npm ci --ignore-scripts --prefix tools/api-extractor
pnpm api:reports                      # rewrite the reports from the build, and the versioning page's stability summary
git diff --stat api-reports           # review what changed
node scripts/version-policy/check-api-changes.mjs --base origin/main
```

The last command names each package whose reports changed and the bump it needs; add the changeset
it asks for (`.changeset/README.md`). A Breaking changeset also needs its `Upgrade:` paragraph, and the
change still gets its hand-written CHANGELOG.md entry and, for library code, an Upgrading section.

A report diff is textual. When the gate calls a change breaking and every existing caller still works
(an optional trailing parameter, a widened type), record that with an `api-compatible` note; the
reviewer checks the reason. The reports do not see behaviour: a change that keeps a signature and
breaks callers (a new default, a stricter validation) is Breaking by judgement, and its changeset says
so.

Members are compared whatever form a declaration has, and wherever an object literal sits in it, at
every depth (`scripts/version-policy/lib/api-member-tree.mjs`). The gate prints a member by its path:
`Thing.id` for a member of the declaration's first literal, `Thing.(2).text` for one of its second
(a union's second arm, the body after a type parameter's constraint or a heritage type argument, a
return type after a parameter literal), `Thing.run.text` for a member of the literal `run` spells out,
and `Thing.(run:static)` for a static member. Literals after the first are numbered by position, so
reordering the arms of a union reads as removals; reorder arms only in a major, or not at all. Adding
a literal ahead of an existing one renumbers it the same way: a new parameter with an inline object
type before a method's inline return type moves `Thing.run.ok` to `Thing.run.(2).ok`, and a new type
parameter with an inline constraint on an interface moves every member of its body, so both read as
removals. Give the new type a name (`run(options?: RunOptions): {...}`) and nothing moves. An
interface that becomes a type alias or a class, a class that becomes abstract, or a declaration that
gains a namespace of its name is a `changed` declaration, which a note can waive, and each member it
loses is `removed`, which no note waives and the dry-run holds to the deprecation window. Members are
grouped by what a statement declares (a type, a value, a function's literals, a namespace), so an
interface that becomes a function loses its members. A member nested in a removed member goes with
it (the removal of the outer member is the finding); the members of a literal the old side did not
have, such as a new union arm, come with the change to the text that holds it. To deprecate a union
arm before removing it, deprecate each of its members (or the whole type) in a minor release.

Extracting a literal into a named type (`connect(options: { a; b? })` to
`connect(options: ConnectOptions)` with `interface ConnectOptions { a; b? }`), or inlining one, is
compared through that type (`scripts/version-policy/lib/api-inline-types.mjs`): the change of text is a
`changed` item that needs its reviewed note, and the members are compared with the named type's, so a
member it lacks is still `removed`. That holds only for the plain case: the two texts differ by
exactly that swap, the declaration is one statement, and the name is a plain `interface N {...}` or
`type N = {...};` of the same report, without type parameters, heritage or `@deprecated`. Make an
extraction its own change; anything else reads as removals. A member of a named type that is inlined
and removed in the same release reads as never deprecated in the dry-run, so deprecate and remove it
in separate releases.

Overloads are signatures, not members:
dropping one is a `changed` declaration, and a note is right only when the remaining signatures accept
every call the dropped one did (`f(a: string)` and `f(a: number)` merged into `f(a: string | number)`).
The overloads of one member are one member, and so are the members of their literals: a member gone
from every overload is removed, gone from some is a change of the member.
A name declared by several statements (overloads, merged interfaces) is deprecated when every
statement carries `@deprecated`, and a member when every statement that declares it does, as
TypeScript reads them: the gate reports a deprecation, and the dry-run's window accepts one, only then.
A member nested in a deprecated member is deprecated with it.

A changeset on the base may be edited before its release, to reword it or raise its bump. The gate
fails an edit that drops a package, lowers a bump or drops an `Upgrade:` paragraph, and the dry-run
asks every pending changeset again for the Upgrade paragraph an evolving break needs.

## Branch protection

The gate judges a pull request by the files it changes, and `scripts/version-policy/`,
`release/*.json`, `api-reports/` and `.changeset/` are such files too. Two repository settings close
that loop, and neither exists yet; the owner names the maintainers who hold them:

- `main` and every `release/*` branch require the `Version policy / api-reports` check. The workflow
  also runs on a push to those branches (a direct merge commit, such as an accepted lane merged into
  `release/omega-launch`), comparing with the commit before the push. Each push gets its own run, so
  a second push never cancels the run that checks the first; a pull request's newer run does replace
  its older one.
- A CODEOWNERS entry gives `scripts/version-policy/`, `release/*.json`, `api-reports/README.md` and
  `.changeset/README.md` to the maintainers, with code-owner review required, so a change to the
  rules is reviewed by someone other than its author. Lowering a tier needs no such entry: the gate
  already reads it as a break.

## Breaking and Changed after the first release

**Breaking** means a break of a stable item, and only a major release ships one: the dry-run fails a
release that does not bump the major while `### Breaking` under `## Unreleased` in CHANGELOG.md, or
under `## Unreleased` or `## [Unreleased]` in any `packages/<dir>/CHANGELOG.md` (a private
package's included), has entries, and a `Breaking:` changeset always bumps `major`. It also fails on
a changelog that writes either heading, or a Breaking entry's `- `, in a form it does not read
(`## [Unreleased] - <date>`, `### Breaking changes`, a second `### Breaking`, a `* ` item), and on
fenced code that never closes, which would hide every line after it, so no entry in those forms is
skipped without a word (an entry is a `- ` at the start of its line; an indented `- `, or a `-` and a
tab, is neither counted nor named). A break of an evolving or experimental item goes under
**Changed** (`Changed:` in the changeset), and for an evolving item the changeset carries an
`Upgrade:` paragraph; the gate asks for one. Before the first release, CHANGELOG.md still lists every
break under **Breaking**, and those entries ship in the first release.

## Merging a branch that changed packages

A branch that changed `packages/{core,memory,sdk,studio-protocol,studio-ui}/src` and was cut before
`api-reports/` existed (or before its latest regeneration) leaves the committed reports stale after
the merge, so `api-reports.mjs --check` fails. In the merge, or right after it:

1. Build the published libraries (the command above).
2. `pnpm api:reports`, and commit the reports with the versioning page's stability summary it rewrote (`pnpm check:api-reports` fails if the two disagree).
3. Run `check-api-changes.mjs --base <the release line before the merge>` and add the changesets it
   asks for: for each package, one changeset that bumps what the gate reports, with the merged
   branch's CHANGELOG entries as its summary.
4. If `docs/public-docs/help/versioning.md` shows stale totals, refresh its output block:
   `node scripts/check-doc-outputs.mjs --fix --paths docs/public-docs/help/versioning.md`, review,
   commit.

## A release

The commit a release is built from sets each package's `version` to the release's version. In that
commit, run `node scripts/docs/generators/claims.mjs`: it rewrites `scripts/docs/claims.json` and the
text of every `<!-- n: version:<package> -->` token in `docs/public-docs`, so the pages that state the
current version say the new one with no hand edit (`node scripts/docs/generators/claims.mjs --check`,
in `pnpm docs:generated-check`, fails until it has run).

1. `node scripts/version-policy/release-plan.mjs --version <x.y.z> --notes <file>`. It must pass with
   the version the release is built as. The notes are the changesets, grouped by section, and under
   Breaking every Breaking entry under `## Unreleased` in CHANGELOG.md and in each package's own
   CHANGELOG.md (`## Unreleased` or `## [Unreleased]`), private packages included, copied as written,
   one group per changelog. An entry whose text is a Breaking changeset's summary (with or without
   its `Upgrade:` paragraph) is left to the changeset; one with another section's changeset text, or
   that words the same change differently, is listed too. The plan counts every entry the notes list
   under Breaking. A relative link in the notes points at
   `https://github.com/<publish.repository>/blob/v<version>/<path>` (`publish.repository` in
   `.github/workflow-policy.json`, the repository and tag publish.yml releases from). Until that is
   set every link stays as written, and so does a link that leaves the repository: the dry-run then
   warns and still passes. Its `notes-links` check reads `warn`, and a line
   `WARN notes-links: the notes keep <N> relative links because <why>, ...` names the first three.
   Step 2's publish refuses such notes, so set `publish.repository` before this step (owner step 1
   in `docs/maintainers/CI-SECURITY.md`).
2. Build and publish the release as that same version, from the commit the dry-run passed on: the
   owner dispatches `.github/workflows/publish.yml` on the tag `v<version>` and approves each
   environment (`docs/maintainers/CI-SECURITY.md`, "The owner-approved publish";
   `docs/maintainers/SDK-PUBLISHING.md` lists the steps before the first one). Its first job,
   `scripts/ci/publish/guard.mjs`, plans the notes again at the tag, as this dry-run does without
   `--line`, and refuses the run while they keep a relative link, naming how many and the first
   three. No workflow publishes the notes themselves: they are step 1's file. What holds the record
   to the plan is step 3's gate: it runs the dry-run again at the commit the record names, with the
   version it records.
3. After the publish, in one commit:
   - append `{ "version", "date", "commit" }` to `releases` in `release/version-policy.json` (the
     full id of the commit the release was built from);
   - bump the root `package.json` and every `packages/*/package.json` manifest to that release
     version, and add matching release notes (`docs/public-docs/releases/<version>.md` linked from
     `docs/public-docs/site/nav/help.mjs` and `CHANGELOG.md` Highlights), checked by
     `scripts/version-policy/check-source-version.mjs` and `scripts/release/release-notes.test.mjs`;
   - delete the `.changeset/*.md` files the release shipped: only those that commit holds with the
     same text;
   - move the `## Unreleased` entries of CHANGELOG.md under a heading for the version (otherwise the
     next minor release's dry-run fails on them: every Breaking entry bumps the major), and those of
     each package's CHANGELOG.md likewise (otherwise the next release's notes list its Breaking
     entries again, and a release that does not bump the major fails on them);
   - add the release line to the table under "Where Omega stands today" in
     `docs/public-docs/help/versioning.md` and to "Supported versions" in SECURITY.md (the security
     policy check compares the two), with the security end date the dry-run printed for the previous
     major.

The first public release has no previous release: the plan is `firstPublicRelease.version`, and the
checks against a previous release report "not applicable". The owner chose 0.1.0 (`decided: true`); the policy
still does not use semver's 0.y.z exception, so a breaking change to a stable item increments the major from 0.x.

The release record is append-only: the pull-request gate fails a change that edits or drops a
recorded release (moving a release's commit forward would make later changes count as released), and
the dry-run fails when the last release's commit is not an ancestor of HEAD. Correcting a wrong
record is therefore a reviewed admin merge, never a routine change. Each release a change appends
must name a commit this repository has, that no earlier release names, and that descends from the
previous release of its major line (the first release of a line, from some recorded release). The
gate then runs the release dry-run at that commit, reading every file as the commit holds it, against
the releases recorded before it and on the release's date, with `--version` set to the version
recorded (a release of an older major is planned as `--line <N>`, the first release as the first
public release). The record is refused unless that plan passes: a stable break recorded as a patch or
a minor release, a removal whose deprecation never shipped, a Breaking entry in a minor, or a
version that is not the plan's cannot enter it, whether or not the dry-run was run before the build.
Changesets leave `.changeset/` only in the commit that records the release that shipped them: the
gate fails any other pull request that deletes, renames or copies one, and a recording pull request
that deletes one its release's commit does not hold unchanged (a changeset edited after the build
is pending again).

## A security release of the previous major

For 12 months after a major ships, the previous line gets security fixes as patch releases, from a
maintenance branch `release/<N>.x`. Releases are recorded on `main` only; the branch reads that
record.

1. Cut the branch once, at the commit the line's newest release was built from (its `commit` under
   `releases` on `main`): `git push origin <commit>:refs/heads/release/<N>.x`. That commit still
   holds the changesets and the `## Unreleased` changelog entries its release shipped; leave them, the
   dry-run counts everything already there as shipped.
2. Add the fix by pull request into `release/<N>.x`, with a `Security:` changeset that bumps `patch`
   (and its CHANGELOG.md entry under `### Security`).
3. On the branch, with `main` fetched:
   `node scripts/version-policy/release-plan.mjs --line <N> --record-from origin/main --version <N.x.y> --notes <file>`.
   It reads the release record from `main`, plans the next patch from the newest N.x release, and
   fails on a bump other than `patch`, a changeset other than `Security:`, an API change, or a date
   past the line's window. Run on a checked-out `release/<N>.x` without `--line <N>` and
   `--record-from`, it fails and names them. CI runs this plan on every pull request into and push to
   `release/<N>.x`, reading the record from the repository's default branch;
   `scripts/version-policy/maintenance-branch.test.mjs` runs that workflow step on a simulated
   `release/1.x` through a release and the next fix.
4. Build and publish from the branch, then record the release on `main`: append it to `releases`,
   after the newer major's entries, with the branch commit it was built from. The record accepts the
   next patch of an older line inside its window, and nothing else out of order. Nothing is recorded
   or deleted on the branch: its next dry-run reads the record from `main` and counts what that
   commit held as shipped.

## Changing a tier, a Node line or an operating system

- Raising a tier (experimental to evolving to stable) is a minor change with a changeset. Lowering one
  breaks what it promised: a major release.
- A Node line or an operating system becomes `tested` when a gating CI job runs on it; edit
  `release/support-matrix.json` and the table in `docs/public-docs/reference/supported-environments.md`
  together, and `node scripts/version-policy/check-support-matrix.mjs` checks both. The `node-lines`
  job runs Node 24 and 26 without gating so the evidence exists before the promotion.
