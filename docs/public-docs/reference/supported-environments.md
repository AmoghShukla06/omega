# Supported environments
<!-- page: type=reference status=ready -->

Node versions, operating systems and Docker, and which of them CI tests. A row marked tested names the CI jobs that run on it; a row marked not tested may work, and nothing in CI shows it.

## Node.js

The libraries declare `"engines": { "node": ">=22.18.0" }`: `node:sqlite` works without a flag, and Node.js strips TypeScript types by default from release 22.18, so `omega dev` can run a TypeScript project with plain `node` ([Node's TypeScript support](https://nodejs.org/api/typescript.html)).

On Linux, official Node.js 22 builds require **glibc 2.28 or later**. Alpine and other musl-based systems are outside that Node build profile. A host that already runs Node.js 22.18 or later installs normally; when Node is missing or too old, the standalone installer names musl or an older glibc in its error. On those hosts, install Node from the distribution, or use the [GHCR container image](../get-started/installation.md#quick-install-ga-v182) or a matching [unofficial Node.js build](https://github.com/nodejs/unofficial-builds). Omega's JavaScript bundle has no separate glibc floor, but it still needs a Node runtime that can execute it.

| Node line | Status | CI jobs | Node's end of life |
| --- | --- | --- | --- |
| 22 | Tested | `verify`, `postgres` and `live-containers` in `.github/workflows/ci.yml`, on `ubuntu-latest` | 2027-04-30 |
| 24 | Not tested | None that gate merges | 2028-04-30 |
| 26 | Not tested | None that gate merges | 2029-04-30 |
| 20 | Not supported | Below the 22.18 floor | 2026-04-30 (ended) |

The version-policy workflow's `node-lines` job runs the version-policy tests and the SDK examples on the 24 and 26 lines without gating merges. A line moves to tested once that job gates. End-of-life dates are from the [Node.js release schedule](https://github.com/nodejs/Release#release-schedule).

## Operating systems

| Operating system | Status | CI jobs |
| --- | --- | --- |
| Linux x64 | Tested | `verify` and `docker-image` in `.github/workflows/ci.yml`, on `ubuntu-latest` |
| Windows x64 | Partial | `subagents-windows`, on `windows-latest`: a required setup-and-one-shell smoke plus the core and CLI subagent suites; the native platform smoke reports without gating until it has passed there |
| macOS arm64 | Partial | `platform-macos`, on `macos-latest`: the native platform smoke, which does not gate merges until it has passed there |
| Linux arm64 | Not tested | None |

## TUI terminal compatibility

The TUI keeps its input protocol terminal-neutral. It does not enable the Windows `win32-input-mode` private mode; if a ConPTY hop selects it, the input guard decodes its `KEY_EVENT_RECORD` sequences, including records split across reads, and ignores key-up records. The rows below describe the evidence currently checked in CI, not a promise that every host has been soaked.

| Terminal or transport | Input handling | Evidence |
| --- | --- | --- |
| Windows Terminal / ConPTY | Supported defensively | Win32 record decoder unit tests; real Windows TUI soak not run |
| conhost / legacy Windows console | Supported defensively | Same decoder; real host soak not run |
| VS Code integrated terminal | Standard VT input | Shared input-guard unit tests; real host soak not run |
| iTerm2, kitty, WezTerm | Enhanced keys and bracketed paste | Shared input-guard unit tests; real host soak not run |
| tmux, SSH | Split escape/reply handling | Shared input-guard unit tests; real transport soak not run |
| mintty / Git Bash, Zellij | Standard VT input expected | No host-specific CI or soak |

## Docker

| Image | Status | CI jobs |
| --- | --- | --- |
| The CLI image, built `FROM node:22-bookworm-slim` | Tested | `docker-image` in `.github/workflows/ci.yml` builds it and runs `help`, `--version` and its non-root user |

## How support changes

- A Node line or an operating system is added once CI tests it. That is a minor change.
- Dropping one is a breaking change, made only in a major release, and listed in the changelog under **Breaking**. A Node line is dropped no earlier than Node's own end of life for it.
- [Versioning](../help/versioning.md) has the rest of the version promise.

## Check the table against CI

Every row is data in `release/support-matrix.json`. A check reads each CI job a row names from the workflow file and fails when the job is missing, runs on another runner, sets another Node version, or does not gate merges for a row marked tested. It also checks the Node floor against every published package's `engines` and the Docker base image against the `Dockerfile`, and that this page's tables list the same rows with the same status:

```text
tested     Node 22  (.github/workflows/ci.yml#verify, .github/workflows/ci.yml#postgres, .github/workflows/ci.yml#live-containers)
not tested Node 24
not tested Node 26
tested     Linux x64  (.github/workflows/ci.yml#verify, .github/workflows/ci.yml#docker-image)
partial    Windows x64  (.github/workflows/ci.yml#subagents-windows)
partial    macOS arm64  (.github/workflows/ci.yml#platform-macos)
not tested Linux arm64
tested     Docker image  (.github/workflows/ci.yml#docker-image)
```

Sources: the rows are `release/support-matrix.json`; the check is `scripts/version-policy/check-support-matrix.mjs`; the floors it compares are in `packages/core/package.json` and `Dockerfile`.
