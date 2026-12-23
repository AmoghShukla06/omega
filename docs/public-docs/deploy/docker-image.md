# Docker image check and contents
<!-- page: type=reference status=ready applies-to=cli -->

## Check that it works

The container runs `node -- /app/packages/cli/dist/index.js help` from `/app`: its entrypoint, then its default command. The check reads both from the Dockerfile, runs that command against a built checkout and prints what `docker run --rm omega-cli` prints on stdout:

<!-- verified-by: examples/docs/deploy/docker/container-command.test.ts -->
```bash
node --import tsx examples/docs/deploy/docker/container-command.ts
```

<!-- output-of: node --import tsx examples/docs/deploy/docker/container-command.ts -->
```text
$ node -- /app/packages/cli/dist/index.js help
omega — terminal-first agent framework

Getting started:
  omega setup                            connect a model (guided first-run)
  omega chat                             start the terminal chat experience
  omega login [<vendor>|--provider <id>]  connect Gateway (--device), OAuth, or API key
  omega auth status                      show configured credentials (no secrets)
  omega doctor                           diagnose your environment

Build & run agents:
  omega init [dir]                       scaffold an agent project (spec, workflow, eval)
  omega project export|import <archive> [--json]  move local chat state as a portable snapshot
  omega export --definition <omega-agent.json> --out <dir> [--json]  export an archive as a runnable project
  omega run --spec <file> --input "..."  run an agent spec
  omega validate --spec <file>           validate an agent spec
  omega dev [--project <dir>]            open local Studio for a project
  omega agents run "<task>" --model <spec> --workspace <dir>
                                         run Omega Agents with explicit model/workspace
  omega subagent run --command <cli> --task "..."
                                         run one command-line subagent (omega subagent list finds past runs)
  omega serve --token-file <path>        serve a Studio project in production
  omega deploy --local-docker            deploy a Studio project (or --control-plane <url> or --region <name>)

More:
  omega <command> --help                 options for a single command
  omega help --all                       every public command, grouped

Docs: https://docs.futureagi.com/docs/omega · https://docs.futureagi.com/docs/omega/get-started/quickstart · https://docs.futureagi.com/docs/omega/reference/sdk-api
```

Nothing goes to stderr: the CLI drops Node.js's SQLite experimental warning.

<details><summary>Source</summary>

The test (`examples/docs/deploy/docker/container-command.test.ts`) checks the stages, entrypoint, default command and compose file against the files. The CLI drops the SQLite warning (`packages/cli/src/quiet-sqlite-warning.ts:12-22`).

</details>

## What the image contains

| Part | In the image |
| --- | --- |
| Base | `node:22-bookworm-slim`, with `corepack` enabled and `NODE_ENV=production` |
| `/app` | The production tree: the root `package.json` and `node_modules` without dev dependencies, and of `@omega/cli` and the workspace packages it depends on, `package.json`, `dist/`, `node_modules` links, a README and LICENSE where there is one, `@omega/core`'s `provisioners/`, and `packages/hub`'s plain JavaScript (`src/`, `schema/`, `template/`), which has no build step. No other source, tests, `docs/`, `examples/` or `scripts/`. `tsx` stays, as a root runtime dependency, so an image built on this one can run TypeScript |
| Built code | `dist/` of `@omega/cli` and the workspace packages it depends on; nothing from your host's `dist/` |
| User | `node` (uid 1000), which owns `/app` and can write `/app/.omega`; `HOME` is `/home/node`, so `~/.omega` is `/home/node/.omega` |
| Ports and health check | None declared. The default `help` command opens no listener; `omega web`, `omega serve` and `omega dev` open one |
| Left out | `.git`, `.github`, your `node_modules` and `dist/`, `.env` files other than the root `.env.example`, `backup.json`, `memory-backup.json`, `*-backup.json` and every `.omega/` |

To update, rebuild the image from a newer checkout. The container is not a git checkout. With no valid release source from `OMEGA_RELEASE_BASE_URL`, the user config's `releaseBaseUrl` or an accepted installer record, `omega update` prints `no release server is configured, so there is nothing to check (no network request was made)` and exits 1.

<details><summary>Source</summary>

The install is classified as a git checkout only when its entry script is inside a git repository (`packages/cli/src/update/update-command.ts:84-110`), and `.dockerignore` leaves `.git` out. The release server has no default; a valid environment URL takes precedence over the persisted `releaseBaseUrl` (`packages/cli/src/update/release-source.ts:29`, `packages/cli/src/update/release-source.ts:114-121`, `packages/cli/src/update/release-source.ts:371-379`). An installer-recorded source is a fallback only for an install whose ownership check accepts it (`packages/cli/src/update/installer-release-source.ts:54-88`). With no source, a user-invoked update exits 1 (`packages/cli/src/update/update-command.ts:438-444`, `packages/cli/src/update/update-command.ts:356-357`). The default help command prints and returns (`packages/cli/src/cli-main.ts:871-879`); `omega web` opens its HTTP listener (`packages/cli/src/web-command.ts:670-672`, `packages/cli/src/web-command.ts:1921-1943`), `omega serve` starts the agent server (`packages/cli/src/serve-command.ts:232-241`, `packages/agent-server/src/serve/agent-server.ts:492-507`), and `omega dev` starts Studio (`packages/cli/src/dev/dev-command.ts:308-317`, `packages/cli/src/dev/dev-start.ts:205-216`).

</details>
