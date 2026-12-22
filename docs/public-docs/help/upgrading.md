# Upgrading
<!-- page: type=meta status=ready -->

How to move your copy of Omega to a newer release or commit, what to check afterwards, and what to change for each breaking change. For a Homebrew or a global npm installation, run `omega update`, which runs Homebrew or npm for you; for a source checkout, pull the repository and rebuild; a copy from `install.sh` updates itself from the release server you name.

## Defaults that are on in this release

These features are on without any setting. Each row says what it does, how to switch it off, and what it costs where it costs.

| Default | What it does | Turn it off | Cost |
| --- | --- | --- | --- |
| [Desktop Control connector](../integrations/tools/computer-use.md#options) | The default personal agent kit lists nine `computer_*` tools for controlling a Linux desktop in Docker. Calls still follow policy and fail if Docker or the computer-use provider is missing. | Pass `createPersonalAgentKit` a `connectors` list that omits `tool.desktop-control`. | — |
| [Studio page under `omega serve`](../reference/cli.md#omega-serve) | `omega serve` serves the Studio page on loopback, or on another address when an auth handler is configured. | `omega serve --no-studio`, `studio: false` in code, or `OMEGA_SERVE_NO_STUDIO=1`. | — |
| [Native LangGraph stream payloads](../deploy/frameworks/langgraph.md#native-payloads-in-studio-stream-modes) | Studio asks LangGraph for its own state updates and message chunks on ordinary bridge runs. | `omega dev --content-lane=off`. | Stores intermediate graph state and message data in the local run event log. |
| [Source timestamps](../memory/in-agents.md#memorypolicy) | Memory writes record when the input was accepted or the answer was produced, not when it was saved. | `memory.sourceTimestamps: false`. | One timestamp in stored metadata. |
| [Predicate-pair recall](../memory/retrieval-options.md#memoryretrievalpolicy-options) | For a question that compares two elapsed times for one subject, recall searches each side separately. | `memory.retrieval.predicatePairRecall: false`, or `memory.retrieval: {}`. | Two local lexical searches for eligible questions. |
| [Background update of an `install.sh` copy](#update-a-copy-installed-by-installsh) | With a release server named, `omega chat` checks it once a day and installs a newer version after that session exits. | `OMEGA_NO_AUTO_UPDATE=1`, `OMEGA_AUTO_UPDATE=0` or `"autoUpdate": false`; `OMEGA_NO_UPDATE_CHECK=1` or `OMEGA_OFFLINE=1` also stops the check. | One request a day to your release server, plus the download when it updates. |
| [Background npm update](#update-a-homebrew-or-npm-install) | Once a day, `omega chat` in a terminal outside CI checks for a newer version. A global npm install updates itself after that session exits; a Homebrew install gets a notice. | `OMEGA_NO_AUTO_UPDATE=1`, `OMEGA_AUTO_UPDATE=0` or `"autoUpdate": false`; `OMEGA_NO_UPDATE_CHECK=1` or `OMEGA_OFFLINE=1` also stops the check. | One request a day to `registry.npmjs.org` or `raw.githubusercontent.com`, plus the npm download when it updates. |
| Assistant statements on import | `ingestMemoryConversation` with a fact writer keeps the assistant's own statements as quotes attributed to the assistant. | `assistantStatements: false` in the import options. | Up to one extra bounded fact-writer call per import, and storage for accepted quotes. |
| [Turn neighbours](../memory/retrieval-options.md#memoryretrievalpolicy-options) | A matching conversation turn also brings the turn before and after it from the same session. | `memory.retrieval: {}`. | Neighbours use slots in the existing result limit. |
| [Reply promotion](../memory/retrieval-options.md#replypromotion) | Recall moves a reply next to the question it answers in the same conversation. | `memory.retrieval.replyPromotion: false`. | — |
| [Selector output cap](../memory/retrieval-options.md#agent-timeout-and-measured-latency) | On the routes `anthropic/api/claude-sonnet-4-6` and `google/vertex/gemini-2.5-flash`, agent memory recall caps the selector's output at 256 tokens. | `agent.memory.retrieval.answerTimeSelection: false` turns the selector off; a route outside that list keeps the selector without the cap. | At most 256 output tokens per selector attempt. |
| [Native structured output](../components/structured-output.md#native-structured-output) | `createProviderFromModel` sends an agent's output schema as the vendor's own structured-output format on its Responses, Chat Completions and Anthropic Messages routes, except a model the one-key gateway routes; a `400` or `422` that names the format is sent once more without it. | `nativeStructuredOutput: false`. | One more request per refused schema and provider. |

The memory recall rows apply to an agent with no `memory.retrieval` policy. Join completion and lexical association are off by default; set `memory.retrieval.joinCompletion` or `lexicalAssociation` to `true` to opt in. A direct store search leaves the rows above off, and an explicit ranking policy replaces the whole default profile.

<details><summary>Source</summary>

- `packages/core/src/connectors.ts:1150`
- `packages/agent-server/src/serve/agent-server.ts:319`
- `packages/studio-adapter-bridge/src/events.ts:367`
- `packages/core/src/runtime.ts:2736-2738`
- `packages/core/src/contexts.ts:167`
- `packages/memory/src/ingest/pipeline.ts:390`
- `packages/core/src/contexts.ts:171`
- `packages/core/src/contexts.ts:167`
- `packages/core/src/agent-memory-selection-reasoning.ts:82-87`
- `packages/core/src/models.ts:7303`

</details>

## Before you upgrade

Note the commit you are on, so you can read what changed since and go back if you need to:

```text title="Not run by CI: it reads your checkout"
git rev-parse --short HEAD
```

After the pull, `git diff <that-commit> HEAD -- CHANGELOG.md` shows the [changelog](../../../CHANGELOG.md) entries you are receiving. Read the **Breaking** ones first; each has a section below.

Your data stays where it is. Run stores, chat memory and releases live under `<workspace>/.omega/`, and credentials and configuration under `~/.omega/` ([Self-hosting](../deploy/self-hosting.md#state-and-secrets)). An upgrade rewrites neither, but back up the stores you depend on before a large jump, as [Memory operations](../deploy/memory-operations.md) describes.

During a rolling upgrade of Studio servers that share a Postgres run store, servers on the old version reject retries for thread seed keys written by the new version with HTTP 422. Finish upgrading all servers before relying on seed retries.

## Update a source checkout

From the repository root, pull, install and rebuild every package:

```text title="Not run by CI: it changes your checkout"
git pull --ff-only
pnpm install
pnpm build
```

`pnpm install` installs what the new lockfile changed, and `pnpm build` rebuilds every package in dependency order ([Installation](../get-started/installation.md#clone-and-build)). Code of yours that imports a package by path, such as `packages/sdk/dist/index.js`, reads the rebuilt files.

`omega update` does part of this for you; in these docs `omega` is the CLI built in your checkout ([Installation](../get-started/installation.md#check-your-setup)). It updates the checkout the running CLI was built from: it fetches, pulls with `--ff-only`, and rebuilds `@omega/cli` only. Run `pnpm install` and `pnpm build` after it, so the other packages match. The pull is fast-forward only, so it stops when your branch has diverged or your local changes conflict. With no upstream branch, it exits 1. `omega update --check` fetches and reports how many commits you are behind, without changing the checkout.

<details><summary>Source</summary>

`packages/cli/src/update/update-command.ts:252-355`; an equivalent directory-selected rebuild is `pnpm --filter ./packages/cli build` (implementation: `packages/cli/src/update/git-update.ts:65-74`).

</details>

## Update a copy installed by install.sh

`install.sh` installs a packed copy of the CLI under `~/.local/share/omega`, which does not point back at your checkout. `omega update` on that copy downloads a release only from a server you name with `OMEGA_RELEASE_BASE_URL`, or `releaseBaseUrl` in `~/.omega/config.json`. There is no default server, so without one it prints `no release server is configured, so there is nothing to check (no network request was made)` and exits 1. It names a setting it cannot use, such as an address without `https://`, and makes no request.

With a server named, `omega update --yes` downloads the newer release, checks it against the sha256 the server publishes, and swaps it in. It keeps the copy it replaced beside the new one, in a sibling `.cli.previous` directory, so that `omega update rollback` can put it back ([Go back](#go-back-to-an-earlier-commit)). The next update replaces the kept copy, so it costs the disk of one more copy of the CLI. Only one update or rollback runs at a time: a second one, say in another window, changes nothing and asks you to run it again.

You do not have to run it: such a copy also updates itself. Once a day, `omega chat` starts a background process that asks your server for the latest version. When there is a newer one, the process waits until that chat session exits, then downloads, checks and swaps it in the same way. It changes nothing while another `omega` process runs from the same install, and it does not bring back a version you left with `omega update rollback`. The next launch says which version it moved to. To choose the time yourself, set `OMEGA_NO_AUTO_UPDATE=1`, `OMEGA_AUTO_UPDATE=0`, or `"autoUpdate": false` in `~/.omega/config.json`; the update notice stays, and `omega update --yes` installs the version. `OMEGA_NO_UPDATE_CHECK=1` and `OMEGA_OFFLINE=1` turn off the daily check too.

A copy from the release installer (`scripts/install-remote.sh`) records the server it came from. `omega update` uses that server, but the background process does so only when you turn it on with `OMEGA_AUTO_UPDATE=1` or `"autoUpdate": true`.

To also require a signature, set `OMEGA_RELEASE_PUBLIC_KEY` to your Ed25519 public key: the PEM text, the PEM text with its line ends written as `\n`, or the path of a PEM file. `omega update` and the release installer (`scripts/install-remote.sh`) then download `latest.json.sig` and refuse a `latest.json` the key did not sign. With GitHub Releases, the signed file is `SHA256SUMS.txt`. The signature covers the whole file, last newline included; the `.sig` file holds the 64 signature bytes or their base64. When the value is blank or not such a key, both stop before they request anything.

A download that fails one of these checks is refused, and the installed copy stays as it is: the bytes differ from the published sha256, the archive cannot be read, a required file is missing, or the new copy does not start and report the expected version.

An older installed copy can refuse a good release behind an HTTP proxy, with a Node warning such as `EnvHttpProxyAgent is experimental` as the reason. The installed copy does the check, so run `NODE_NO_WARNINGS=1 omega update --yes` once to move to a later version. After that, `omega update --yes` needs nothing extra.

If something that is not an Omega install is already at that path, the update still goes ahead and leaves that path as it is. It then prints that the copy could not be kept, so rollback has nothing to put back.

To update such a copy, update your checkout as above, then run `./install.sh` again from it. That replaces the whole install, kept copy included, and `./install.sh uninstall` removes both.

<details><summary>Source</summary>

What `install.sh` installs: `install.sh:1-12`. The install kinds and the update route of each: `packages/cli/src/update/update-command.ts:97-117` and `packages/cli/src/update/update-command.ts:287-290`. The message with no server: `packages/cli/src/update/update-command.ts:359-361`, printed with exit 1 at `packages/cli/src/update/update-command.ts:419-428`. Where the replaced copy is kept: `packages/cli/src/update/bundle-rollback.ts:28-31`, and the swap keeps it at `packages/cli/scripts/apply-bundle-swap.sh:177-204`.

</details>

## Update a Homebrew or npm install

`omega update` finds out how the running copy was installed and runs that package manager. It prints each command before it runs it, shows the command's output, and ends with the old and the new version, which the new copy's `omega --version` reports. It has no time limit, because stopping `brew` or npm part-way would leave a broken install. While the background update below is running, `omega update` stops and asks you to run it again later.

| Installed with | What `omega update` runs | In the background |
| --- | --- | --- |
| Homebrew (`brew install future-agi/tap/omega`) | `brew update`, then `brew upgrade future-agi/tap/omega`, with the `brew` of the Homebrew prefix that installed omega | A notice on the next launch, with the command. Nothing is installed. |
| npm, globally (`npm install -g @future-agi/omega`) | `npm i -g` for `@future-agi/omega@latest`, into a new copy beside the installed one, which then takes its place | The same, after the session that found the update exits |
| npm, in a project's `node_modules` | Nothing. It prints `npm install @future-agi/omega@latest` for you to run in that project | A notice on the next launch |

Your installed omega keeps working when an update fails. npm never writes into the installed copy: the new copy gets a folder of its own beside it, named `.omega-update-…`. omega swaps the two only when the new copy is complete, starts, and can open a chat. Otherwise it says why, exits 1, deletes the new copy and keeps the old one.

For Homebrew, omega checks the chat after `brew upgrade`, and reports a failure when it does not start.

Before it runs anything, `omega update` checks the free disk space. It needs about 1.25 times the size of the installed copy, and 0.75 times that size for the package manager's downloads, which is about 170 MB when both are on one disk. With less, it changes nothing and prints how much it needs and how much is free. With no free space at all, `omega update` cannot write its lock file: it changes nothing, and says that another update is running.

Homebrew has no update for a single tap, so `brew update` refreshes all of them. `brew upgrade` also upgrades omega's dependencies when they are outdated, such as `node`. The upgrade keeps the replaced version in Homebrew's Cellar, so an omega session that is still open keeps working; `brew cleanup omega` removes it. omega never runs `sudo`: when you cannot write the Homebrew Cellar or the npm prefix, it prints the commands and exits 1. On Windows it prints the commands and does not run them. When the latest release is the one you have, it runs nothing.

Once a day, when `omega chat` starts in a terminal, a background process checks the latest version: the tap's formula on GitHub for Homebrew, and `registry.npmjs.org` for npm. It does not start in CI or when input or output is not a terminal. For a global npm install it then updates by itself. It waits until the `omega chat` session that started it exits, because an update deletes the files of the version that session is running. If any other omega process runs from the same install, such as a second `omega chat`, an `omega serve` or an `omega update`, it changes nothing that day and the notice stays. It looks just before npm starts, so it does not see a chat you open while npm is installing, a few seconds as a rule: omega then replaces the files under that chat, and you restart the chat. Then it checks again that the update is still wanted, because the session can run for hours. It takes the lock `~/.omega/auto-update.lock`, so only one update runs at a time, and writes npm's output to `~/.omega/auto-update.log`. When it finds too little space or another omega process, or the install fails, the last line of that file says why. It writes no line when it does not try: automatic updates are off, you rolled back from that version, or your user cannot write the npm folder. The next launch says once which version it moved to, links the release notes, and names `omega update rollback --yes`. If the update fails, nothing changes and the launch shows the update notice instead.

The background update never runs for Homebrew. A background `brew upgrade` could install a newer `node` for every formula that uses it, and `brew update` would hold Homebrew's lock while you run your own `brew` commands. Run `omega update` when the notice appears.

Turn the background npm update off with `OMEGA_NO_AUTO_UPDATE=1`, `OMEGA_AUTO_UPDATE=0`, or `"autoUpdate": false` in `~/.omega/config.json`; the notice stays. A value of `OMEGA_AUTO_UPDATE` or `"autoUpdate"` that Omega does not know, such as `disabled`, turns it off too, and `omega update --check` says so. `OMEGA_NO_UPDATE_CHECK=1` and `OMEGA_OFFLINE=1` turn off the daily check and the notice too, for every kind of install. With `OMEGA_OFFLINE=1`, `omega update` itself also makes no request: it says that offline mode is on and exits 1. `omega update rollback` works offline for a copy installed by `install.sh`. After `omega update rollback --yes`, the background update does not reinstall the version you left.

omega 1.9.0 and older let npm replace the installed copy in place. An update from one of those versions on a nearly full disk can leave an omega that does not start, or no `omega` command. `npm i -g` can then fail with `ENOTEMPTY`. To repair it:

1. Free about 170 MB of disk space.
2. Remove the folders npm left: `rm -rf "$(npm root -g)"/@future-agi/.omega-*`.
3. Install again: `npm i -g @future-agi/omega`.

`npm i -g` run by hand replaces the copy in place on any version, so it can leave the same folders. A later omega removes them itself when it updates, once they are an hour old: a newer one may belong to an npm that is still running, so omega leaves it for you to remove as in step 2. It removes only the names npm gives this package, and its own `.omega-update-…` folders from updates that were stopped. An update stopped while it deleted the old copy at the very end can leave a folder that omega does not remove; step 2 removes it too.

<details><summary>Source</summary>

`packages/cli/src/update/package-manager-update.ts`; the space check, the new copy's checks and the swap are in `packages/cli/src/update/staged-install.ts`; the detection is `classifyInstall` and `detectInstallMethod` in `packages/cli/src/update/update-command.ts`, and the one place that starts npm for it is `runRegistryUpdateNpm` in `packages/studio/src/module-scope.ts`.

</details>

## Roll back a registry install

A global npm install is npm's: `omega update` updates it with npm, as above. Before npm runs, `omega update` records the version that is installed, the package name and the npm prefix that owns it, in `registry-install-history.json` under your Omega home (`~/.omega`, or `OMEGA_HOME`). It keeps the last five and does not repeat the newest. Only a global install has a prefix; a copy inside a project's own `node_modules` is not recorded.

After an update, `omega update rollback` shows what it would run, and changes nothing:

<!-- verified-by: packages/cli/src/update/registry-rollback.test.ts -->
```text
omega update rollback — roll back to 1.0.0.
  will run: npm i -g --prefix /usr/local futureagi-omega@1.0.0
  npm fills a new copy beside the installed one, which it replaces once it starts.
  dry run: add --yes to run it.
```

`omega update rollback --yes` installs exactly that version, with no shell, in the same way as `omega update`. The disk must have room, and the new copy must report exactly the recorded version and open a chat.

It refuses, and runs nothing, when the recorded prefix is not the prefix that owns the running copy. If npm fails (no permission to write the prefix, no network, npm not on `PATH`), it exits 1, prints npm's own error line and the command to run by hand. The installed version stays. If `omega update` recorded nothing, it says so, and `omega update rollback --yes` exits 1. On Windows it prints the command and does not run it.

The record is checked when it is read. Every entry must name the package this copy was installed as, an exact version such as `1.0.0` (not a tag, range, URL, git or `file:` spec) and an absolute prefix. If any entry does not, rollback names the file, prints no command, runs nothing and exits 1; delete the file, and the next `omega update` records again. A printed command quotes any argument a shell would change, such as a prefix with a space.

<details><summary>Source</summary>

The record, the rollback and the npm command: `packages/cli/src/update/registry-rollback.ts`. Where it is called from: `packages/cli/src/update/update-command.ts`. The one place that starts npm: `runRegistryRollbackNpm` in `packages/studio/src/module-scope.ts`.

</details>

## After you upgrade

<!-- steps -->
### Check your setup

`omega doctor` checks Node.js, your model credentials, MCP servers and configuration files, and exits 1 if a check fails ([Get help](get-help.md#check-your-setup-first)).

### Check your saved specs

A spec file written by an older build may declare an older schema version, or none. Plan its migration, stamp it with the current version once it passes your checks, and plan again:

<!-- verified-by: examples/docs/help/hl3/upgrading/schema-stamp.test.ts -->
```bash
omega schema migration-plan --kind agent_spec --artifact omega.agent.json --check
omega schema stamp --kind agent_spec --artifact omega.agent.json --out omega.agent.json
omega schema migration-plan --kind agent_spec --artifact omega.agent.json --check
```

On an unversioned spec, the first command reports the gates a migration asks for, and exits 1 with `--check`:

<!-- output-of: node packages/cli/dist/index.js schema migration-plan --kind agent_spec --artifact omega.agent.json -->
```text
AgentSpec: review_required (unversioned -> 2026-05-25)
Risk: medium
Gates: schema_parser=required, framework_conformance=required, regression_replay=required, release_binding=required
Rollback: original_spec_fingerprint, previous_release_ref
Summary: AgentSpec is unversioned and needs migration review before it can be treated as 2026-05-25.
Readiness: review_required - Schema migration still needs gate evidence: schema_parser, framework_conformance, regression_replay, release_binding.
```

List the gates your own checks have passed with `--approved-gates`, such as `--approved-gates schema_parser,regression_replay`; with every gate listed, `--check` exits 0. After the stamp, the spec's `metadata` holds `omegaSchemaVersion` and `omegaSchemaArtifactKind`, and the plan says `current` and exits 0. `--kind` takes any kind that `omega schema artifacts` lists ([Versioning](versioning.md#schema-versions-of-saved-files)). Then run `omega validate --spec <file>` on each spec.

### Run your own checks

Run your tests and evals against the new build. [Testing](../production/testing.md) and [Evals](../production/evals.md) show how to make them run with no key, so they can run on every pull.
<!-- /steps -->

## Breaking changes and what to change

One section per **Breaking** entry of the changelog, newest first. A change to library code has a tested before and after; a change to the command line says what to do.

To find the sections that apply to you, search your code and scripts for these strings:

| Search for | Read |
| --- | --- |
| `FI_API_KEY` and `FI_SECRET_KEY` in the environment of a process that runs agents, with traces read or evaluated in Future AGI | [Future AGI traces carry no content unless you turn it on](#future-agi-traces-carry-no-content-unless-you-turn-it-on) |
| `RemotePrompts` implementations or test doubles for `client.prompts` | [RemotePrompts requires tags](#remoteprompts-requires-tags) |
| `error.data` read from an A2A `SendMessage` or `SendStreamingMessage` error, or the status of `POST /a2a/<id>/v1/message:send` checked for a model error | [A2A v1 errors carry ErrorInfo details](#a2a-v1-errors-carry-errorinfo-details) |
| A check of the HTTP status (404, 400, 413 or 502) of a `POST /a2a/<id>` JSON-RPC response | [JSON-RPC A2A errors answer HTTP 200](#json-rpc-a2a-errors-answer-http-200) |
| `.hasOwnProperty(`, `instanceof Object`, `` `${ `` or `String(` on a tool's `input` | [A tool's input objects have no prototype](#a-tools-input-objects-have-no-prototype) |
| `runJson` together with `maxModelCalls` or `toolCallLimits` | [runJson repair turns count toward call limits](#runjson-repair-turns-count-toward-call-limits) |
| `omega run` or `omega worker` in a script, with `omega mcp add` servers recorded, or `--mcp config` with `--durable --queued` | [omega run and omega worker start your user-scope MCP servers](#omega-run-and-omega-worker-start-your-user-scope-mcp-servers) |
| `omega gateway` with `--allow`, `TELEGRAM_ALLOWED_USERS` or `--session`, or an allowed group on the `omega serve` Telegram channel | [The Telegram bot keeps one session per sender](#the-telegram-bot-keeps-one-session-per-sender) |
| `LocalSandbox`, `DockerSandbox`, `tempDirectory`, `$TMPDIR` or `/tmp` in a command, `confineShell`, `network:`, `readOnlyPaths`, or a `mode: "local"` sandbox in a spec | [Local sandboxes hold network, temp files, read-only paths and output](#local-sandboxes-hold-network-temp-files-read-only-paths-and-output) |
| `trustedServer: true`, `"trusted": true` in an MCP server entry, or `omega mcp add --trusted` | [MCP tools without openWorldHint are open-world](#mcp-tools-without-openworldhint-are-open-world) |
| `importMcpTools`, `planMcpToolBridge` or `createMcpToolBridgePlan` with `namePrefix: ""` or one that begins a reserved name (such as `file_` or `web_`), a `connectAndRegisterMcpServer` `namespace` that does, or an MCP server named `browser` or starting with `browser-`, `browser_` or `browser:`, or named `file`, `edit`, `fetch`, `run`, `terminal`, `web`, `drive`, `advance`, `dispatch`, `continue` or `delegate` (or `run_task`, `run_task_tree`, `web_fetch`, `drive_task`, `advance_task`, `dispatch_task`, `continue_task` or `delegate_to`), in any case; a character other than an ASCII letter, a digit, `.` or `-` counts as `_`, so `browser playwright` and `web fetch` match too | [An MCP tool may not take a name Omega reserves](#an-mcp-tool-may-not-take-a-name-omega-reserves) |
| `omega web`, `omega chat` or `omega code-worker chat` in a script or CI job, run in a directory recorded reduced, or a check of their exit status | [Reduced directories ask, refuse or stop](#reduced-directories-ask-refuse-or-stop) |
| `.rollback(` on a `VersionedFileForgedToolStore` or `VersionedForgedToolLog`, or a re-save meant to clear a record's `runtime` | [rollback says what it did](#rollback-says-what-it-did) |
| A composite named `file_write`, `shell`, `fetch_url`, `browser_click` or another name Omega reserves for its own tools, or `createPermissionGuardedTool` with `mode: "all-permissions"` | [Composites may not take a reserved name, and may need a grant](#composites-may-not-take-a-reserved-name-and-may-need-a-grant) |
| `capabilityPlane`, or a `FORGED_TOOL:` line with a `toolName` | [The capability plane reads CAPABILITY lines](#the-capability-plane-reads-capability-lines) |
| `FORGED_TOOL:` in prompts or agent instructions, or a `.omega/forged-tools.json` in your project | [Team-written tools need a passing test](#team-written-tools-need-a-passing-test) |
| A forged tool's code that calls `eval`, `new Function` or `import()`, reads `process`, `fetch`, `URL`, `Buffer`, `TextEncoder`, `TextDecoder`, `btoa` or a global, or returns a BigInt or a function; a forged `node` tool whose dependency builds code from strings, or that uses WebAssembly in a sandbox | [A forged tool in your process cannot generate code from strings](#a-forged-tool-in-your-process-cannot-generate-code-from-strings) |
| `toolForgeEngine`, `improve_tool`, `forgesUsed`, `failedTests`, `admissionProbePasses`, or code that reads a forged tool's `{ ok: false, error }` content | [A failing forged call fails, and improve_tool needs a forge that can repair](#a-failing-forged-call-fails-and-improve_tool-needs-a-forge-that-can-repair) |
| `RuntimeToolForge`, `runForgeLoop`, `createIterativeCodegenFromProvider`, `abandonedReason`, `assertion: "matches"`, or a toolkit `forge_tool` call | [A forge needs a test to adopt a tool](#a-forge-needs-a-test-to-adopt-a-tool) |
| A forged tool, or a `forge_tool` call, named `file_write`, `shell` or another of Omega's own tools; code that wraps Omega's tools; an MCP tool in `/mode plan` | [Approval gates know Omega's own tools by identity](#approval-gates-know-omegas-own-tools-by-identity) |
| `new Proxy(` in an `approveTool` handler, a `preActionAuthorizer` or a guardrail check, a tool definition, the options of `new OmegaRuntime`, `createOmega`, `runAgent`, `createOmegaAppFromBrief`, `createMcpToolServer`, `createPermissionGuardedTool` or `instructionsLeakCheck`, an agent or its `guardrails` items, a run input, run or session options, a workflow run input, a memory tool's run context, a memory record builder's options, a memory record you store, a memory connector's blocks, a managed sandbox's options or records, a durable step's tenancy or a work queue submission | [A Proxy must hold the fields it answers](#a-proxy-must-hold-the-fields-it-answers) |
| `OmegaRemoteCapabilityPlane` or `MultiGoalCapabilityPlane` | [The capability plane publish resolves an id](#the-capability-plane-publish-resolves-an-id) |
| `createModelPoolHttpHandler`, `createCapabilityPlaneHttpHandler`, `createCapabilityRegistryHttpHandler`, `createLedgerHttpHandler` or `remoteBearerGuard` | [The fleet handlers need a caller check](#the-fleet-handlers-need-a-caller-check-and-a-tenant) |
| `createMemoryBackendHttpHandler` | [The memory HTTP handler needs a caller check](#the-memory-http-handler-needs-a-caller-check) |
| `compose_tool`, `createComposedToolFromProposal`, `fullAccess: false` with `forgedToolStore` or `forge_tool`, `governedAdmission`, or `--forge-governed` | [Composites, forged tools and sync_tools ask for approval](#composites-forged-tools-and-sync_tools-ask-for-approval) |
| `journal` in the options of `createOmega`, `OmegaRuntime`, `app.run`, `runJson` or `runAgent`'s `run` | [Journaled runs in flight run their tool calls again](#journaled-runs-in-flight-run-their-tool-calls-again) |
| `.prototype.` assigned or passed to `Object.defineProperty` in a tool, plugin, project module or polyfill that an Omega process loads | [Omega processes freeze the built-in prototypes](#omega-processes-freeze-the-built-in-prototypes) |
| A `fetch` wrapper that rebuilds `init`, `timeoutMs` on a model provider, a recorded model stream of your own, or an `isAdditionalReplaySafe` or `isTransient` rule that matches an error's message | [Model calls wait for the whole answer](#model-calls-wait-for-the-whole-answer) |
| `omega memory delete` with `--erase` or `--verify` in a script that reads the exit code | [omega memory delete --erase exits by its receipt](#omega-memory-delete---erase-exits-by-its-receipt) |
| `--provider`, `--backend`, `omega login <vendor>` or `omega models --provider` in a script that reads the exit code | [Unknown provider and backend names exit 2](#unknown-provider-and-backend-names-exit-2) |
| `authMode: "oauth"` on an `AnthropicMessagesProvider`, `ANTHROPIC_OAUTH_IMPERSONATION_SYSTEM_BLOCK`, `ANTHROPIC_OAUTH_BETA_HEADER`, `clientVersion`, or `omega login claude` and `omega login --reuse` in scripts | [Claude subscriptions: native OAuth or Claude Code](#claude-subscriptions-native-oauth-or-claude-code) |
| `signaturePolicy`, `trustedKeys`, `keyStore`, `trustProviders` or `allowSignatureJku` on an `A2AHttpClient`, one of its calls, `verifyA2AAgentCardSignatures` or `verifyA2AAgentCardSignaturesWithTrustProviders`, without `mode` | [A2A signature keys enforce by default](#a2a-signature-keys-enforce-by-default) |
| `requestV1`, `streamV1` or `remoteA2aAgent` with a `signaturePolicy`, or `signaturePolicy cannot be honoured` in a match on an error message | [A2A v1 calls check a signed card](#a2a-v1-calls-check-a-signed-card) |
| `runOmegaRoomRealtimeProviderConformance`, `runOmegaTelephonyRealtimeProviderConformance`, `runOmegaWebRealtimeProviderConformance`, `runOmegaRealtimeProviderConformanceKit`, `runOmegaRoboticsProviderConformanceKit`, `runOmegaRos2RoboticsProviderConformanceKit`, or `omega-realtime-provider-kit` and `omega-robotics-provider-kit` in scripts | [Conformance kits need a probe for each declared item](#conformance-kits-need-a-probe-for-each-declared-item) |
| `planContextRepairPolicyPromotion` or `contextRepairPolicies`, or a policy store the `omega context` repair commands wrote | [Context repair policies are bound to an org and user](#context-repair-policies-are-bound-to-an-org-and-user) |
| `createOmega` with more than one agent, `registerAgent`, `defineTeam` or `agentStep`, for an agent with no `tools` key that calls the app's tools | [An agent with no tools key gets no tools next to other agents](#an-agent-with-no-tools-key-gets-no-tools-next-to-other-agents) |
| `coming-soon` or `unavailable-coming-soon` in a script that reads `omega chat` JSON | [Chat JSON values that read not-available](#chat-json-values-that-read-not-available) |
| `startOmegaLocalWorkflowRuntimeProvider`, `startOmegaGraphWorkflowRuntimeProvider`, or `workflowApprovals` or `workflowResumes` in a job sent to a workflow provider | [Workflow providers need their token, and approvals name an approver](#workflow-providers-need-their-token-and-approvals-name-an-approver) |
| `runJson`, `"Error: Structured output"` in a match on `String(error)`, or an `OmegaStructuredRunResult` built by hand | [runJson repairs a bad reply](#runjson-repairs-a-bad-reply) |
| `PermissionController`, `createPermissionApprovalHandler`, `createPermissionGuardedTool`, a `PermissionStore` you wrote, or `omega permissions approve` | [Approval grants cover only the approved arguments](#approval-grants-cover-only-the-approved-arguments) |
| `omega subagent run` or `omega delegated-work` in scripts, for a worker that reads an API key or another variable from your shell | [Subagent workers start from a minimal environment](#subagent-workers-start-from-a-minimal-environment) |
| `toOpenTelemetryGenAIExport` | [toOpenTelemetryGenAIExport leaves out prompts and tool text](#toopentelemetrygenaiexport-leaves-out-prompts-and-tool-text) |
| `FutureAgiTraceExporter` | [FutureAgiTraceExporter sends Future AGI's request](#futureagitraceexporter-sends-future-agis-request) |
| `FI_API_KEY` and `FI_SECRET_KEY` in the environment of a process that runs agents | [Runs trace to Future AGI when its keys are set](#runs-trace-to-future-agi-when-its-keys-are-set) |
| No `trace` option, memory search over text that is not ASCII, `omega gateway`, `createBitemporalEnvelope`, `contractPolicy` with `handoffs`, `forgeSandbox` with `forgedToolStore`, a memory store's `put`, `memoryWriteGate`, an ingest's `writeGate`, `omega memory put`, `createMemoryTranslator`, `createManagedMemoryGate` or `retrievalMode: "ann"` on `PgVectorMemoryStore` | [Changed defaults](#changed-defaults) |
| `requireApproval: true` in `handoffPolicies` | [Handoffs that need approval](#handoffs-that-need-approval) |
| `minimum`, `maximum`, `minLength`, `maxLength`, `minItems` or `maxItems` in an `output` schema or a tool's `inputSchema` | [Stricter structured output](#stricter-structured-output) |
| `fullAccess: false`, `forge_tool` or `compose_tool` | [Forged and composed tools ask for approval](#forged-and-composed-tools-ask-for-approval) |
| `parameters:` in a tool object or a `tool()` call | [A tool needs an inputSchema](#a-tool-needs-an-inputschema) |
| `omega gateway`, `--backend gateway`, `self-improvement-gate`, `omega learn`, `--sandbox remote` or `omega a2a` | [Command-line changes](#command-line-changes) |
| `"work-item-id"`, `"fleet-run-id"`, `batchSize` or another name on [Deprecations](deprecations.md) | [Replace deprecated names](#replace-deprecated-names) |

For example, from your project's root:

<!-- verified-by: examples/docs/help/hl3/upgrading/search-your-code.test.ts -->
```bash
grep -rnE 'new Proxy\(|OmegaRemoteCapabilityPlane|MultiGoalCapabilityPlane|createModelPoolHttpHandler|createCapabilityPlaneHttpHandler|createCapabilityRegistryHttpHandler|createLedgerHttpHandler|remoteBearerGuard|createMemoryBackendHttpHandler|startOmega(Local|Graph)WorkflowRuntimeProvider|workflowApprovals|workflowResumes|PermissionController|createPermissionApprovalHandler|createPermissionGuardedTool|PermissionStore|permissions approve|FutureAgiTraceExporter|toOpenTelemetryGenAIExport|createBitemporalEnvelope|hasOwnProperty|forgeSandbox|contractPolicy|requireApproval: *true|(min|max)(imum|Length|Items)|fullAccess: *false|forge_tool|compose_tool|parameters:|runJson|OmegaStructuredRunResult|signaturePolicy|trustedKeys|keyStore|trustProviders|allowSignatureJku|verifyA2AAgentCardSignatures' --include='*.ts' --include='*.js' --include='*.mjs' --include='*.cjs' --exclude-dir=node_modules .
```

### Future AGI traces carry no content unless you turn it on

*Changelog: Unreleased. Off from `v1.1.0`; `1.2.0` was the first npm release with it off.* Up to `v1.0.1`, a run traced to Future AGI carried its prompts, answers and tool input and output unless `OMEGA_FI_CAPTURE_CONTENT` was `false`. From `v1.1.0` (`1.2.0` on npm), content is sent only when `OMEGA_FI_CAPTURE_CONTENT` is `true`, `1`, `on`, `yes` or `enabled`. With the variable unset, spans still arrive with their names, timing, models, token counts and ids, but with no input or output, so Future AGI's evaluations have nothing to score. `FutureAgiTraceExporter` and the sink's `captureContent` option also default to `false`.

To keep sending content, as before, set `OMEGA_FI_CAPTURE_CONTENT=true` in the environment of every process that runs agents. Leave it unset to keep prompts and tool payloads in the process. [Content and redaction](../integrations/observability/futureagi.md#content-and-redaction) says what is redacted when content is on.

<details><summary>Source</summary>

`packages/core/src/futureagi-tracing.ts:80` reads the variable; `packages/core/src/futureagi-content.ts:48` defaults `captureContent` to `false`.

</details>

### RemotePrompts requires tags

*Changelog: Unreleased.* Add `tags(promptId, options?)` to custom TypeScript implementations or test doubles of `RemotePrompts`. Return a promise for a `RemotePromptTagList` with `protocol: "studio-prompt/1"`, the `promptId`, and the `tags` array. Each pointer has `tag`, `versionId`, and `updatedAt`; use an empty array for a known prompt with no tags.

Clients from `connect()` do not need a code change. To list pointers, call `client.prompts.tags(promptId)`. See [Use prompts from code](../how-to/deploy/use-prompts-from-code.md) for the TypeScript and Python examples.

### A2A v1 errors carry ErrorInfo details

*Changelog: Unreleased.* The agent server's A2A endpoint follows A2A 1.0 §9.5 on its v1 methods (`SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask`, `ListTasks`, `SubscribeToTask`, the four v1 push configuration methods and `GetExtendedAgentCard`): a JSON-RPC error's `error.data` is an array of `google.rpc.ErrorInfo` objects. A model selection failure (code `-32000`, message `Model selection failed`) on `SendMessage` or `SendStreamingMessage` used to carry `error.data` as `{ code, model, reason? }`. It carries `[{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "omega.futureagi.com", metadata: { model, reason? } }]`, with `reason` `MODEL_UNKNOWN` or `MODEL_UNAVAILABLE`. An error with a code from `-32001` to `-32009` carries one ErrorInfo with the `a2a-protocol.org` domain, where it used to carry no data. Over HTTP+JSON, `POST /a2a/<id>/v1/message:send` and `message:stream` answer a model selection failure with HTTP 400 (`INVALID_ARGUMENT` for an unknown model, `FAILED_PRECONDITION` for an unavailable one) and the ErrorInfo in `details`; they used to answer HTTP 200 with an `INTERNAL` error body.

To upgrade a client of `SendMessage` or `SendStreamingMessage`, read the model from `error.data[0].metadata.model` and the Studio reason from `error.data[0].metadata.reason`, and match `error.data[0].reason` (`MODEL_UNKNOWN`, `MODEL_UNAVAILABLE`) where you matched `error.data.code`. Over HTTP+JSON, treat HTTP 400 as the refusal and read `error.details[0]`. The 0.3 methods (`message/send`, `message/stream` and `tasks/*`) keep `error.data` as `{ code, model, reason? }` and carry no data for other errors, so a client of those methods changes nothing.

### JSON-RPC A2A errors answer HTTP 200

*Changelog: Unreleased.* The agent server's A2A JSON-RPC endpoint (`POST /a2a/<id>`) answers every A2A or JSON-RPC protocol error with HTTP 200 and the error in the body, as the official A2A SDK servers do. Not found (`-32001`), invalid JSON, envelope or parameters (`-32700`, `-32600`, `-32602`), push notifications not supported (`-32003`), the upstream body-size refusal (`-32602`) and upstream failures (`-32603`) used to answer HTTP 404, 400, 413 and 502. Authorization, availability and draining refusals (`-32000`), the front server's 401, 403 and 405 refusals, the 406 refusal of a streaming call whose Accept excludes `text/event-stream`, and the 413 and 415 refusals made before the body is parsed keep their status. The HTTP+JSON routes under `/v1` keep their 400, 404 and 500 answers.

To upgrade a client that branched on the HTTP status of a JSON-RPC call, read `error.code` from the body of the HTTP 200 response. The official a2a-python client, and ADK's RemoteA2aAgent on top of it, need no change: they raise the typed error, such as TaskNotFoundError, from that response.

These responses count in `omega_http_responses_success_total` rather than `omega_http_responses_error_total`, so an alert on that error counter does not see A2A JSON-RPC errors.

### A tool's input objects have no prototype

*Changelog: Unreleased.* A validating tool registry validates a detached copy of the call's input and runs the tool's `execute` on that same copy. `OmegaRuntime`, `createOmega` and `runAgent` create a validating registry, unless `validateToolInput: false`. The copy holds own enumerable data only: inherited fields, accessors and functions are left out. Every object in it, nested ones too, has no prototype (it is made with `Object.create(null)`), so:

- `input.hasOwnProperty` is `undefined`; use `Object.hasOwn(input, key)`.
- `` `${input}` `` and `String(input)` throw a `TypeError`.
- `JSON.stringify(input)` and `{ ...input }` work.
- `input instanceof Object` is `false`.

Arrays are real arrays (`Array.isArray` is `true`) that carry copies of the `Array` methods, so `map`, `filter`, `join` and the rest work, while `arr instanceof Array` is `false`. A registry built without `validateInput` (`new ToolRegistry()`) passes the input as given.

<!-- diff-of: examples/docs/help/hl3/upgrading/tool-input-prototype/before.ts examples/docs/help/hl3/upgrading/tool-input-prototype/after.ts -->

<details><summary>Source</summary>

The copy is `mutableInputSnapshot`, and the registry validates and runs it through `validateSnapshot`, both in `packages/core/src/tools.ts`.

</details>

### runJson repair turns count toward call limits

*Changelog: Unreleased.* `maxModelCalls` and `toolCallLimits` bound a whole `runJson` call: its first run and every repair turn share one set of counts. Before, each repair turn counted from 0, so under `maxModelCalls: 1` a first reply that failed the schema still sent a repair request. In this release, `runJson` makes no repair turn once `maxModelCalls` is spent: the call throws `OmegaStructuredOutputError` after the first reply, or returns it in `parsingError` with `includeRaw: true`; the error's message ends `(no repair turn made: maxModelCalls (N) spent)` and its `repairStoppedBy` field names the limit. A repair turn that passes a `toolCallLimits` limit throws `OMEGA_TOOL_CALL_LIMIT`.

To keep the old headroom, raise `maxModelCalls` by `maxRepairs` (default 1). An app that sets neither limit sees no change.

### omega run and omega worker start your user-scope MCP servers

*Changelog: Unreleased.* `omega run` and `omega worker` start the user-scope servers `omega mcp add` recorded when a spec names a tool nothing else provides; before, such a run failed on the unknown tool unless you passed `--mcp config`. A spec whose tools all resolve starts no server, and only a server whose name prefixes the missing tool starts.

`--no-mcp` restores the old behaviour, and `--mcp config` with `--durable --queued` or `--paused` is accepted, where before it was refused: the worker that runs the stored run starts the servers.

### The Telegram bot keeps one session per sender

*Changelog: Unreleased.* `omega gateway --platform telegram` keeps one chat session per conversation, where it kept one for the whole bot. A direct message is keyed by its chat id. A group or channel message is keyed by its chat id and its sender id, plus the forum topic. So two members of one group get separate conversations, and your DM is apart from your conversation in a group. Session ids are stable, so a restart in the same directory resumes each conversation.

What changes for a bot you run:

- A bot with one allowed id keeps its DM conversation, `gateway-telegram-<your id>`, and its memory project. A message you send in a group starts a new conversation for you in that group.
- A bot started with two or more ids used to exit 1. It starts and answers each of them.
- With two or more ids, each user gets their own directory, `gateway/<workspace digest>/telegram-user-<id>-<digest>/` under the Omega home (`$OMEGA_HOME/gateway/<workspace digest>/`, `~/.omega/gateway/…` by default), created 0700, not in the bot's working directory. It holds their chat sessions (`chat-sessions.json`, records in `chat-sessions.v2/`), their memory store (`chat-memory.json`) and their society brain (`brain/`). If that directory would be inside the working directory, as when you start the bot from your home directory with `OMEGA_HOME` unset, the bot exits 1 before it contacts Telegram: set `OMEGA_HOME` to a directory outside the working directory, or start the bot from another directory.
- Each user also gets their own project id, `<project>-telegram-user-<id>`. `<project>` is the value of `--project` or `--workspace-id`, else the directory's name. So one user's conversations, saved facts and learned insights are not found from another user's chat, in session search or `/resume`. With two or more ids the bot exits 1 before it contacts Telegram if you pass `--solo`, `--session-store`, `--memory-store` or `--brain-dir`, because it would have to drop them: remove the flag or allow one id. Allowlist ids must be plain positive integers; an id like `0`, `042`, `+42` or `42,,43` exits 1.
- With two or more ids, a message that starts with `/` does not run. That includes Telegram's `/start`. The bot answers: `Slash commands are turned off on this bot because it answers more than one user. Send your request as a plain message.`
- When you go from one allowed id to two or more, every user starts new conversations and new memory, yours included. Your DM's records stay in the directory's own stores and come back when you return to one id. With exactly one id nothing changes: the same session store, memory store and project.
- `--session <id>` still names your DM session when one id is allowed. With two or more, the bot exits 1 before it contacts Telegram: drop `--session`, or allow one id. `--new-session` starts fresh conversations for that run.
- `--allow-all` is still refused, because every admitted message runs the chat agent's tools in the bot's directory. Name each user with `--allow`.
- Turns run one at a time across all conversations. A turn that has not replied after 10 minutes is abandoned, its sender gets a fixed line and the next sender is served; `--turn-timeout <seconds>` changes that (`0` turns it off; at most `2147483`, about 24 days, and a larger value exits 1). The bot reads new messages while a turn runs, so a sender may have at most 4 requests waiting or running; more get a fixed line and are not queued.
- The separate stores are not a security boundary. The agent's tools act in the same working directory for every user and run as your account, so a user can ask the agent to read or change the bot's files. Their stores sit outside that directory, so they are not found by listing it, but an agent with a shell can still open any file your account can. The earlier shared stores in the working directory's `.omega/`, which hold your DM's earlier conversation and memory, are readable by every allowed user's agent. Allow only people you would give access to the machine.
- A user's saved facts follow that user into group chats: a fact learned in a DM can be recalled in a turn that user takes in a group, and the reply is visible to everyone in the group.
- The `omega serve` Telegram channel keys a group or channel conversation by member too. Each member of an allowed group gets their own Studio thread on their next message, and the group's earlier shared thread stays in Studio but is not continued. A DM keeps its thread, and a forum topic still gets threads of its own.

[Telegram DM bot](../deploy/gateway-bot.md) covers running the bot.

<details><summary>Source</summary>

The session id of each conversation: `packages/cli/src/gateway/gateway-sessions.ts:29-39`, and the turns run one at a time, with the slash refusal first: `packages/cli/src/gateway/gateway-sessions.ts:203-247`. Each sender's session, stores and project: `packages/cli/src/gateway/gateway-command.ts:113-141`. The flags each user's runner gets: `packages/cli/src/gateway/gateway-turn-policy.ts:59-82`. The project id, the directory and the refusal text: `packages/cli/src/gateway/gateway-turn-policy.ts:91-107` and `packages/cli/src/gateway/gateway-turn-policy.ts:146-148`. `<project>`: `packages/cli/src/chat/agent-runtime.ts:971-986`. The refusals of `--allow-all` and `--session`: `packages/cli/src/gateway/gateway-command.ts:50-60`. Every allowed id is admitted: `packages/cli/src/gateway/gateway-config.ts:38`. The serve channel's thread key: `packages/agent-server/src/serve/mounts/channels-telegram.ts:642-645`.

</details>

### Local sandboxes hold network, temp files, read-only paths and output

*Changelog: Unreleased.* Seven changes to `LocalSandbox`, two of them to `DockerSandbox` too, change what a command sees.

**Each sandbox has a temp directory of its own by default.** `tempDirectory` defaults to `"private"`, where it was `"shared"`. A command's `TMPDIR`, `TMP` and `TEMP` name the sandbox's own directory, `inheritEnv: true` included, and `dispose()` deletes it, as does the runtime for a sandbox it built from a spec, and the process when it exits. So a second `runtime.run` of a spec, or a workflow's next tool node, does not find a temp file an earlier one left in `$TMPDIR`, and a program that keeps state under the host's `TMPDIR` starts fresh. A variable that `env`, `secretEnv` or the command's `env` sets keeps its value. Set `tempDirectory: "shared"` to keep the old behaviour: on a sandbox you build, `new LocalSandbox({ mode: "local", root, tempDirectory: "shared" })`; in a workflow, through its runtime's `sandboxFactory`. [tempDirectory](../components/sandbox-options.md#tempdirectory) lists every case. The harness OS's local provider gives each workspace one too.

**Confined commands lack write access to the shared temp directories.** Under `confineShell`, a command may write the root, `extraWritablePaths` and the sandbox's own temp directory (`$TMPDIR`), not the OS temp directory, `/tmp` or `/var/tmp`, so it cannot write into another sandbox's root or temp files there. A command that writes `/tmp/x` itself fails with `Operation not permitted`, and so does macOS's `mktemp` without `-p "$TMPDIR"` or a template, which uses the per-user temp directory. Name `$TMPDIR`:

<!-- diff-of: examples/docs/help/hl3/upgrading/local-sandbox-temp/before.ts examples/docs/help/hl3/upgrading/local-sandbox-temp/after.ts -->

On macOS the old code's `mktemp` fails and it returns an empty string. Off macOS nothing confines the shell, and both versions work. To admit a shared directory again, list it in `extraWritablePaths` (`"/tmp"`), or set `tempDirectory: "shared"`, which also gives commands the host's `TMPDIR`.

- **`network` is enforced locally.** `"none"` refuses every network connection, loopback included, on macOS and on Linux where unprivileged user namespaces are allowed. `"egress"` admits only `egressAllowlist`, on macOS. Where the host cannot hold the setting, every command of the sandbox is refused with `Sandbox network '<value>' cannot be enforced for a local command on this host…`. [image and network](../components/sandbox-options.md#image-and-network)
- **The `omega init` project and the personal-agent templates set `network: "none"`.** On Ubuntu 24.04, which restricts user namespaces by default, a local sandbox's commands are then refused. Use a `docker` project sandbox to keep `network: "none"`, or set `network: "full"` only if the project can allow network access. `"egress"` requires `egressAllowlist`. Building the local sandbox fails for a missing list or an invalid host name, wildcard, address or CIDR block.
- **Orchestration scripts have a separate sandbox.** Set up Docker first. Bubblewrap needs a host that already allows unprivileged user namespaces. The project sandbox setting does not select this backend. See [Sandbox refusals](../reference/orchestration-script-sandbox.md#sandbox-refusals) for the image command, the `refused · sandbox_unavailable` line and recovery without a kernel setting change.
- **There, `omega init`, `createPersonalAgentKit()` and `createAgentSpecFromBuilderTemplate("personal-operator")` give a docker sandbox with network `none`,** where Docker answers, does not remap user namespaces and is not rootless. Pass `--sandbox local` to keep `omega init`'s local one. Code that needs the templates' local sandbox on every host reads `getAgentBuilderTemplate(id)` or sets `sandbox` itself. The builder's first-run proof marks a local `"none"` sandbox that this host refuses `blocked`, where it said `ready`, and `omega first-run status` (and `check`) reports it `blocked` and exits 1 there, where it said `ready` and exited 0. A CI job that runs it on such a host fails unless the host or the sandbox changes.
- **Read-only paths hold.** Under confinement the kernel refuses a command's write to `antiLeak.readOnlyPaths`, so the command fails instead of the sandbox throwing afterwards; a `DockerSandbox` mounts them read-only. Elsewhere the sandbox puts them back after the command and throws `SandboxProtectedPathMutationError` with `reverted: true`, `…; reverted to its contents before the command)` instead of `…; its changes stay)`. Code that matched the old message text must match the new ending, or read `reverted`.
- **On Linux without the mount namespace, `"required"` refuses and `"auto"` gives no Unix socket.** Where unprivileged user namespaces are restricted (Ubuntu 23.10 and later by default, GitHub's `ubuntu-24.04` runners), `confineShell: "required"` refuses every command with `Sandbox shell confinement is required but unavailable, … Landlock is active, but the Linux mount namespace it needs is unavailable (…)`, where Landlock alone ran it. Use `"auto"`, which still runs it under Landlock and puts the read-only paths back after it, or allow unprivileged user namespaces. Under `"auto"` there a command can no longer open a Unix socket: the tsx CLI fails with `listen EACCES`, as do Python's `multiprocessing.Manager`, `logger`, `docker`, the clients of ssh-agent, tmux and git credential-cache, and any local IPC server the command starts. Run tsx as `node --import tsx <file>`; for the others, allow unprivileged user namespaces or use a `docker` sandbox. [What you see](troubleshooting/sandbox-and-shell.md#listen-eacces-or-socket-permission-denied-from-a-confined-command-on-linux)
- **Output is capped.** A result keeps at most 16 MiB of each stream, the first and last halves with a marker line between them, and sets `truncated: true` with `stdoutTotalBytes` and `stderrTotalBytes`. Set `maxOutputBytes` (up to 268,435,456) on the policy or the command for one that must return more.

<details><summary>Source</summary>

The default and the temp directory in the confinement input (`packages/core/src/sandbox-temp-directory.ts:244`, `packages/core/src/sandbox.ts:708-712`); the network plan and its refusal (`packages/core/src/sandbox-network-confinement.ts:210-283`); the read-only restore (`packages/core/src/sandbox.ts:7156-7201`); the output cap (`packages/core/src/sandbox-output-capture.ts:41-45`).

</details>

### MCP tools without openWorldHint are open-world

*Changelog: Unreleased.* A hint an MCP server leaves out takes the default the MCP specification gives it (version 2025-06-18, schema reference, `ToolAnnotations`): `readOnlyHint` `false`, `destructiveHint` `true`, `idempotentHint` `false` and `openWorldHint` `true`. Before, a trusted server's tool that left out `openWorldHint` was imported with `openWorld: false`; it is `openWorld: true`.

Its risk and approval policy do not change, so a read-only one is still `low` risk with the approval policy `never`. What reads `openWorld` sees the difference: a bridge plan sends the tool to review (`review_then_register`), and `omega chat`'s approval gate rates a call to it as an open-world call when the call reaches the gate.

A server whose tools touch only local state keeps the old result by saying so. Set `openWorldHint: false` on each such tool:

<!-- diff-of: examples/docs/help/hl3/upgrading/mcp-hint-defaults/before.ts examples/docs/help/hl3/upgrading/mcp-hint-defaults/after.ts -->

With the old code, the read-only tool is open-world and its bridge plan says `review_then_register`. With `openWorldHint: false`, it is closed-world and registered directly, as before.

If you cannot change a trusted server, override the `openWorld` annotation of the tools you import from it. That is your own trust decision: Omega takes `openWorld: false` on your word, not the server's.

<!-- include: examples/docs/help/hl3/upgrading/mcp-hint-defaults/override.ts#L11-L22 -->
```ts
export async function main() {
  const server: McpClient = {
    listTools: async () => [searchNotes],
    callTool: async () => ({ content: [{ type: "text", text: "No note matches." }] })
  };
  const localOnly = new Set(["mcp_search_notes"]); // the tools you checked touch only local state
  const imported = await importMcpTools(server, { trustedServer: true });
  const tools: ToolDefinition[] = imported.map((tool) =>
    localOnly.has(tool.name) ? { ...tool, annotations: { ...tool.annotations, openWorld: false } } : tool
  );
  return { imported: imported[0]!.annotations!.openWorld, overridden: tools[0]!.annotations!.openWorld, risk: tools[0]!.annotations!.risk };
}
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/hl3/upgrading/mcp-hint-defaults/override.ts -->
```text
{ imported: true, overridden: false, risk: 'low' }
```

The override changes only the tools you hold, such as those `importMcpTools` and `connectOmegaMcpServers` return. A bridge plan reads the server's hints itself, and `omega chat`, `omega run --mcp` and `connectAndRegisterMcpServer` register the tools they import with the new reading.

- A trusted server's `destructiveHint: false` on a tool that is not read-only gives `destructive: false`, where it gave `true`; the tool stays `high` risk with an `on-risk` policy. In `omega chat`, its approval card names `open_world_tool`, or `mutating_tool` when it also says `openWorldHint: false`, where it named `destructive_tool`. A name the gate reads as destructive, such as `create_*`, still gives `destructive_tool`, and one it reads as open-world, such as `fetch_*`, gives `open_world_tool`. To keep `destructive: true`, override the imported `destructive` as `override.ts` overrides `openWorld`.
- A hint that is not `true` or `false` counts as left out.
- For an untrusted server, every tool is still `high` risk, destructive and open-world, whatever its hints say.
- A tool you serve with `createMcpToolServer` publishes its `openWorld` annotation as `openWorldHint`, and nothing when the annotation is unset. Set `openWorld: false` on a tool that touches only local state, so an MCP client that trusts your server reads it as closed-world.

[Hints a server leaves out](../integrations/tools/mcp-options.md#hints-a-server-leaves-out) has the whole table.

<details><summary>Source</summary>

The defaults and how each hint is read: `packages/core/src/mcp.ts:5250-5280`. The annotations made from them: `packages/core/src/mcp.ts:4496-4539`. The bridge plan's review reasons: `packages/core/src/mcp.ts:4541-4570`.

</details>

### An MCP tool may not take a name Omega reserves

*Changelog: Unreleased.* An MCP tool may not take a name Omega reserves for its own tools. An approval gate gives Omega's own tool of such a name handling of its own, such as the edit card for `file_write` or grading by command line for `shell`, and Omega's evidence checks read `fetch_url` and `terminal.exec` as its own. The names:

- `file_write`, `edit_file` and `file_delete`;
- `terminal_exec`, `shell`, `bash`, `exec`, `run_command` and `terminal.exec`;
- `web_fetch`, `web_fetch_many` and `fetch_url`;
- `load_skill`, the read-only tool that returns a learned skill's text in `omega chat` and `omega run`;
- `run_task_tree`, `drive_task_tree`, `advance_task_tree`, `dispatch_task_tree`, `continue_task_tree`, `run_task_tree_direct`, `run_task_tree_elastic`, `run_task_tree_society` and `delegate_to_society`;
- `browser` alone or followed by `_`, `-` or `:`.

Case does not matter. The check reads the name the tool would get, with the server's prefix: in `omega chat`, a tool `write` from a server named `file` is `file_write`, and is refused.

- `importMcpTools`, `planMcpToolBridge`, `createMcpToolBridgePlan` and `connectAndRegisterMcpServer` import nothing and throw `MCP server "<source>" lists a tool "<tool>" that would be named "<name>", a name Omega reserves for its own tools, which an MCP tool may not take; import this server's tools under another name prefix (for a server in an MCP config, another server name).`
- `createMcpToolBridgeRuntimeTools` throws the same for a saved plan that names such a tool.
- `connectOmegaMcpServers` reports the server `failed` with that message and loads the others; `omega run --mcp` prints it.
- `omega chat` does not bridge the server and says `⚠ MCP "file" not bridged — its tool "write" would be named "file_write", a name Omega reserves for its own tools · rename the server in your MCP config, then restart chat`.

`importMcpTools` defaults to `<server>_` (the sanitized `source`, or `mcp_` when omitted), so a server with `source: "playwright"` already gives `playwright_browser_click`. If you opt out with `namePrefix: ""` or set a prefix that yields a reserved name, pass another `namePrefix` (such as `namePrefix: "playwright_"`). In an MCP config, a server named `playwright` already gives `playwright_browser_click`.

<details><summary>Source</summary>

The check: `packages/core/src/mcp.ts:5282-5305`; the names: `packages/core/src/built-in-tool-identity.ts:56-76`. The chat note: `packages/cli/src/chat/mcp-failure-hints.ts:111-165`. The tests: `packages/core/src/mcp-reserved-tool-names.test.ts` and `packages/cli/src/chat/mcp-reserved-tool-names.test.ts`.

</details>

### Undecided directories run reduced

*Changelog: Unreleased.* A directory with no trust decision runs [reduced](../chat/approvals-and-safety.md#directory-trust), as one you chose **reduced** for does. Its instruction files, its project config's setup text, its `.omega/agents` agents, stored skills, saved approval rules, `/approve` prefixes and the relaxed approval posture wait for you to trust it. A directory you trusted keeps all of them, and is not asked again.

| Change | Who is affected | What to do |
| --- | --- | --- |
| A directory with no decision withholds what reduced withholds, on every surface | A session in a fresh clone or a new folder that relied on `AGENTS.md`, workspace agents, stored skills or saved approvals there | Trust the directory: answer the trust card, or run `omega permissions trust-directory trusted` in it at a terminal |
| In a directory you ran reduced, or one with no decision, the `setup` block of the project file `.omega/chat.config.json` is not used; your own `~/.omega/config.json` values apply | A repository whose committed config sets project instructions, extra read roots, setup commands or a completed setup | Trust the directory to use them; a config warning at launch names the fields that were not used |
| A script, CI job, `omega web` or `omega code-worker` in a directory with no decision runs reduced: commands and network tools are refused, or the run stops at the first one | A headless run in a directory nobody trusted | Run `omega chat --trust-directory trusted` once in the directory to record the decision; it needs no terminal for a directory with no decision, and it is refused under an Omega tool call |

### Reduced directories ask, refuse or stop

*Changelog: Unreleased.* In a directory you ran with [reduced trust](../chat/approvals-and-safety.md#directory-trust), commands and tools that reach the network do not run without asking. A directory runs reduced when you chose **reduced** in the full-screen interface's trust question, passed `--trust-directory reduced`, or recorded it with `omega permissions trust-directory reduced`; every directory runs reduced while the trust log fails verification, and a directory with no decision runs reduced too ([Undecided directories run reduced](#undecided-directories-run-reduced)). Trusted directories keep their behaviour, except that `omega code-worker chat` names its refusals in any directory (the last row). One row per **Breaking** entry:

| Change | Who is affected | What to do |
| --- | --- | --- |
| `omega web` refuses `fetch_url`, `web_search`, `web_fetch`, `web_fetch_many`, the browser tools and any tool that declares `openWorld` or a network permission | A web console serving a reduced directory whose agent fetched pages or searched | Trust the directory: run `omega permissions trust-directory trusted` in it, at a terminal |
| `omega chat` asks before every shell command and every network tool, MCP tools included, and with `--forge-tools` before every forge tool | A chat session in a reduced directory that ran low-risk commands, `web_` tools or a trusted MCP server's read-only tools without a card | Answer the card, or trust the directory with `omega permissions trust-directory trusted`. `--dangerously-allow-all-tools` approves them again, but it approves every other call too |
| `omega code-worker chat` stops the run at `terminal.exec` and does not build its tool forge | A code worker pointed at a reduced directory | Trust the directory with `omega permissions trust-directory trusted`; nothing else lets the worker run commands there |
| The Terminal-Bench release gate's two strict paths, the strict release path and the official Harbor path, are the only exception: each runs `terminal.exec` there only with `TUI_SIM_TERMINAL_BENCH_RELEASE_GATE=1`, `OMEGA_TB_LLM_CALL_TIMEOUT_MS=0`, `OMEGA_TB_MAX_TURNS=unbounded` and `OMEGA_TB_TOOL_TIMEOUT_MS=0` set at start, inside a verified Docker sandbox | A Terminal-Bench release harness | Nothing, when the harness sets all four in the worker process's own environment at start and runs it in the verified Docker sandbox, or, on the official Harbor path, hands it the task container's runtime capability. Values passed with a run's own environment are refused, and nothing runs `terminal.exec` on the host |
| A run nobody can answer stops at its first command, network tool or forge tool, prints the stop and exits 1, also when a slash command such as `/delegate` or `/plan` made the call; a background lane settles `failed` | A script or CI job that pipes into `omega chat`, passes a prompt as an argument or feeds stdin from a script, in a reduced directory, and expected exit 0 | Treat exit 1, and with `--json` a record with `stopped`, as the stop. To let the run go on, trust the directory, run it at a terminal where you can answer, or pass `--dangerously-allow-all-tools` |
| A run nobody can answer that goes on past a refused call names it: `omega chat` lists each refusal in the turn's record (`refused`) with `--json`, or on a line after the reply in text mode, and `omega code-worker chat`, in any directory, lists them in its run record with the status `completed_with_refusals` instead of `succeeded` | A script that reads `omega code-worker chat`'s `status` and expects `succeeded` for every run that finished | Treat `completed_with_refusals` as a finished run that did less than it was asked, and read `refused` for what it could not do. Exit status is 0, as before |

To trust a directory, run `omega permissions trust-directory trusted` yourself, in that directory, at a terminal outside Omega. It names the two risks and asks you to confirm, and it refuses to run from inside an Omega tool call, a `script` pseudo-terminal included. `omega permissions trust-directory reduced` takes the trust back.

<details><summary>Source</summary>

What reduced withholds, and the line each surface prints: [Directory trust](../chat/approvals-and-safety.md#directory-trust). The stop: `packages/cli/src/chat/reduced-run-stop.ts:39-60` and `packages/cli/src/chat/reduced-run-stop.ts:113-133`. The Terminal-Bench path: [Code workers](../integrations/tools/code-workers.md#in-a-directory-with-reduced-trust).

</details>

### rollback says what it did

*Changelog: Unreleased.* `rollback(name, version)` on `VersionedFileForgedToolStore` and `VersionedForgedToolLog` runs the target version's stored tests before it moves the current version. It returns a `ForgedToolRollback`, `{ record, rolledBack, tested, failedTests }`, instead of the record. When a stored test fails, nothing changes and `rolledBack` is `false`. A version with no stored tests, a composite, or a sandbox tool rolls back with `tested: false`. Code that read the record off the result reads `undefined`. Read `result.record`, and check `rolledBack`:

<!-- diff-of: examples/docs/help/hl3/upgrading/forged-tool-rollback/before.ts examples/docs/help/hl3/upgrading/forged-tool-rollback/after.ts -->

With the old code, `description` is `undefined`. With the new code it is `v1`, and `tested` is `true`: v1 was saved with a test, and it passed.

- `VersionedFileForgedToolStore.save` merges a record whose code matches the current version's into that version, where it used to drop it. So a retirement or a counter is saved.
- A save, and `upsertForgedToolRecord`, keep `capability` and `updatedAt` when the new record leaves them out, and with the same code `runtime`, `language` and `deps` too. Before, they dropped them. A re-save of the same code that leaves out `runtime` does not move a sandbox tool into your process; to move it, save it with `runtime: "pure"`. New code takes the runtime its record names. Before, a save dropped it too, so a sandbox repair was saved as a pure tool. [Stores and records](../components/tool-forge-options.md#stores-and-records) has every rule.
- `VersionedFileForgedToolStore`'s `saveRecord` and `saveVersion` re-read the file and write it, as `save` does. Before, `saveVersion` changed only the store in memory, and the next `load` or `save` dropped the change.

<details><summary>Source</summary>

The rollback and its tests: `packages/core/src/forged-tool-versioning.ts:66-88` and `packages/core/src/forged-tool-versioning.ts:142-158`. The versioned store's save: `packages/core/src/forged-tool-versioning.ts:101-127`, `packages/core/src/forged-tool-versioning.ts:217-245` and `packages/core/src/forged-tool-versioning.ts:257-267`. The merge: `packages/core/src/forged-tool-persistence.ts:350-424`.

</details>

### Composites may not take a reserved name, and may need a grant

*Changelog: Unreleased.* A composite from `compose_tool`, `createComposedToolFromProposal` or the forged-tool store may not take a name Omega reserves for its own tools. An approval gate gives Omega's own tool of such a name handling of its own, such as the edit card for `file_write` or grading by command line for `shell`, and Omega's evidence checks read `fetch_url` and `terminal.exec` as its own. The names, in any case and with surrounding space ignored:

- `file_write`, `edit_file` and `file_delete`;
- `terminal_exec`, `shell`, `bash`, `exec`, `run_command` and `terminal.exec`;
- `web_fetch`, `web_fetch_many` and `fetch_url`;
- `load_skill`, the read-only tool that returns a learned skill's text in `omega chat` and `omega run`;
- `run_task_tree`, `drive_task_tree`, `advance_task_tree`, `dispatch_task_tree`, `continue_task_tree`, `run_task_tree_direct`, `run_task_tree_elastic`, `run_task_tree_society` and `delegate_to_society`;
- `browser` alone or followed by `_`, `-` or `:`.

Each path refuses such a name with the same reason, `"<name>" is the name of one of Omega's own tools, which a composite may not take`:

- `compose_tool` returns `{ ok: false, error: <the reason> }`, and attaches and saves nothing.
- `createComposedToolFromProposal` throws `composed tool '<name>': <the reason>`.
- A composite saved under such a name is not attached. When the registry has no tool of that name, `sync_tools` lists it under `skipped`, with `composite '<name>': <the reason>; compose it again under another name`, or, for a stub saved by an earlier version, with the stub's reason, `composite '<name>' was saved by an earlier version without its steps' inputs; compose it again`. When the registry has one, the sync passes over the record, as it does any record whose name the registry holds, and the toolkit keeps its own tool. In both profiles the toolkit has its own `file_write`, `edit_file`, `file_delete`, `terminal_exec` and `shell`, and `fetch_url` unless `allowNetwork` is `false`.

Compose it again under another name.

A composite whose tools do not ask for approval, one of them destructive, such as a composite of `file_write` under full access, has an `on-risk` policy at risk `medium`, where it had none. Its reason is `Composite runs '<tool>', which is destructive.` The runtime and an MCP tool server ask for it at the same thresholds as before: at a threshold of `medium` or `low`, and not at `high`, the runtime's default. Three readers see a difference, and none of them for its destructive tool alone, whose policy is `never`:

- A permission guard in `all-permissions` mode (`createPermissionGuardedTool`, `createPermissionGuardedTools`, `assertToolPermissionGrant`, `requiresToolPermissionGrant`) requires a grant for a tool that declares a permission or has a policy other than `never`. So it requires one for such a composite that declares no permission, where it did not. A call with no grant runs nothing, throws `ToolPermissionRequiredError` and queues a request with the composite's reason.
- `createAgentContract` reports the composite with `requiresApproval: true`.
- An MCP tool server publishes `destructiveHint: true` for the composite.

To run the composite under that guard, approve its grant request as you approve the guard's other tools. Or guard it in `approval-required` mode, which requires a grant for it only at a threshold of `medium` or `low`.

<details><summary>Source</summary>

The names: `packages/core/src/built-in-tool-identity.ts:56-76`. The composite's refusal: `packages/core/src/attached-tool-annotations.ts:145-154`, in `compose_tool` (`packages/core/src/agent-toolkit-compose.ts:148-155`), in the rebuild (`packages/core/src/agent-toolkit-compose.ts:91-104`) and in `createComposedToolFromProposal` (`packages/core/src/tool-composition.ts:755-814`). The composite's policy: `packages/core/src/attached-tool-annotations.ts:78-101`. The guard's rule in each mode: `packages/core/src/permissions.ts:1323-1363`.

</details>

### The capability plane reads CAPABILITY lines

*Changelog: Unreleased.* The society capability plane (`runSociety` with `capabilityPlane`) reads tool declarations from `CAPABILITY:` lines by default and ignores `FORGED_TOOL:` lines unless you set `capabilityPlane.marker` to that marker. The JSON needs `toolName` (or `name`), `description` and non-empty `code`. Publishing also needs 1 to 8 passing `tests` and a configured `runner` or `sandbox`. With `autoPublish: false`, the author must include `"publish": true`; by default, the plane attempts to publish each stored tool. Use `CAPABILITY:` in members' artifacts and in the instructions that request them:

<!-- diff-of: examples/docs/help/hl3/upgrading/capability-marker/before.ts examples/docs/help/hl3/upgrading/capability-marker/after.ts -->

The pair uses the same local fixture tool, code, test, publish request and sandbox in both versions; only the marker changes. The `FORGED_TOOL:` line registers nothing. The `CAPABILITY:` line registers privately, passes its test in the sandbox, publishes and is adopted by the other member. The fixture returns a documentation URL; it does not fetch SQLite documentation. A custom `forgedToolExtractor` controls extraction instead of the default marker parser.

<details><summary>Source</summary>

The marker: `packages/core/src/society-capability-code.ts:246-282`, the option's default: `packages/core/src/society-runtime.ts:1373-1374`. The tests: `packages/core/src/forge-tests-cannot-fail.test.ts` and `examples/docs/help/hl3/upgrading/capability-marker/capability-marker.test.ts`.

</details>

### Team-written tools need a passing test

*Changelog: Unreleased.* In the full-screen terminal, a tool a team member writes as a `FORGED_TOOL:` line is saved to `.omega/forged-tools.json`, and attached at the next start, only after its own tests ran in the forge sandbox and passed. Before, any line that passed the admission check was saved and attached with no test. This affects you if your prompts or agent instructions ask a team to write `FORGED_TOOL:` lines, or if your project holds tools an earlier version saved.

Put the tests in the line, 1 to 8 of them, each `{"name", "input", "expected"}`; `run(input)` must return exactly `expected`, compared as JSON. For example, `FORGED_TOOL: {"name":"sum2","description":"adds a and b","code":"function run(input){ return input.a + input.b; }","tests":[{"name":"adds 2 and 3","input":{"a":2,"b":3},"expected":5}]}`. The team's standing instruction already asks for this format.

The tests run after the turn's answer, and only after the session asks once, when your approval mode would ask for a call of that tool: `default` and `auto-edit` ask, `full-access` does not, `plan` refuses. A run nobody can answer, such as a gateway chat, refuses instead of asking. A tool that takes the name of one of Omega's own tools, such as `file_write` or `shell`, is refused before anyone is asked.

Each test runs in a `node` subprocess with an environment scrubbed of secrets, reading only the project folder, with no network: 10 seconds per test, 20 seconds for one tool's tests and 64 KiB of output per test. Each test counts as one call against the turn's tool-call budget, and a turn tests at most 4 tools.

A line with no test, a malformed test, a failing test or a refusal saves nothing. The transcript names the tool and the reason, such as `test "adds 2 and 3" failed: expected 6, got 5`, the lifecycle record has a `forge.tests.refused` event, and the next team turn's members read the reason.

A saved record carries a test-result digest of its name, description, code, input schema and tests, and is attached at start only while the digest matches; the tests are not run again. A record an earlier version saved with no test, or one edited since, is not attached. At start the transcript lists each under `🔧 forged tool(s) not attached; they stay in .omega/forged-tools.json:` with its reason, such as `no test` or `digest mismatch`; the record stays in the file.

The digest detects edits and drift; it is not tamper-proof, since anyone who can edit the file can recompute it. Have the team write the tool again with its tests. [Tools a team writes](../chat/mcp-plugins-and-skills.md#let-the-agent-build-its-own-tools) has the rest.

<details><summary>Source</summary>

The format the members are asked for: `packages/cli/src/society/society-turn.ts:310-319`. The gate, its limits and the reasons: `packages/cli/src/chat/forged-tool-tests.ts:1-123`, with the budget refusal at `:147-153`; the approval: `packages/cli/src/chat/forged-tool-test-approval.ts:1-55`; a test's run, with the network denied: `packages/cli/src/chat/forged-tools.ts:166-245`; the digest and the start checks: `packages/cli/src/chat/forged-tools.ts:289-321`. The store saves and loads: `packages/cli/src/chat/forged-tools-store.ts:54-93`. A turn saves or refuses them: `packages/cli/src/chat/tui/live-controller.ts:10383-10404`; the records not attached at start: `packages/cli/src/chat/tui/live-controller.ts:6333-6336`. The tests: `packages/cli/src/chat/forged-tools-tested.test.ts`, `packages/cli/src/chat/forged-tools-safety.test.ts` and `packages/cli/src/chat/tui/live-controller-forged-tools.test.ts`.

</details>

### A forged tool in your process cannot generate code from strings

*Changelog: Unreleased.* A forged tool's JavaScript that runs in your process is compiled and run in a `node:vm` context of its own, created with code generation from strings and WebAssembly turned off; it was compiled with `new Function` in your process's own realm. So a forged tool in your process cannot be a general evaluator, and a forged `node` body in a sandbox loses `eval` and `new Function` and starts without `WebAssembly`:

- In-process JavaScript: `eval` and `new Function` throw in a forged body and `import()` is refused, so a body that hands its input to them fails its own tests. A calculator or a formula tool parses its input itself, as the forge's writer is told.
- A forged body in your process has JavaScript's built-ins only, and its `console` prints nothing. It has no `process`, `require`, `fetch`, timers or global your code set. Node's other globals are absent too, including `URL`, `URLSearchParams`, `Buffer`, `TextEncoder`, `TextDecoder`, `atob`, `btoa`, `structuredClone`, `crypto`, `performance`, `AbortController`, `Blob` and `queueMicrotask`. A body that read `process.env`, called `fetch`, parsed with `URL`, decoded with `Buffer` or `atob`, or wrote a global for your code to read throws or finds nothing.
- Its input is a JSON copy, and its result comes back as JSON: a BigInt, a function or a cycle in the result fails the call (`the forged tool's result is not JSON-serialisable`), an `undefined` field is dropped and `NaN` becomes `null`.
- Forged `node` bodies in a sandbox start with `--disallow-code-generation-from-strings`. This covers `runtime: "sandbox"`, `pureBodiesInSandbox`, the toolkit's `forgeSandbox`, `omega chat --forge-tools` and `omega code-worker`. Team-written tools of the full-screen terminal (`FORGED_TOOL:`, `.omega/forged-tools.json`, calls and tests) use that flag too. `eval` and `new Function` throw there, and dependencies that build code from strings fail.

  They still have node's modules (such as `vm`), and a Python body can still `eval`.

  In a sandbox, the forge's eval-shim check runs on a `node` body it tests there, and its admission probe only on a pure body that `pureBodiesInSandbox` moved there (checks, not proofs). A Python body, a `forgeSandbox` body and a team-written tool get neither, so the tests they carry and the sandbox's own policy bound them.
- A forged `node` body in a sandbox also starts with `--no-expose-wasm`: `WebAssembly` is undefined at startup, so dependencies using it fail. In your process, the context keeps the built-in, but compiling a module throws.

  On Node 24 and later, forged node bodies run with `--jitless` (interpreter only, slower): those nodes reject `--no-expose-wasm`, so the forge checks once per sandbox that `--jitless` leaves `WebAssembly` undefined.

  A node that passes neither check runs no forged `node` body: each call fails with `forge-sandbox: refused: the sandbox's node rejects --no-expose-wasm and does not show WebAssembly turned off with --jitless`, each test fails, and the process gets that message once per sandbox as an `OMEGA_FORGE_SANDBOX_NO_WASM` warning.

  These are start flags: `node:v8`, `vm` and `child_process` can bring WebAssembly back.

  The forge starts that node without Node's permission model, so Node does not deny it `child_process`, and the sandbox's own filesystem, network and process limits bound it.

  A team-written tool keeps WebAssembly; on a node with the stable permission model (22.13 or later, 23.5 or later, or 24 and later) it starts with `--permission` and without `--allow-child-process`, so Node denies it `child_process`.
- `--forge-tools-in-process` (`omega chat`, `omega code-worker`) keeps plain bodies in the process, in the same context.

What to do: a tool that needs your environment, a host module or code evaluation is one you write and register yourself (a `defineTool` in `tools`); it runs as you wrote it. A forged tool that used `URL`, `Buffer` or `atob` parses its input itself, or is one you write. A forged tool that needs files or the network declares `runtime: "sandbox"` and runs where the forge has a sandbox. Read what a forged tool used to leave in a global from its result. [Where forged code runs](../components/tool-forge-options.md#where-forged-code-runs) has the details.

<details><summary>Source</summary>

The context and the JSON envelope: `packages/core/src/forged-context.ts:1-44` and `packages/core/src/forged-context.ts:190-271`; the compile every in-process path uses: `packages/core/src/forge-compile.ts:28-58`; node's flags: `packages/core/src/forge-sandbox-runtime.ts:156` and `packages/core/src/forge-sandbox-runtime.ts:259-262`, and for a team-written tool `packages/cli/src/chat/forged-tools.ts:227`, with its permission model (no `--allow-child-process`) at `packages/cli/src/chat/forged-tools.ts:114-120`; the `--jitless` check and the refusal for a node that rejects `--no-expose-wasm`: `packages/core/src/forge-sandbox-runtime.ts:361-423`; the writer's and the diagnosis's guidance: `packages/core/src/iterative-codegen-from-provider.ts:221` and `packages/core/src/iterative-codegen-from-provider.ts:337`. `packages/core/src/forged-tool-context.test.ts` checks each path.

</details>

### A failing forged call fails, and improve_tool needs a forge that can repair

*Changelog: Unreleased.* A call of a forged tool whose body throws, or returns `{ ok: false }` or a set `error`, fails. Its `ToolResult` is `ok: false` with the failure as `error`, where it was `ok: true` with `{ ok: false, error }` as its `content`; `toolSkill` counts a failure and the health ledger an error. Called directly, the tool's `execute` rejects with `ForgedToolCallError` (`toolName`, `failure`). The runtime registers `improve_tool` only when the forge can repair: `selfHeal` with `health` and a `store` (`canRepair()`).

<!-- diff-of: examples/docs/help/hl3/upgrading/forged-call-fails/before.ts examples/docs/help/hl3/upgrading/forged-call-fails/after.ts -->

The old code's check of the content finds no failure, since the content is `null`, and its forge, with no `selfHeal`, offers no `improve_tool`. The new code reads `call.ok` and `call.error` (`forged tool "parse_duration" failed: unsupported unit: 1h30m`), and with `selfHeal: true` the model is offered `improve_tool`.

The forge changed in five more ways a run can see:

- Every tool the forge holds, restored from its store or adopted in an earlier run, is offered from the first request of each run.

  A model that forged a saved tool again before calling it calls it at once, and an agent's explicit tool list is extended with it.

  The app's registry holds a stand-in running the forge's current version, where it previously kept the first version. Tools repaired by `improve_tool` or `selfHeal` run their repaired body from their next call in every runtime sharing the forge. The registry stops offering tools when they are retired.

  A registry whose `register` throws for the tool leaves it out of the offer and records the new trace kind `tool_forge.offer_refused`. A governed registry (a toolkit's with `fullAccess: false`) gives an unannotated forged tool its forged-tool policy, where a run failed with `UnannotatedToolRefusedError` after its first tool-bearing turn.
- `maxForgesPerRun` counts the forges of one run: the runtime calls `beginRun()` before each run, so `forgesUsed` starts at 0 in each. A run that resumes a suspended tool-call turn (`pendingToolTurn`) keeps its count. Code that drives `forge()` without a runtime calls `beginRun()` to start a new count.
- A `forge_tool` call whose tool name (`toToolName(capability)`) is already in use adopts nothing and asks no writer: `already available: <name>; call it` when the forge holds that tool, `name taken by another tool, "<name>"; forge it under another capability name` when another tool holds the name. Such a name is not offered as the forged tool; the run records `tool_forge.name_conflict`.
- The admission probe runs the tool on its passing tests' inputs and its schema's declared values before the made-up ones.

  A failed call on a made-up input counts only when no `equals` test passed, and a body whose output does not depend on its input is refused.

  A probe refusal's reason starts `admission probe:`; its round has `failedTests: []` and `sandboxResult.detail.probeReason`, where it listed every test as failed.

  `admissionProbePasses(impl, properties, tests)` takes the passing tests as a third argument.

  A further probe then checks that the tool does not evaluate its string inputs as code, and refuses one that does (`admission probe: the tool evaluates its input as code`).

  Register a tool that must evaluate code yourself instead of forging it.
- `omega chat --forge-tools` offers `forge_tool` and, with its workspace store and health ledger, `improve_tool`. Both ask first in every directory, including trusted ones, except in explicitly selected full-access mode. Creating a new tool does not trigger repairs or retirement of stored tools. Pass the target name as `toolName` to `improve_tool`; calls without a name are refused.

  `framework_status` and `organism_status` report the forge enabled when `forge_tool` is registered, where they needed `improve_tool` too, and `/forge` lists the forge tools the runtime registered.

<details><summary>Source</summary>

A failing call: `packages/core/src/forged-call-outcome.ts:1-112`. The offer from the first request and the name rule: `packages/core/src/forge-run-offer.ts:53-111` and `packages/core/src/forge-name-guard.ts:44-81`; the stand-in: `packages/core/src/forged-tool-handle.ts:36-73`. `beginRun` and `canRepair`: `packages/core/src/runtime-tool-forge.ts:1068-1079`. The probe: `packages/core/src/forge-admission-probe.ts:101-291`. The chat's forge status: `packages/cli/src/chat/framework-status/receipts.ts:32-48`, `packages/cli/src/chat/organism-status/receipts.ts:63-78` and `packages/cli/src/chat/forge-surface.ts:93-95`.

</details>

### A forge needs a test to adopt a tool

*Changelog: Unreleased.* A tool forge adopts a tool only after its tests ran, at least one of them, and every test and check passed. A code writer reply with no test, or only malformed ones, fails `RuntimeToolForge.forge` with `ForgeNoTestsError`; a reply that is empty, is not a JSON object or has no `code` fails it with `ForgeCodegenUnparseableError`. Nothing is adopted or saved, and `forge_tool` returns `ok: false` with the error's name.

Tests that cannot fail fail the forge too, with `ForgeNoTestsError` and `source: "cannot-fail"`. Such a suite is all `matches` tests with an empty `expected`, which pass whenever the tool returns, or all `throws` tests on an empty input schema, which pass whenever it throws. Give it one test that checks a value.

The full-access toolkit's `forge_tool` requires a `smokeTest` with an `input` and an `expected`. Code whose writer, or whose `forge_tool` calls, sent no test gets nothing adopted. Give each one a test:

<!-- diff-of: examples/docs/help/hl3/upgrading/forge-tests/before.ts examples/docs/help/hl3/upgrading/forge-tests/after.ts -->

The old code's forge returns `adopted: false` with the reason `the code writer's reply carried no test the forge could run (none, or only malformed ones) in round 1, so "slugify" was not tested; nothing was adopted`. Its toolkit call returns `{ ok: false, errorName: "ForgeNoTestsError" }` and attaches nothing; through an app whose registry checks input, the model reads `input.smokeTest is required` instead. With one test each, the forge adopts `slugify`, the toolkit attaches it, and both run.

- Where you call a writer's `generate` yourself, catch `ForgeCodegenUnparseableError`: `createIterativeCodegenFromProvider` throws it where it used to return a stub with no tests.
- A `switch` over `ForgeLoopResult.abandonedReason` adds `codegen-unparseable` and `no-tests`, and one over `ForgeNoTestsError.source` adds `cannot-fail`.
- A stub an earlier version saved (`isUntestedForgeStub`) is left unattached and stays in your store; filter your records with `isUntestedForgeStub` to find it.

<details><summary>Source</summary>

The two errors: `packages/core/src/forge-failure.ts:22-111`. The loop's test gate: `packages/core/src/tool-forge-loop.ts:473-479`, and what cannot fail: `packages/core/src/tool-forge-loop.ts:658-667`. The writer throws: `packages/core/src/iterative-codegen-from-provider.ts:138-152`. The toolkit's smoke test: `packages/core/src/agent-toolkit.ts:165-167`. A saved stub is not attached: `packages/core/src/forged-tool-persistence.ts:620-638`.

</details>

### Approval gates know Omega's own tools by identity

*Changelog: Unreleased.* The approval gates of `omega chat`, the full-screen terminal and `omega web` give some of Omega's own tools handling of their own:

- the edit card and `/mode auto-edit` for `file_write` and `edit_file`, and the delete card for `file_delete`;
- grading by command line for `shell` and `terminal_exec`;
- the writers plan mode refuses every time, and the reads it keeps;
- the browser waiver, and the orchestration card for the task-tree tools and `delegate_to_society`.

Each applies only to a call whose tool carries the built-in identity Omega's own tool constructors set (`withBuiltInToolIdentity`). Before, the name decided, with two provenance checks: the edit card and `/mode auto-edit` also needed no provenance or a local one, and the orchestration card the task-tree tools' own. So a forged or team-written tool that took one of the names got all of that handling but the orchestration card, and an MCP tool all of it but those three.

A tool that only borrows one of the names takes the gates' branch for tools that are not Omega's own. There, a tool's own `readOnly` and `risk` count only when it is one of Omega's own tools, a tool defined in code (`provenance: { kind: "local" }`) or an OpenAPI import.

No other tool gets more at a gate than Omega's own tool gets for the same call, whatever it declares. That is an MCP tool, a frontend, A2A or remote tool, a forged, team-written or composite tool, or a tool with no `provenance`. Its call reaches a gate when its own approval policy gates it, or when plan mode sends it there. Then:

- In `default` and `auto-edit` it is asked about on a card with its name and arguments, rated high risk or higher. A `command` argument that the sandbox refuses from Omega's own command tools is refused before anyone is asked. Before, its own `readOnly` and `risk` counted, a borrowed command name was graded by its line, and only a tool named `shell` or `terminal_exec`, with no provenance or a local one, had its line checked by the sandbox.
- In `plan` it is refused, even when it declares `readOnly: true`, and plan mode sends each of its calls to the gate, whatever its approval policy. Before, plan mode ran it when it declared `readOnly: true`, unless it took one of the writer or command names, and ran a tool named `web_fetch` or `web_fetch_many` whatever it declared.
- In `full-access` it is approved, like every call, except a `command` argument that runs `rm` in a confined shell, which is asked about. Before, only a tool named `shell` or `terminal_exec`, with no provenance or a local one, was asked about that.
- In `omega web` it is refused. Before, `omega web` graded a call of a tool named `shell`, `terminal_exec`, `bash`, `exec` or `run_command` by its command line, and approved every other call as `Sandbox-governed web tool.`
- In a directory run with reduced trust, `omega web` and `omega code-worker` refuse it, even when it declares itself read-only. Before, they ran it when it declared `readOnly: true`.

A tool defined in code or imported from OpenAPI takes the same branch, rated by what it declares: it runs in `plan`, in `omega web` and in a reduced directory only when it declares `readOnly: true`. A trusted MCP server's read-only tools still run without asking in `default` and `auto-edit`, because their approval policy does not send them to the gate; in `plan` they are refused. Omega's own `grep`, `find_files`, `web_search`, `wide_research` and both `tool_search` tools carry the identity, so plan mode keeps them.

- When you wrap one of Omega's tools, keep its annotations object, or a spread copy of it: `builtInToolCallName` reads the identity there, and a JSON copy drops it.
- A forged or team-written tool may not take a reserved name: `RESERVED_BUILT_IN_TOOL_NAMES`, and `browser` alone or followed by `_`, `-` or `:`. `RuntimeToolForge.forge` returns `adopted: false` with the reason `"file_write" is the name of one of Omega's own tools, which a forged or team-written tool may not take, so the code writer was not asked`. The toolkit's `forge_tool` returns `{ ok: false, error }` with the first part of it, and a saved record with such a name is not attached. Use another name.

<details><summary>Source</summary>

The identity and the reserved names: `packages/core/src/built-in-tool-identity.ts:1-76`. The sources whose hints count: `packages/core/src/tool-source.ts:1-49`; the chat gate for a tool that is not Omega's own: `packages/cli/src/chat/approval-gate.ts:2535-2559`, plan mode: `packages/cli/src/chat/approval-gate.ts:537-548`, `omega web`: `packages/cli/src/web-approval-gate.ts:185-201`, a reduced directory: `packages/cli/src/chat/unattended-trust-gate.ts:66-95`. The forge refuses a reserved name: `packages/core/src/runtime-tool-forge.ts:1132-1134`; the toolkit: `packages/core/src/agent-toolkit.ts:163`; a saved record: `packages/core/src/forged-tool-persistence.ts:249`. The tests: `packages/core/src/built-in-tool-identity.test.ts`, `packages/cli/src/chat/approval-gate-identity.test.ts` and `packages/cli/src/chat/approval-gate-source.test.ts`, whose table checks every gate, every source and every capability.

</details>

### A Proxy must hold the fields it answers

*Changelog: Unreleased.* The reads that decide whether a tool call needs approval, an approval decision and the ids a run carries take a Proxy's fields from its property descriptors, not from its `get` trap. A Proxy over an object that holds the fields works as before, such as Vue's `reactive()`, an Immer draft or an ORM-style record. A Proxy that answers a field only through its `get` trap, with no property behind it, does not count. Return a plain object:

<!-- diff-of: examples/docs/help/hl3/upgrading/get-trap-proxy/before.ts examples/docs/help/hl3/upgrading/get-trap-proxy/after.ts -->

With the old code the approved call comes back refused, and the tool does not run. The refusal's reason is `The approval decision (tool "clear_cache") is a Proxy that answers "approved" only through its get trap, with no property descriptor behind it, so it is not honoured and the call does not run.`, followed by what to pass instead. A refusal names the tool after the object when one is known, so code that matches its text, such as `^The approval decision is a Proxy`, must allow ` (tool "<name>")` there. The new code's plain object is honoured, approved or declined.

Where reading such a field as absent would widen access, Omega throws a `TypeError` that names the object and the field:

- a tool's annotations and approval policy: the run throws, and `createMcpToolServer` throws when it is created;
- the runtime's `approvalRiskThreshold`, `approvalRequired`, `unannotatedTools`, `preActionAuthorizer`, `syscallTable`, `syscallPrincipal` and `guardrailChecks`: `new OmegaRuntime`, `createOmega`, `runAgent` and `createOmegaAppFromBrief` throw when they create the runtime. Those three entry points take these options as `new OmegaRuntime` does, so one that a class or a base object of your options holds counts, where they dropped it;
- the runtime's `sandboxFactory`: a `sandboxFactory` that only a Proxy's `get` trap answers throws when `new OmegaRuntime`, `createOmega`, `runAgent` or `createOmegaAppFromBrief` creates the runtime. Through the three entry points, a `sandboxFactory`, `executedVerifierSandboxFactory` or `toolForgeEngine` held by a class or base object counts, and one only `Object.prototype` holds is absent;
- `runAgent`'s `run` and `providerFromModel`: `runAgent` throws;
- a run's `strictToolAllowlist`: `OmegaRuntime.run` throws when the run starts;
- `createMcpToolServer`'s own `approvalRiskThreshold` and `unannotatedTools`: `createMcpToolServer` throws;
- the `mode` and `approvalRiskThreshold` of a permission-guarded tool's enforcement options: the guarded tool's call fails with the `TypeError` as its error, and `requiresToolPermissionGrant` and `assertToolPermissionGrant` throw;
- `instructionsLeakCheck`'s `minWords`: `instructionsLeakCheck` throws;
- an `agent()` guardrails item's `check`: `agent()` throws. An agent's `guardrailChecks`: the app throws when it registers the agent, and a workflow run when it prepares it;
- a run's `userId`, `orgId` and `workspaceId`, whatever the agent: `runAgent`, `app.run` and `app.runJson` throw for the run input or options, and `app.runWorkflow` and `app.resumeWorkflow` for their options, which also take `orgId`. A session throws for its options when `app.session` creates it, and for the options of each `run`, `runJson` or `runWorkflow` call. Called directly, `OmegaRuntime.run` throws when the run starts, whatever the agent;
- a workflow run input's `userId` and `workspaceId` on an `AgentWorkflowRunner`: the first tool, agent or child workflow step fails with the `TypeError` as its error;
- the run context's `orgId` for `memory_remember`, and its `userId`, `workspaceId` and `orgId` for `memory_search`: the tool throws. For the id its scope keys on (`userId` for the `user` scope, `workspaceId` for `workspace`) the tool answers, as before, that there is no signed-in user or workspace;
- the `ownerId` and `workspaceId` options of the three memory record builders that take them: the builder throws;
- a memory record's `ownerId`, `orgId`, `workspaceId`, `agentId` and `sessionId`: `createMemoryRecord` and every memory store's `put` throw, and from `context.remember` the tool's call fails, in a run, a workflow tool step or an MCP server. So does an id a reactive Proxy answers from a polluted `Object.prototype`. Nothing is stored, where the record was stored unowned or org-less;
- a managed sandbox's `tenantId` in its options, deps, state store, records and snapshots, and a `LayeredMemory` agent context's or policy's at the `shared` layer and in a promotion: the call throws. Before, a managed sandbox ran as the default tenant `local`, and `LayeredMemory` read the context or policy as naming no tenant;
- a shared memory block's `ownerId` and `workspaceId`: the run throws;
- a durable step's `tenancy`: the call that keys the step throws;
- a work queue submission's `tenantId` and `processId`, and a list or lease scope's `tenantId`: `enqueue`, `list` and `lease` throw a `TypeError`, not a `WorkQueueError`.

Elsewhere the field reads as absent, as a run's `sessionId` does. An `approveTool` of that shape is absent, so a call that needs approval is refused, and so are `app.run`'s `approveHandoff` and the `approved` of the decision it returns, so a route that requires approval is not routed.

`createMcpToolServer`'s `approveTool` reads as absent the same way, so the server withholds a tool that needs approval. So do the `allowed` of a pre-action decision, which then denies the call, and the `action` of a guardrail check's verdict, which then fails the run. In this release, `authorizeToolCall` returns a frozen copy that holds only the decision's own `allowed`, `reason` and `leaseId`; read any other field from your authorizer's own answer.

A polluted `Object.prototype` can make a transparent Proxy one that is refused too, and the refusal then names what to remove. [Known issues](known-issues.md#a-proxy-is-read-through-its-property-descriptors) has the rule.

A memory record must also hold its ids itself. If only its class's prototype or an `Object.create` base holds its `ownerId`, `orgId`, `workspaceId`, `agentId` or `sessionId`, the same writers throw a `TypeError` without running that getter, where the copy left the id out. Set the ids as the record's own properties, as a plain object or a constructor does.

<details><summary>Source</summary>

The refusals are `restrictingField` and `answersOnlyThroughGetTrap` in `packages/core/src/declared-field.ts`, and `getTrapOnlyDecisionProblem` in `packages/core/src/approval-arguments.ts`. The memory record's copy is `declaredCopy` in `packages/core/src/declared-copy.ts` (and its copy in `packages/memory/src/internal/`), which `context.remember` takes through `toolMemoryRecord` in `packages/core/src/tool-memory-record.ts`, and the managed sandbox's tenant read `declaredManagedSandboxTenantId` in `packages/core/src/harness-os/managed-sandbox/declared-tenant.ts`. The approval rule's reads are `annotationField`, `declaredToolAnnotations` and `approvalPolicyField` at the end of `packages/core/src/runtime.ts`, and `toolAnnotationsOf`, `annotationField` and `policyField` at the end of `packages/core/src/mcp-server.ts`. The memory writes' reads are `runScopeField`, and `runScopeChecked` when the run starts, at the end of `packages/core/src/runtime.ts`, and the entry points' are `scopeIdOf`, `runInputScopeId` and `runOptionsScopeId` at the end of `packages/core/src/framework.ts`.

</details>

### The capability plane publish resolves an id

*Changelog: Unreleased.* `OmegaRemoteCapabilityPlane.publish` resolves `{ id }`, the id the server stored the capability under, or `undefined` when the publish fell back; before, it resolved nothing. `MultiGoalCapabilityPlane.publish`, the contract it implements, may resolve `{ id }` too. Code that ignores the result runs as before. The break is in TypeScript only: code that treats the result as `void` fails to compile, since `{ id }` is not `void`. It takes four common shapes:

- **(a) Returning it** from a function typed `Promise<void>`, or the old `void | Promise<void>`, such as `(capability) => plane.publish(capability)`. Await it in a block body instead.
- **(b) Assigning it** to a `Promise<void>`, including a `Promise.all` of publishes typed `Promise<void[]>` and a `then` chain typed `Promise<void>` that returns it. Type the promise with what `publish` resolves, `Promise<MultiGoalCapabilityPublished | undefined>`, or leave the type out; in a `then` chain, await it in a block body.
- **(c) A subclass of `OmegaRemoteCapabilityPlane`** that overrides `publish` as `Promise<void>`: TypeScript reports TS2416, since the override does not match the `publish` it overrides. Give it that return type and return `super.publish(capability)`.
- **(d) Your own type for the client**: the client assigned where your own type says `publish` resolves nothing, such as a copy of the old contract with `publish(capability): void | Promise<void>` (TS2322), or its `publish` passed where a parameter is typed `(capability) => Promise<void>` (TS2345). Widen that type to `MultiGoalCapabilityPlane`, or the parameter to `MultiGoalCapabilityPlane["publish"]`. A type whose `publish` returns plain `void` still accepts the client.

A plane of your own that implements `MultiGoalCapabilityPlane` and resolves nothing still conforms; of the planes you write, only a subclass of the client breaks. The before and after below show each shape. In the before, the line after each `@ts-expect-error` fails to compile:

<!-- diff-of: examples/docs/help/hl3/upgrading/plane-publish-id/before.ts examples/docs/help/hl3/upgrading/plane-publish-id/after.ts -->

- To keep the id, read it from the result. A server whose `authorize` admits your client as a principal stores the capability as `<principal>/<id>` and answers with that id ([caller checks](../production/evolution-and-rsi-options.md#the-fleet-handlers-caller-checks)).
- A publish through a relay, a server whose plane is another server's `OmegaRemoteCapabilityPlane`, rejects with a `RemoteCapabilityError` when that server does not take it, where it resolved the id you sent. Catch it where you publish through a relay ([relays](../production/evolution-and-rsi-options.md#relays-when-the-upstream-fails)).

<details><summary>Source</summary>

The client's `publish`: `packages/core/src/remote-capability-plane.ts:176-194`. The contract it widens: `packages/core/src/multi-goal-rsi.ts:51-67`.

</details>

### The fleet handlers need a caller check and a tenant

*Changelog: Unreleased.* `createModelPoolHttpHandler`, `createCapabilityPlaneHttpHandler`, `createCapabilityRegistryHttpHandler` and `createLedgerHttpHandler` throw when you create them without a caller check, and also without `authorize` naming the caller's tenant; before, they answered every caller and ignored the token their clients sent, and then served every caller admitted from one object. Give each one the token your clients already send, an `authorize` that returns `{ tenantId }`, and the one `tenantId` it serves:

<!-- diff-of: examples/docs/help/hl3/upgrading/fleet-handler-check/before.ts examples/docs/help/hl3/upgrading/fleet-handler-check/after.ts -->

- Pass the request's `Authorization` header in `req.headers` from your HTTP server; without it, every request answers `401`.
- A `token` alone cannot start a handler: `authorize` is required, and it admits a caller by returning `{ tenantId }`. A handler given one object serves it to the tenant named by its `tenantId` option only: a caller of another tenant gets `403`, and one without a tenant `401`, and the object is not touched. To serve several tenants, pass `(tenantId) => object` in place of the object, so each tenant has its own. Where one token served one team, return that team's tenant from `authorize` and pass the same `tenantId`. `dangerouslyAllowUnauthenticated: true` is the only way to serve one object with no tenant.
- Give every node's client the same `token`. A client without it gets `401`, which it reads as its fallback answer: an empty read, a dropped write.
- Pass the token exactly as your clients send it. A token that starts or ends with whitespace, such as one read from a file with its trailing newline, throws when the handler is created, since no caller could match it. So does one with a line break, an ASCII control character other than tab, or a character above U+00FF. A line break did not match before either, and `fetch` cannot send the others in a header, so they matched only in process, through an adapter such as `ledgerHandlerToFetch`.
- The capability plane and the registry also take `authorize`, your own check per request. It admits a caller only when it returns `{ tenantId }` (with a `principal`, if you use one), where any truthy value admitted one, and a throw or a rejection answers `401`, where the handler rejected with the error. If your code calls a configured `authorize` itself, compare its verdict with `=== true` or handle `{ principal }`.
- The ledger and the model pool run `authorize` too; before, they ignored an `authorize` in an options object shared with the plane or the registry. If that `authorize` was written for the plane's or the registry's routes, make it admit the ledger and pool routes your nodes write, or their writes get `401`, and have it return `{ tenantId }`.
- `remoteBearerGuard`, the token check for a handler of your own, refuses the same tokens, and throws for options that carry an `authorize`, which it cannot run. Call `capabilityRequestAuthorized(req, options)` on each request to run the token and `authorize`, or leave `authorize` out. It answers `true` for a `{ principal }` verdict as well, without the principal, so a handler of your own binds no field to it.
- A development server on a machine only you can reach can keep answering anyone with `dangerouslyAllowUnauthenticated: true`.

<details><summary>Source</summary>

The refusal, the same for all four: `packages/core/src/remote-handler-options.ts:91-146`. The per-request check: `packages/core/src/remote-handler-caller.ts:80-104`.

</details>

### The memory HTTP handler needs a caller check

*Changelog: Unreleased.* `createMemoryBackendHttpHandler` throws when you create it without `token`, `tenantTokens` or `authorize`; before, it answered every caller and ignored the token its clients sent. Give it the token your clients already send:

<!-- diff-of: examples/docs/help/hl3/upgrading/memory-http-handler-check/before.ts examples/docs/help/hl3/upgrading/memory-http-handler-check/after.ts -->

- Pass the request's `Authorization` header in `req.headers` from your HTTP server; without it, every request answers `401`.
- To serve several tenants, give each its own token in `tenantTokens` and pass `(tenant) => backend` in place of the backend, so that no tenant reaches another's records ([Custom backend](../integrations/memory/custom-backend.md#memorybackendhttphandleroptions)).
- If your `authorize` admitted each tenant by a header your gateway sets, make it return `{ tenant }` and pass `(tenant) => backend`. An `authorize` that returns `true` still serves every caller it admits from the one backend.
- A backend that lacks one of the six methods (`store`, `retrieve`, `reinforce`, `forget`, `decay`, `stats`) is refused when you create the handler; before, it served the routes it had.
- Trim each token where you read it, on the server and in its clients, and use only characters an HTTP header carries, such as hex or base64url. A `token` or a `tenantTokens` value that starts or ends with whitespace, such as one read from a file with its trailing newline, throws when the handler is created. So does one with a character an HTTP header cannot carry, such as a line break.
- Before, the handler started with such a token. The token then matched only a client given the same token: over HTTP, with leading spaces or tabs or a no-break space at either end, and in process whenever it held no line break.
- A development server on a machine only you can reach can keep answering anyone with `dangerouslyAllowUnauthenticated: true`.

<details><summary>Source</summary>

The refusal: `packages/memory/src/remote-memory-backend.ts:275-281`. A backend must have all six methods (`packages/memory/src/remote-memory-backend.ts:210-214`, `packages/memory/src/remote-memory-backend.ts:272-274`). A token with whitespace at either end, or with a character an HTTP header cannot carry, is refused by `packages/memory/src/remote-memory-handler-options.ts:93-130` (`token`) and `packages/memory/src/remote-memory-handler-options.ts:134-151` (`tenantTokens`). The per-request check, which reads the tenant from the token or from what `authorize` returns: `packages/memory/src/remote-memory-backend.ts:298-317`.

</details>

### Composites, forged tools and sync_tools ask for approval

*Changelog: Unreleased.* A composite that `compose_tool` builds asks wherever one of its tools would, in both profiles. It carries the strictest approval policy of the tools it runs, and the highest risk among the tools that ask (at least `medium`). It puts each step through the run's checks, so a step whose tool needs approval goes to `approveTool` under that tool's name and arguments. Under full access, a composite of a tool that asks, such as an MCP or OpenAPI tool, used to run it unasked.

A tool from `createComposedToolFromProposal` asks the same way, and it needs a registry with `get`; a `ToolRegistry` has one. A composite called with no approval gate, such as by a workflow `tool` node or a direct `execute` call, has no one to ask, so a step whose tool needs approval is refused there.

Each step of a composite goes through these checks of a call from the model. It counts toward `toolCallLimits` and goes through your `beforeTool` and `afterTool` middleware. It is checked against its tool's input schema, goes to approval, and passes the `preActionAuthorizer` and the syscall table. Its tool's timeout bounds it. The agent's tool allowlist (`agent.tools`), `maxToolCalls` and `toolCallBudget` apply to the composite call, not to its steps, and a step is not recorded in the durable journal.

A composite whose step gives a tool input that its schema refuses stops at that step with `Invalid input for <tool>`, where the tool used to run. A step past a limit stops the composite with an error instead of ending the run. An MCP tool server checks each step's input against its tool's schema and bounds it by the server's `toolTimeoutMs`.

With `createFullAccessAgentToolkit({ fullAccess: false })`, `sync_tools` asks on every call, and so does every tool the toolkit forges and every forged tool it attaches from `forgedToolStore`; a composite from the store asks wherever one of its tools would. A handler that approved only `forge_tool` refuses the team's forged tools. Send the forged tools' calls to review as well; the handler can tell them by `request.annotations.metadata.forged`:

<!-- diff-of: examples/docs/help/hl3/upgrading/forged-tool-approval/before.ts examples/docs/help/hl3/upgrading/forged-tool-approval/after.ts -->

With the old code, the `slugify` call from the team's store fails with `Tool approval was rejected.`, and none of its code runs. With the new handler, the reviewer receives the call with the forged tool's annotations, and once approved `slugify` runs. To let forged tools run unasked, as before, pass `forgedToolApproval: { mode: "never", reason }` to the toolkit ([The built-in toolkit](../integrations/tools/built-in-toolkit.md#fullaccess-enableforge-enablecompose-enabletoolsearch-extratools-and-forgedtoolstore)). A composite saved to the store before this change is left unattached: `sync_tools` lists it under `skipped`, with the reason. Compose it again.

The governed toolkit's `registry` also refuses a tool with no annotations once the toolkit is built: registering one there throws `UnannotatedToolRefusedError`. Give such a tool an approval policy, or pass it in `extraTools`. `syncForgedToolsIntoRegistry` into that registry, with no policy of its own, uses the toolkit's.

A `RuntimeToolForge` with `governedAdmission`, which `omega code-worker --forge-governed` builds, gives every tool it attaches an `always` approval policy. That covers the tools it restores from its store when it is built, which with a shared `--forged-tool-store` are teammates' code, the tools it adopts, and a tool a failed repair puts back. A restored tool's code runs only after an approved call. Pass `forgedToolApproval` to choose the policy for any forge ([RuntimeToolForgeOptions](../components/tool-forge-options.md#runtimetoolforgeoptions)).

`omega code-worker --forge-governed` (or `OMEGA_FORGE_GOVERNED=1`) asks before each call of a tool its forge attaches, when it has a forged-tool store or a mind directory; without one the forge warns, runs ungoverned and asks nothing. It also asks before each `forge_tool` call, whatever `approvalRiskThreshold` says, since the governed forge tests and probes the code the model writes in the worker process. Its forge keeps no health ledger, so it does not offer `improve_tool`.

With an [interactive approval terminal](../reference/cli/code-worker.md#answer-a-governed-forge-approval-card) (in the REPL, use text mode), it shows the tool's name and the call's arguments, and for a forged tool the SHA-256 of the code it runs. Only `o` or `once` runs the call. Any other answer, `y` and `yes` included, end of input, Ctrl-C or five minutes without an answer refuse it.

With no terminal the call is refused, and the refusal says to run the worker with stdin and stdout on a terminal to be asked. Nothing is queued, and a grant in a permission file is not read, because the worker's own file and shell tools could write one. A worker `--profile` whose `commandApprovalPolicy.forgedToolCalls` is `deny` refuses every such call, at a terminal too. The notice at start says which applies.

To call forged tools in an unattended worker, run it without `--forge-governed` (with `OMEGA_FORGE_GOVERNED` set, pass `--no-forge-governed`): the forge then adopts tools with its own checks, and its tools run unasked.

<details><summary>Source</summary>

A composite's annotations: `packages/core/src/attached-tool-annotations.ts:78-101`; its steps: `packages/core/src/agent-toolkit-compose.ts:41-75`. The runtime's checks of each step: `packages/core/src/runtime.ts:8261` and `packages/core/src/nested-tool-call.ts:168-293`; the MCP tool server: `packages/core/src/mcp-server.ts:527-549`; with no run, the tool's own policy decides: `packages/core/src/nested-tool-call.ts:82-97`. The proposal composer: `packages/core/src/tool-composition.ts:755-814`. The forged tools' policy: `packages/core/src/agent-toolkit.ts:239-248` and `packages/core/src/attached-tool-annotations.ts:52-63`; the registry that refuses a tool with no annotations: `packages/core/src/agent-toolkit.ts:250` and `packages/core/src/attached-tool-annotations.ts:108-138`. The forge's policy and the code's SHA-256 on each tool it attaches: `packages/core/src/runtime-tool-forge.ts:1006-1007`, `packages/core/src/runtime-tool-forge.ts:882` and `packages/core/src/runtime-tool-forge.ts:1038-1041`. `omega code-worker` passes the forge's approver to its runtime: `packages/cli/src/code-worker-chat-runtime.ts:465-468` and `packages/cli/src/code-worker-chat-runtime.ts:562-563`; the approver, the profile's policy and the `forge_tool` and `improve_tool` check: `packages/cli/src/code-worker-forged-tool-approval.ts:62-148`; the prompt and how it ends: `packages/cli/src/code-worker-forged-tool-approval.ts:159-205`; the notice at start: `packages/cli/src/code-worker-tool-forge.ts:103-117`. `sync_tools`: `packages/core/src/agent-toolkit.ts:265-270`. An earlier composite is refused: `packages/core/src/forged-composite-stub.ts:12-14`, `packages/core/src/agent-toolkit-compose.ts:92-95` and `packages/core/src/forged-tool-persistence.ts:240`.

</details>

### Journaled runs in flight run their tool calls again

*Changelog: Unreleased.* The runtime journal keys each tool call by the run's `orgId`, `userId`, `workspaceId` and `sessionId` as well as its `runId`, also when the run names none of them. No run reads an entry journaled before this release.

So every run in flight across the upgrade runs its tool calls again when it continues, the calls that had succeeded included: a charge made or an email sent before the upgrade happens again. This holds for every run with a `journal`, whether given to `createOmega` or `OmegaRuntime` or passed to `app.run`, `runJson` or `runAgent`'s `run` option.

Drain before you upgrade:

1. Stop starting runs that journal.
2. Let the runs in flight finish, or cancel them.
3. Upgrade, then start runs again.

A run you cannot let finish runs its calls again when it continues. Before you continue it, list the journal's entries with `store.list({ taskId })`, where `taskId` is the journal's `runId`. An app's `journal` holds the entries of every run that used it.

Each entry with `status: "succeeded"` is a call that runs again when its run continues, so undo or allow for its effect first. An entry with any other status, such as `started` from a crash mid-call, is a call whose effect is unknown. Earlier releases refused to run it again (except a failed entry recording `providerToolResultMediaDenied`, which they ran again), and it runs again too, so check its effect first.

### Omega processes freeze the built-in prototypes

*Changelog: Unreleased.* Omega's own processes freeze the core built-in prototypes once their modules load: `Object.prototype`, `Array.prototype`, `Function.prototype` and the other fundamental, error, collection, binary-data, weak-reference, disposable-stack, iterator and function prototypes that [Process hardening](../production/security.md#process-hardening) lists. They leave `RegExp.prototype`, the `Intl` and `WebAssembly` prototypes, host classes such as `Buffer`, `URL` and `EventTarget`, and constructors and their static methods as they are.

These processes are the `omega` CLI and every command it runs, the other bins, the process `omega dev` starts, the reference machine provisioner and the docs MCP server. They also include the self-improvement runners in `rsi/runtime/`, and the source-contract check and canary monitor those runners start before they accept a change to their own code. The chat's search worker thread and the docs server's grep worker freeze their own realm too. Importing an Omega package as a library freezes nothing.

Code those processes load later, such as a tool, a plugin, a project's module or a polyfill, cannot add to or replace a frozen prototype. The write throws a `TypeError` in strict code. In sloppy code it is dropped silently, except a write to a method of `Object.prototype`, to `Function.prototype`'s `constructor`, `toString` or `bind`, or to an error prototype's `constructor`, `name`, `message` or `toString`, which throws there too.

On your own object, assigning `this.name` in an error class or a data key named `constructor` or `toString` still works. Assigning another inherited property on your own object throws in strict code and is dropped in sloppy code, for example `array.toString = f`, `fn.call = f`, `promise.then = f`, `[].constructor = X` or `new Map().constructor = X`; define it with `Object.defineProperty` instead.

Move such a change into a module that loads before Omega starts, or drop it. If a dependency you cannot change needs it, set `OMEGA_ALLOW_INTRINSIC_MUTATION=1` for that process; every start then prints a warning. [Process hardening](../production/security.md#process-hardening) lists the prototypes and the processes.

### Model calls wait for the whole answer

*Changelog: Unreleased.* These changes to the built-in model providers can change what a test, a deadline or a retry rule sees:

| Change | What to do |
| --- | --- |
| A provider built with no `fetch` option (every `vendor:model` prefix but `vertex:`, `chatCompletionsModel`, `structuredResponsesModel` and the provider factories) still calls the global `fetch` it was built on, your tracing wrapper or a test's stand-in included, and passes it undici's `dispatcher` option. The call goes through the undici global dispatcher of the moment, your `ProxyAgent` included, and Node's 300 s header and body limit does not cut it short. `vertex:` keeps Omega's transport, which goes through the global dispatcher too | Nothing, unless a `fetch` wrapper of yours rebuilds `init`: keep `init.dispatcher` in the `init` it passes on, or its calls keep the dispatcher's own limits (300 s on Node's default). `withModelDispatcher` cannot fix such a wrapper, because the wrapper drops the `dispatcher` it adds. See [Proxies and the global dispatcher](../components/models-and-providers.md#proxies-and-the-global-dispatcher) |
| Each model request carries undici's `headersTimeout` and `bodyTimeout` of 15 minutes, which replace your global dispatcher's own for that request: a stricter limit your `Agent` sets is lifted, and a limit of `0` (none) becomes 15 minutes. Your application's own `fetch` calls keep the dispatcher's limits | To fail a silent call sooner, set the provider's `timeoutMs`. To keep your dispatcher's own limits, give the provider `fetch: fetch`; `fetch: withModelDispatcher(fetch, { idleTimeoutMs: 0 })` sets none |
| With `HTTPS_PROXY` or `HTTP_PROXY` set and a plain `Agent` as the global dispatcher (no `NODE_USE_ENV_PROXY=1`, no `ProxyAgent`), model calls go direct, as before, and the first one prints the warning `OMEGA_MODEL_PROXY_VARIABLES_IGNORED` once per process | On Node releases from 22.21 on, start Node with `NODE_USE_ENV_PROXY=1`; on older ones, set a `ProxyAgent` with `setGlobalDispatcher` |
| `timeoutMs` is the idle limit of a call: the call fails when the vendor has sent nothing for that long. An answer that keeps arriving can continue past 300,000 ms | To bound a whole call, its answer included, set `totalTimeoutMs`, on the provider or on `createProviderFromModel` |
| The default idle limit stays. With no `timeoutMs`, every built-in provider but `vertex:` and `vertex-maas:` fails a call silent for 300,000 ms: a call silent for 310 s fails at 300 s. Its `TimeoutError` names `timeoutMs`, its value and how to raise it | For a model that thinks longer, set `timeoutMs`: with `timeoutMs: 600_000` that call completes. `0` turns it off, and with no `fetch` the 15-minute request limits above still end a call silent that long |
| A stream that ends before its wire's end-of-answer event throws `ModelStreamInterruptedError` (code `MODEL_STREAM_INTERRUPTED`) instead of returning the text so far | End a recorded stream as the vendor does: a Chat Completions `finish_reason` or `[DONE]`, Anthropic's `message_stop`, a Gemini `finishReason`. [Streaming](../components/streaming.md#how-it-behaves-under-failure) lists every wire |
| A call's `TimeoutError` names its limit (`... received nothing for 503 ms (timeoutMs, the idle limit). To wait longer, ...`). `isTransientModelError` reads an error's type and fields before its message, so a timeout is not mistaken for the status its message names | In your own `isAdditionalReplaySafe` or `isTransient` rule, read the status with `modelErrorHttpStatus(error)` instead of matching the message: it returns the status of a vendor's answer, and nothing for a timeout, an abort or a cut stream |

A test's recorded stream ends as the vendor ends one:

<!-- diff-of: examples/docs/help/hl3/upgrading/stream-end/before.ts examples/docs/help/hl3/upgrading/stream-end/after.ts -->

With the old code, the stream stops after the text, with no `finish_reason` and no `[DONE]`, and the call fails with `MODEL_STREAM_INTERRUPTED`. The new code ends it as Groq does, and the stand-in's answer comes back. The stand-in carries no mark: a provider built with no `fetch` calls the global `fetch` it was built on. Only `vertex:` and `vertex-maas:` call a replaced `globalThis.fetch` only when `markTestFetch` marked it, as before.

<details><summary>Source</summary>

The default `fetch`, the dispatcher and the proxy-variable warning: `packages/core/src/model-http-fetch.ts:42-275`. `vertex:`'s transport and the test mark: `packages/core/src/model-http-fetch.ts:277-293`. The idle limit and the wall clock: `packages/core/src/model-call-deadline.ts:1-39`. The interrupted stream: `packages/core/src/model-stream-integrity.ts:22-87`. The classifier and `modelErrorHttpStatus`: `packages/core/src/model-retry.ts:270-347`.
</details>

### omega memory delete --erase exits by its receipt

*Changelog: Unreleased.* `omega memory delete <id> --erase` (alias `--verify`) exits by the receipt it prints, as `omega memory erase` does. It exited 0 for every receipt, `VERIFY FAILED` included.

| The receipt reads | Before | After | What to do |
| --- | --- | --- | --- |
| `verified=true`, an id that is already gone included (`not found (already absent) — verified erased`) | Exit 0 | Exit 0 | Nothing: re-running `omega memory delete <id> --erase` to re-check or rewrite a receipt exits 0 |
| `verified=false` and the record was erased (`deleted: true`): a copy or a link is left, such as with `--no-cascade` | Exit 0 | Exit 3 | Treat 3 as a result to act on: erase the copy or the link, then re-check with `omega memory delete <id> --erase` |
| `verified=false` and nothing was erased (`deleted: false`): a record a tenant view kept or refused, or a hard-linked store file | Exit 0 | Exit 1 | Treat 1 as nothing erased: read the receipt line, then run the delete as the tenant that owns the record, or with `--all-tenants` |

A plain `omega memory delete <id>` and `--all-tenants` exit 0, an unknown id included, and `--json` prints the same receipt object in every case. A script that read exit 0 as success after `--erase` reads 3 or 1 in the two cases above.

### Unknown provider and backend names exit 2

*Changelog: Unreleased.* A provider, backend or vendor name that a command does not know is a usage error. The command exits 2 before any request, and the message names the closest known names when one is close and lists the known names. It shows the name given only when that name is a word within a typo of a known one, and `omega code-worker` does not show it. `omega code-worker` used to run an unknown `--provider` as OpenAI.

| Command | Before | After | What to do |
| --- | --- | --- | --- |
| `omega code-worker <command> --provider <name>`, for a name it does not know | Ran as OpenAI: asked for `OPENAI_API_KEY` (exit 1), or sent the task to api.openai.com (exit 0 with a working key) | Exit 2 | Use a name it lists: `echo`, `claude-code`, `anthropic`, `openai`, `openai-responses` or `codex` |
| `omega code-worker ... --provider <made-up> --base-url <url>` | Ran the OpenAI-compatible route at `<url>` | Exit 2 | Leave out `--provider`: `--base-url <url> --api-key-env <VAR> --model <model>`, as [Setup and login](../chat/setup-and-login.md#configuration) shows |
| `omega code-worker ... --provider ""`, `--provider --json`, or `--provider` last | Ran as OpenAI | Exit 2 | Pass a name, or leave out `--provider` |
| `omega code-worker <command> --provider=<name>`, and `--provider=<name>` with no subcommand before it | Exit 1, the `=` form refused; with no subcommand, `Unknown code-worker command: --provider` | Exit 2, the `=` form refused | Give `--provider <name>` as two arguments, after a subcommand |
| `--provider <name>` of `omega worker`, `omega eval` and the other commands that build a provider the same way, and of `omega model smoke` and `omega model conformance` | Exit 1 | Exit 2 | Use a kind the message lists |
| `omega model smoke-suite` with an unknown provider | Exit 0, the check skipped for a missing `OMEGA_MODEL_API_KEY`, or 1 with it; the receipt was written | Exit 2; no check runs and nothing is written | Use a kind the message lists |
| `omega chat --provider <name>` | Exit 1, `unknown flag --provider` | Exit 2, naming the `--backend` to give | Use `--backend` |
| `omega chat` with an unknown backend, from `--backend` or a saved chat config, a custom provider whose `kind` is not `openai-compatible` or `anthropic` included | One-shot: exit 1. Interactive or piped: a session in setup mode, exit 1 when input ended | Exit 2 before any session starts | Use a backend it lists, or fix the saved config or the providers file |
| `--backend <name>` of `omega run`, `omega web` and `omega mcp serve`, for a name no command knows | Exit 1 | Exit 2 | Use a backend it lists. A vendor only Omega's own routes reach, such as `cohere`, still needs `--model` and exits 1 without it |
| `--backend` with no name after it in `omega run`, and an empty `--backend` name in `omega mcp serve` | Exit 1; with nothing after `--backend`, `omega mcp serve` already exited 2 | Exit 2 | Pass a backend name |
| `omega login`, `omega auth login` and `omega auth logout` with an unknown vendor, as a word, `--provider <name>` or `--provider=<name>` | Exit 1; `--provider=<name>` was ignored | Exit 2, nothing written | Use a vendor it lists |
| `omega connect --provider <name>` and `omega setup --provider <name>` | `--provider` was ignored, exit 0 | Exit 2 for a name that is no vendor, or no name. A vendor it knows is set up: reported ready when its key is stored or set, and otherwise its key asked for in a terminal. With no terminal: exit 0 for a ready vendor, and for `ollama` and `lmstudio`, which need no key, with nothing stored; exit 2 naming `omega login <vendor> --api-key --key <key>` for any other vendor, and for every vendor that needs a key with `--add` or `--force`; exit 2 naming how to start the server for `ollama` and `lmstudio` with either. `--json` or a headless flag: exit 2, naming the answers' `backend` | In a script, store the key first with `omega login <vendor> --api-key --key <key>`; for `ollama` and `lmstudio`, start the server and leave out `--add` and `--force` |
| `omega models --provider <id>`, for an id the catalog does not have | Exit 1, naming no other id; with `--json`, exit 0 and an empty list | Exit 2, listing every id the catalog has | Use an id it lists |

Each of these refusals sends nothing:

<!-- verified-by: packages/cli/src/provider-name-entry-points.test.ts -->
```bash
omega code-worker chat --provider opneai --base-url http://team-llm.invalid:8080/v1 --api-key-env TEAM_KEY --model m --task "say hi"
omega run --spec agent.json --backend opneai --input hi
omega login --provider opneai
```

The first prints `omega code-worker has no provider: the --provider name given (not shown), so nothing was run. Closest: openai.`, every name it knows, and the way to reach another OpenAI-compatible endpoint. The second prints `Provider unavailable: no backend "opneai" (--backend)` and the closest backend, and the third `Unsupported vendor 'opneai'` and `Closest: openai.`, each with exit code 2.

<details><summary>Source</summary>

The code worker's names and refusal: `packages/cli/src/code-worker-provider-names.ts:16-67`. Which names a refusal shows: `packages/cli/src/provider-name-refusal.ts:73-104`. `createProvider` and the model smoke kinds: `packages/cli/src/provider-name-refusal.ts:145-177`, mapped to exit 2 at `packages/cli/src/cli-main.ts:10790-10796`. The smoke suite's check before any check runs: `packages/cli/src/model-command.ts:382`. The chat's `--provider`: `packages/cli/src/chat-command/provider-flag-refusal.ts:37-75`. An interactive or piped chat: `packages/cli/src/chat-command/unknown-backend-refusal.ts:22-60`; a one-shot chat: `packages/cli/src/chat/startup-runtime.ts:748-755`, its card's name: `packages/cli/src/chat/startup-runtime.ts:757-765`. `--backend` of `omega run`, `omega web` and `omega mcp serve`: `packages/cli/src/backend-provider.ts:49-55`, and none after it: `packages/cli/src/backend-provider.ts:36`. The code worker's `--provider=<name>`: `packages/cli/src/code-worker-equals-form.ts:132-133`, and with no subcommand `packages/cli/src/code-worker-equals-form.ts:129`. The vendor refusal and its closest names: `packages/cli/src/connect/vendor-argument.ts:96-115`, with `--provider=<name>` at `packages/cli/src/connect/vendor-argument.ts:74-79`; `omega connect` and `omega setup`: `packages/cli/src/setup-command.ts:193-197`; a vendor's setup, `packages/cli/src/setup-command.ts:232-384`, and its refusals, `packages/cli/src/connect/setup-provider-flag.ts:58-120`. `omega models --provider`: `packages/cli/src/model-catalog-list.ts:72-75`.

</details>

<a id="claude-subscriptions-run-through-claude-code"></a>

### Claude subscriptions: native OAuth or Claude Code

*Changelog: Unreleased.* Omega has stopped presenting itself as Claude Code. A Claude subscription signs in through Anthropic's own OAuth flow (`omega login anthropic --oauth`), or runs through your local Claude Code:

- `AnthropicMessagesProvider` with `authMode: "oauth"` sends the token as `Authorization: Bearer` and nothing else: no `anthropic-beta: oauth-2025-04-20` header, no `user-agent: claude-code/<version>` and no `You are Claude Code, Anthropic's official CLI for Claude.` system block. `omega chat` sends a stored subscription token this way, adding the `oauth-2025-04-20` beta through `betas`; without that beta, the mode is for a gateway that takes a bearer token. `ANTHROPIC_OAUTH_IMPERSONATION_SYSTEM_BLOCK` and `ANTHROPIC_OAUTH_BETA_HEADER` are absent from the exports, `clientVersion` is ignored, and `usesImpersonationSystemBlock` has only one value: `false`.
- Use an Anthropic API key in code:

<!-- diff-of: examples/docs/help/hl3/upgrading/claude-oauth/before.ts examples/docs/help/hl3/upgrading/claude-oauth/after.ts -->

On the command line:

| Before | After | What to do |
| --- | --- | --- |
| `omega login claude` signed in to your Claude plan in the browser | It opens the Anthropic Console's API-keys page and stores the key you paste (metered) | Create a key there, or pass `--key <value>` in a script; to use your Claude plan instead, run `omega login anthropic --oauth` |
| `omega login --reuse` imported the login Claude Code saved | It checks that Claude Code (`claude`) is installed and names `omega code-worker chat --provider claude-code`; it reads and stores nothing | Run coding tasks through that route to use your subscription. It runs Claude Code in its `default` mode; add `--permission-mode acceptEdits --allow-accept-edits` to let it edit files |
| A Claude token stored by either is used by `omega chat` | It is still used: `omega chat` sends a stored Anthropic OAuth token as a bearer token, and `omega setup` counts it as set up | Nothing; for metered API billing, run `omega login claude`, and to remove the stored token, `omega auth logout --anthropic` |
| `omega code-worker chat --provider anthropic --auth-mode oauth` | It exits with an error before any request | Use `--provider claude-code`, or `--auth-mode apiKey` with `ANTHROPIC_API_KEY` |

[Your Claude subscription through Claude Code](../chat/setup-and-login.md#your-claude-subscription-through-claude-code) says what that route runs.

<details><summary>Source</summary>

The provider's headers in both modes, with no Claude Code user-agent or system block: `packages/core/src/models.ts:5202-5231`; `clientVersion` ignored: `packages/core/src/models.ts:3469-3474`; `usesImpersonationSystemBlock`: `packages/core/src/models.ts:4829-4832`. `omega login anthropic --oauth`: `packages/cli/src/connect/providers.ts:131-153`; the beta `omega chat` adds for a stored subscription token: `packages/cli/src/connect/backend.ts:1418`, `packages/cli/src/connect/providers.ts:1058`. `omega login claude` and `omega login --reuse`: `packages/cli/src/auth-claude-routes.ts:69-174`. A stored Anthropic OAuth token used as a bearer token: `packages/cli/src/connect/store.ts:571-574`, `packages/cli/src/connect/backend.ts:1402-1424`; counted as set up: `packages/cli/src/connect/store.ts:576-581`, `packages/cli/src/setup-command.ts:1177`; removed with the rest of the `anthropic` entry by `omega auth logout --anthropic`: `packages/cli/src/auth-command.ts:774-805`; replaced by an API key only after a typed `y` or `--yes` too: `packages/cli/src/auth-claude-routes.ts:294-342`. `--auth-mode oauth` refused: `packages/cli/src/code-worker-provider-setup.ts:168-177`. The Claude Code route, its permission mode and opt-ins: `packages/cli/src/code-worker-claude-code-route.ts:75-201`.

</details>

### A2A signature keys enforce by default

*Changelog: Unreleased.* An A2A `signaturePolicy` that gives a key or key set and no `mode` enforces. `A2AHttpClient` and every call send nothing before the Agent Card verifies. A card that fails, or has no signature, is refused with an `A2AClientError` that names the `kid` (for a signature) and the reason; it used to be inspected and sent to anyway. To keep sending after a failed check, add one line, `mode: "inspect"`:

<!-- diff-of: examples/docs/help/hl3/upgrading/a2a-signature-default/before.ts examples/docs/help/hl3/upgrading/a2a-signature-default/after.ts -->

`inspect` is weaker: a card that fails its check still gets your call and its headers. Each such call records the report as `agentCardSignature` and emits a process warning with the code `OMEGA_A2A_SIGNATURE_INSPECT_SENT`. Keep it for watching a key rollout or debugging a check.

- A key or key set is a `trustedKeys` or `keyStore` key, a `trustProviders` entry, or `allowSignatureJku` with an `allowedSignatureJkuOrigins` entry. A policy with none, such as `"inspect"` or `{ requireSignature: true }`, behaves as before.
- A client given only `endpointUrl` and a key fetches the endpoint's `/.well-known/agent-card.json` and checks it before its first call, and uses it as the client's card, so an `authPolicy` checks the security it declares too. Give it an `agentCardUrl` when the card is served anywhere else.
- The verify functions read the same default: with a key or key set and no `mode`, a report's `mode` is `enforce`, and an unsigned card fails.
- `omega a2a` already enforced a key you give it; `--signature-policy inspect` is its way back ([A2A options](../integrations/protocols/a2a-options.md#mode-and-requiresignature)).

<details><summary>Source</summary>

The default `mode`: `packages/core/src/a2a-client.ts:3933-3961`. The card checked before every call: `packages/core/src/a2a-client.ts:1956-1963`; the warning, just before each request: `packages/core/src/a2a-client.ts:2098-2113`. The card fetched for `endpointUrl`, and the refusal when that fails: `packages/core/src/a2a-client.ts:1012-1094`, `packages/core/src/a2a-client.ts:2115-2125` and `packages/core/src/a2a-client.ts:3966-3981`.

</details>

### A2A v1 calls check a signed card

*Changelog: Unreleased.* `requestV1` and `streamV1`, and a `remoteA2aAgent` built on them, send to an A2A 1.0 agent under a `signaturePolicy` that gives a key or key set; they used to refuse every such call. Each call checks the Agent Card before anything is sent, a cached card included, over the form its publisher signs: the card without `signatures`, with each empty implicit default dropped (A2A 1.0 section 8.4.1). Under `enforce` a card that fails is refused with `A2A v1 Agent Card signature check failed; request refused.` and `requestSent: false`. Under `inspect`, after a failed check, the call is sent and emits the `OMEGA_A2A_SIGNATURE_INSPECT_SENT` warning.

Upgrade: a call that a keyed policy refused reaches the agent once its card verifies. Code that matched `A2A v1 signaturePolicy cannot be honoured; request refused.` matches `A2A v1 signaturePolicy gives no key or key set; request refused.` for a policy with no key or key set, and the `enforce` message above for a card that fails. The checks verify HS256, RS256, PS256 and ES256 signatures, so a card signed with another algorithm, such as EdDSA, is refused under `enforce`.

### Conformance kits need a probe for each declared item

*Changelog: Unreleased.* The realtime and robotics conformance kits do not pass a capability or protocol on the provider's declaration alone. Each capability a descriptor declares `true`, and each protocol it lists, gets a gate of its own, `capability_probe:<name>` or `protocol_probe:<name>`, that passes only when the probe you pass for it in `capabilityProbes` or `protocolProbes` returns `ok: true`. With no probe the gate is `unverified`.

So the room, telephony and web kits run on their defaults with no probes report `unverified` where they reported `passed`, and `failed` when the binding has no audio source or there is no binding (`media_sources`). An `unverified` report:

- `ready` is false, and the release evidence has `passed: false` and `score: 0`, the score of a failed run, while its `status` stays `unverified`. `omega release create --require-realtime-provider-ready` blocks the release.
- The kit CLIs, `omega-realtime-provider-kit` and `omega-robotics-provider-kit`, print `Not verified:` with the unverified gate ids and exit 1, unless you pass `--allow-failed`. `omega-realtime-provider-kit` also prints each failed gate, as shown at the end of this section.

Declare only what your provider does, and pass a probe for each item that is left:

<!-- diff-of: examples/docs/help/hl3/upgrading/conformance-probes/before.ts examples/docs/help/hl3/upgrading/conformance-probes/after.ts -->

The old code's run is `unverified`: its provider declares every capability and the `webrtc`, `sip` and `data-channel` protocols, and only `interruptionSignals` has evidence, the interrupt the kit sends to the binding's sink. The new code declares a server-side room that hears the caller and answers over the data channel, and its run is `passed`. What to supply:

- **The shipped probes.** `createOmegaRealtimeDataChannelProbe({ participantIdentity })` for `data` and `data-channel`, speaking as an identity the adapter admits, and `createOmegaRealtimeMediaFrameProbe({ kind, frames })` for `audio` and `video`, from `@omega/realtime-adapter`. `createOmegaSipSignalingProbe(options)` from `@omega/realtime-telephony-provider` places a real SIP call for `sip`, `rtp` and `telephony`. [Realtime room options](../integrations/realtime/realtime-rooms-options.md#capabilityprobes-protocolprobes-and-probetimeoutms) has each one's options and a tested phone-line example.
- **A probe of your own** for anything else, such as `pstn`, `recording` or `handoff`: a function that calls your vendor and returns `{ ok: true }` only when it saw the feature work. Otherwise declare the item `false`, or leave the protocol out.
- **One audio source.** The room, telephony and web kits also want one audio source in the binding (`requiredMediaSources` 1, `requiredMediaKind` `"audio"`), such as the caller's microphone track. A binding without one, or no binding at all, fails `media_sources`, and the gate's summary says how to bind one. Pass `requiredMediaSources: 0` for a binding with no media.
- **The robotics kits.** Every flag a robot declares needs a probe too. The smoke step's gates do not count as evidence for `sensorStream`, `serviceCall`, `actionGoal`, `actuatorCommand` and `emergencyStop`, because the smoke step passes any call that returns, and a probe judges the answer. Only `proofReceipt` keeps a fallback, the kit's own receipt. [Cookbook 68](../../../examples/cookbook/68-ros2-robot-safe-conformance/README.md) passes four probes, for `sensorStream`, `serviceCall`, `actionGoal` and `emergencyStop`, and its `proofReceipt` uses the kit's receipt fallback; [Read-only and full checks](../integrations/robotics/ros2.md#read-only-and-full-checks) lists what each flag needs.

A realtime run that fails `media_sources` stops there, before it serves: it polls no stats, sends no interrupt and runs no probe, so a SIP probe places no call. Every declared item is `unverified`, with `metadata.stoppedAt: "media_sources"`. `omega-realtime-provider-kit` then exits 1 (0 with `--allow-failed`), and after `Ready:` its text output prints:

- `Failed: <gate id>: <summary>` for each failed gate;
- after `media_sources`, one `Missing media source <n> of <required>:` line per missing source, with the kind it must be and how to bind it;
- `Stopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe.`, then `Not verified:`.

For such a run `--json` prints the same keys as before; its result's summary adds `requiredMediaSources` and `mediaRequirementSource`. Here the CLI runs a room provider's kit module whose binding has the caller's camera and no microphone. The module sets `requiredMediaSources: 1` and `requiredMediaKind: "audio"` itself, because the CLI's generic kit requires no media source by default. The last line is the example's own count of what the run did with the room:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/options/omega-realtime-provider-conformance-kit-options/kit-cli-no-audio.ts -->
```text
Realtime provider kit: failed
Adapter: desk-room
Provider: example-rooms
Ready: no
Failed: media_sources: Audio media source count 0 is below required count 1 (1 media source(s) of any kind). Bind a track or frame source of kind "audio" (the binding's tracks or frameSources, such as the caller's microphone track), or pass requiredMediaSources: 0 for a binding with no media.
Missing media source 1 of 1: kind "audio". Add a track or frame source of kind "audio" to the binding's tracks or frameSources, such as the caller's microphone track.
Stopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe.
Not verified: capability_probe:audio, capability_probe:data, capability_probe:interruptionSignals, protocol_probe:data-channel
exit code 1; served: audio frames 0, stats samples 0, interrupts 0
```

Two more changes reach the generic kit, `runOmegaRealtimeProviderConformanceKit`, and so the kit CLI:

- **A binding the kit built is stopped.** When a run ends, whether it passed, failed, stopped at `media_sources` or threw, the kit calls `stop()` on the binding its `bindingFactory` built. That ends the media subscriptions the binding started when it was built. Code that keeps using that binding after the kit returns finds it stopped. Build the binding yourself and pass it as `binding`: the kit leaves a binding you pass running.
- **A run that requires no media source says so.** After `Ready:`, `omega-realtime-provider-kit` prints `media sources: none required`, and `media sources: none required; this module did not set requiredMediaSources` when the module left that option out, since the generic kit's default is 0. `--json` carries the same words as `mediaSources`. A script that reads the text output line by line sees the extra line. [Realtime room options](../integrations/realtime/realtime-rooms-options.md#requiredmediasources-requiredstatspollers-requiredinterruptsinks-stats-and-interrupt) shows a tested run.

<details><summary>Source</summary>

The probe gates: `packages/realtime-adapter/src/capability-evidence.ts:90-108` and `packages/robotics-adapter/src/capability-evidence.ts:117-148`. The score: `packages/realtime-adapter/src/index.ts:1884-1898` and `packages/robotics-adapter/src/index.ts:989-1003`. The room kit's audio default: `packages/realtime-room-provider/src/index.ts:189-190`, and the gate with no binding: `packages/realtime-adapter/src/index.ts:681-685`. The CLIs' exit code: `packages/realtime-adapter/src/cli.ts:80` and `packages/robotics-adapter/src/cli.ts:66`. The stop at a failed `media_sources`: `packages/realtime-adapter/src/index.ts:692-694`; the realtime CLI's text lines: `packages/realtime-adapter/src/cli.ts:190-230`. The stop of a binding the kit built: `packages/realtime-adapter/src/index.ts:1935-1967`; the `media sources:` line: `packages/realtime-adapter/src/cli.ts:232-253`.

</details>

### Context repair policies are bound to an org and user

*Changelog: Unreleased.* A promoted context repair policy is bound to the org of the context record it prefers, and to that record's user when it had one, and it shapes only their runs. A stored policy with no binding, promoted before this change, is quarantined: no run applies it before its application is promoted again. Pass the preferred context record as `capture` when you plan a promotion.

<!-- diff-of: examples/docs/help/hl3/upgrading/context-repair-policy-binding/before.ts examples/docs/help/hl3/upgrading/context-repair-policy-binding/after.ts -->

With the old code, the saved policy has no binding and the next run is not shaped; its `memory.recalled` event lists the policy in `repairPolicyNotices`, with the command that promotes its application again. With `capture: reviewed`, the policy is bound to the reviewed record's org and user, here neither, and shapes the run. For a policy the repair commands promoted, run the command its notice names: the promote command reads the preferred record from the context store and binds the policy to it.

<details><summary>Source</summary>

The binding a promotion records from `capture` (`packages/core/src/contexts.ts:2808-2863`, `packages/core/src/contexts.ts:4381-4388`); the quarantine and the org and user a policy admits (`packages/core/src/contexts.ts:4390-4425`); the promote command's binding (`packages/cli/src/context-command.ts:381-388`).

</details>

### An agent with no tools key gets no tools next to other agents

*Changelog: Unreleased.* An agent with no `tools` key is offered no registered tools, as if it had `tools: []`, in an app with more than one registered agent and in a workflow or team run that knows more than one agent. It used to be offered every tool on the app, the other agents' tools included. A run of one agent alone, such as `runAgent` or an app with one agent, is not affected. Give such an agent the list of tools it calls, or `tools: "all"` to keep the old behaviour:

<!-- diff-of: examples/docs/help/hl3/upgrading/multi-agent-tools/before.ts examples/docs/help/hl3/upgrading/multi-agent-tools/after.ts -->

With the old code, the refunds agent is offered no tools and cannot call `issue_refund`. With `tools: "all"`, it is offered the app's tool again. A spec file says `"tools": "all"`, which `parseAgentSpec` reads as `toolAccess: "all"`, and `omega validate` warns about a spec file with no `tools` key.

<details><summary>Source</summary>

An agent with no `tools` key and no `toolAccess: "all"` runs with `tools: []` next to another agent (`packages/core/src/agent-tool-allowlist.ts:31-33`): on the app's run methods, for example `app.run` and `app.runJson` (`packages/core/src/framework.ts:1888`, `packages/core/src/framework.ts:2225`), and in workflow agent steps (`packages/core/src/workflow.ts:2646-2658`, `packages/core/src/workflow.ts:5275-5293`). `agent({ tools: "all" })` sets `toolAccess` (`packages/core/src/framework.ts:8467`), `parseAgentSpec` reads a spec file's `"tools": "all"` the same way (`packages/core/src/agent-tool-allowlist.ts:41-50`), and `validateAgentSpec` warns on a missing key (`packages/core/src/schema.ts:2778-2782`).

</details>

### Chat JSON values that read not-available

*Changelog: Unreleased.* Three `--json` values that promised a feature would be available soon say `not-available`: this release does not include the feature, and the chat does not run it.

| Output | Field | Before | After |
| --- | --- | --- | --- |
| `omega chat --json`, for a command of another tool that needs a managed backend or an outside integration, such as `/loop`, `/routines` or `/install-github-app` | `commandError.availability.status` | `coming-soon` | `not-available` |
| `/platforms --json` and `/platforms --parity --json`, for a command that needs a managed backend (they are listed only with `--include-compat`) | `backend.status` | `unavailable-coming-soon` | `not-available` |
| `/components --json`, `/framework --json` and `/readiness --json`, for the `cloud-backend-orchestration` and `hosted-workflow-automation` backend boundaries | `status` | `coming-soon` | `not-available` |

A script that matched `coming-soon` or `unavailable-coming-soon` matches nothing. Match `not-available`, and read it as "not in this release": the chat does not run it. To read output from both releases, accept the old value or the new one. These fields keep their other values. Each output also names what to run here instead: `alternatives` in the chat's answer, `capability.localAlternatives` in `/platforms --json`, `omegaCommand` in `/platforms --parity --json`, and `localFallback` on a backend boundary.

<details><summary>Source</summary>

The chat's answer: `packages/cli/src/chat/command-palette.ts:3435-3451`. The backend status: `packages/cli/src/chat/external-platform-surface.ts:1813-1821`. The two backend boundaries: `packages/cli/src/chat/component-release.ts:929-946`.

</details>

### Workflow providers need their token, and approvals name an approver

*Changelog: Unreleased.* `startOmegaLocalWorkflowRuntimeProvider` and `startOmegaGraphWorkflowRuntimeProvider` answer `401` to a call to `/invoke` or `/status` without the provider's bearer token. They answer `400` to a job whose `metadata` carries `workflowApprovals`, because an approval comes only through the approval call, which records its approver. Send `provider.headers` with each call, and record each decision with `provider.approve` before the resume:

<!-- diff-of: examples/docs/help/hl3/upgrading/workflow-provider-approval/before.ts examples/docs/help/hl3/upgrading/workflow-provider-approval/after.ts -->

With the old code, both calls come back `failed`, and the run does not start. [Approvals](../integrations/protocols/workflow-runtime-providers-options.md#approvals-approve-and-post-approvals) also has `POST /approvals`, for a caller in another process.

- A caller in another process needs a token it knows: pass it to the provider as `token`, and send `Authorization: Bearer <token>`.
- A web page that calls the provider needs its origin in `allowedOrigins`.
- A body over 8 MiB is refused with `413`. Raise `maxRequestBytes` for larger inputs.
- The graph provider also refuses a job whose `metadata.workflowResumes` names an approval step instead of a wait step, by its node id or `approvalId`: the job reads `failed`. `workflowResumes` answers `wait` steps only.
- The graph kit and the resume smoke take `resumeApprovals` in place of `resumeMetadata.workflowApprovals`.
- The conformance checks take `headers` for every call, and `beforeResume` to answer a wait before the resume.
- `request_boundary_metadata_approvals` runs only when the checks resume a run, on a run of its own that waits at an approval. An engine of your own must list the approvals a waiting run waits for in its answer's `metadata.waitingApprovalIds`, or the gate is a warning.

<details><summary>Source</summary>

The request checks (`packages/workflow-local-provider/src/request-boundary.ts:61-203`); the refusal of `workflowApprovals` (`packages/workflow-local-provider/src/index.ts:488-498`, `packages/workflow-graph-provider/src/index.ts:399-403`) and of a `workflowResumes` entry that names an approval step (`packages/workflow-graph-provider/src/index.ts:404-409`, `packages/workflow-graph-provider/src/approvals.ts:118-174`); the approvals gate (`packages/workflow-runtime-adapter/src/metadata-approvals-gate.ts:34-139`); the approval call (`packages/workflow-graph-provider/src/index.ts:351-395`).

</details>

### runJson repairs a bad reply

*Changelog: Unreleased.* When a reply is not JSON or breaks the output schema, `runJson` does not throw at once: it continues the conversation with one [repair turn](../components/structured-output.md#repair-turns) that quotes the errors, which is one more model call. When the repaired reply fails too, it throws an `OmegaStructuredOutputError`. The message is the same as before, but the error's `name` is `OmegaStructuredOutputError`, so `String(error)` starts with `OmegaStructuredOutputError:` instead of `Error:`. Check the class instead of the text:

<!-- diff-of: examples/docs/help/hl3/upgrading/structured-repair/before.ts examples/docs/help/hl3/upgrading/structured-repair/after.ts -->

The old code's match fails, so the failure escapes it. The error is still an `Error`, and its `kind`, `errors`, `repairs`, `run` and `usage` say what was refused.

- To keep one model call per `runJson`, pass `maxRepairs: 0`.
- `OmegaStructuredRunResult` has a new required field, `repairs`. Code that builds one by hand, such as a test double, must set it; existing code can read the result as before.
- An agent with an output schema on `openai:` or `anthropic:` also sends the schema as the vendor's own structured-output format, and so do the other Chat Completions, models.dev and `vertex-anthropic:` routes `createProviderFromModel` builds, except a model the one-key gateway routes (Anthropic bearer-token mode keeps the prompt contract unless you pass `nativeStructuredOutput: true`; a vendor `400` or `422` that names it is resent without it); [Native structured output](../components/structured-output.md#native-structured-output) says when, and `nativeStructuredOutput: false` on the provider turns it off.

<details><summary>Source</summary>

The repair loop and the error: `packages/core/src/framework.ts:7836-7867`, `packages/core/src/structured-output-repair.ts:19-75`. The default of one repair turn: `packages/core/src/structured-output-repair.ts:8-9`.

</details>

### Approval grants cover only the approved arguments

*Changelog: 2026-10-05.* Approving a queued permission request, with `controller.approve(id)` or `omega permissions approve <id>`, creates a grant that covers later calls with the request's arguments only. A grant for "deploy 2.4.0" does not cover "deploy 2.4.1": that call queues a request of its own. To keep a grant covering every call to the tool, approve it with `argumentScope: "any"`, or `omega permissions approve <id> --any-arguments`:

<!-- diff-of: examples/docs/help/hl3/upgrading/grant-arguments/before.ts examples/docs/help/hl3/upgrading/grant-arguments/after.ts -->

Grants already in a store have no `argumentScope` and keep covering any arguments, so a store file written before the upgrade behaves as it did. To narrow such a grant, revoke it with `omega permissions revoke <grant-id>`: the next call queues a request, and approving that one creates an exact grant. [Which arguments a grant covers](../components/approvals-and-hitl-options.md#which-arguments-a-grant-covers) has every case, including a grant that approves the call with edited arguments.

A `PermissionStore` you wrote must keep every field of a grant, `argumentScope`, `arguments` and `approvedArguments` included: a grant read back without `argumentScope` covers any arguments.

<details><summary>Source</summary>

A new grant's scope is `any`, `keys` or `pattern` when the decision says so, otherwise `exact` (`packages/core/src/permissions.ts:1224`), coverage compares the arguments (`packages/core/src/permissions.ts:1916-1923`, `packages/core/src/permissions.ts:1521-1524`), and a grant without a scope covers any arguments (`packages/core/src/permissions.ts:1199-1203`).

</details>

### Subagent workers start from a minimal environment

*Changelog: 2026-10-02.* The CLI commands that start a subagent worker (`subagent run`, `delegated-work run`, `adapter-run`, `mailbox-run`, `dispatch-run` and `worker-pool`) do not pass your whole environment to it. The worker sees `PATH`, `HOME`, the temp-directory, locale and terminal variables, and any `--env KEY=value`. A worker that read an API key from your shell finds it unset. Pass each variable it needs with `--pass-env NAME`, once per variable, or pass everything again with `--inherit-env`:

```text title="Not run by CI: it starts your worker"
omega subagent run --command node --arg worker.mjs --task "Summarise the report" --pass-env OPENAI_API_KEY
```

Session redaction replaces each selected secret value with `[redacted]` in the saved session's task, output and error text. [Subagents](../orchestration/subagents.md#the-sandbox-and-your-environment) lists what counts as secret.

<details><summary>Source</summary>

The default environment and the two flags: `packages/cli/src/subagent-env-policy.ts:9-39`.

</details>

### toOpenTelemetryGenAIExport leaves out prompts and tool text

*Changelog: 2026-10-03.* `toOpenTelemetryGenAIExport` keeps only the event-data keys on `OTEL_SPAN_ATTRIBUTE_ALLOWLIST`, the closed list the OTLP sink already sends: counts, ids and labels. A memory query, a prompt, and a tool's arguments and result are omitted from the export; the mapped `gen_ai.*` and `omega.*` attributes keep their values. To keep every field as before, pass `eventDataAllowlist: "all"`:

<!-- diff-of: examples/docs/help/hl3/upgrading/trace-export-allowlist/before.ts examples/docs/help/hl3/upgrading/trace-export-allowlist/after.ts -->

With the old code, the export still has the `memory.recalled` event and its `count`, but not its `query`. `toOpenTelemetryGenAISpans` keeps every field unless you pass a list. `FutureAgiTraceExporter` has stopped posting this export: see [FutureAgiTraceExporter sends Future AGI's request](#futureagitraceexporter-sends-future-agis-request).

<details><summary>Source</summary>

The export's default is the allowlist: `packages/core/src/tracing.ts:311`; the spans' default is every field: `packages/core/src/otel-genai-spans.ts:46`.

</details>

### FutureAgiTraceExporter sends Future AGI's request

*Changelog: 2026-10-04.* `FutureAgiTraceExporter` sends the request Future AGI's collector accepts:

- the `X-Api-Key` and `X-Secret-Key` headers instead of `authorization: Bearer <apiKey>`;
- an OTLP `resourceSpans` body with `project_name` and `project_type` instead of the `toOpenTelemetryGenAIExport` object;
- structure, timing, names, token counts and ids by default; set `captureContent: true` (or `OMEGA_FI_CAPTURE_CONTENT=true`) to also include redacted prompts, answers and tool input and output.

Code that used it to post to another collector should post the earlier body itself:

<!-- diff-of: examples/docs/help/hl3/upgrading/futureagi-exporter/before.ts examples/docs/help/hl3/upgrading/futureagi-exporter/after.ts -->

With the old code, the collector receives `X-Api-Key: <token>` and no `authorization` header, so a collector that checks the bearer token answers 401, and `export` throws `Future AGI trace export failed: 401 …`. The new code sends the token and the body the earlier exporter sent, with its event data filtered as [toOpenTelemetryGenAIExport](#toopentelemetrygenaiexport-leaves-out-prompts-and-tool-text) does; pass `eventDataAllowlist: "all"` to keep every field.

To send to Future AGI, pass `secretKey` as well as `apiKey`. `endpoint` is optional: without it, the exporter posts to `FI_BASE_URL` (default `https://api.futureagi.com`) plus `/tracer/v1/traces`, and falls back to `FI_API_KEY` and `FI_SECRET_KEY` for keys you do not pass. An `endpoint` of your own does not receive those environment keys. [Future AGI tracing](../integrations/observability/futureagi.md#futureagitraceexporteroptions) lists the options.

<details><summary>Source</summary>

The headers and the environment keys: `packages/core/src/futureagi-exporter.ts:58-71`. The request body: `packages/core/src/futureagi-spans.ts:116-149`. The earlier body, still built by `toOpenTelemetryGenAIExport`: `packages/core/src/tracing.ts:296-312`.

</details>

### Runs trace to Future AGI when its keys are set

*Changelog: 2026-10-04; updated in v1.1.0 (1.2.0 on npm).* With `OMEGA_TRACE_EXPORT_MODE` unset, a process with both `FI_API_KEY` and `FI_SECRET_KEY` set sends every run's structural trace (span names, timings, models, token counts and ids) to Future AGI with no tracing code: `runAgent`, `createOmega`, `new OmegaRuntime` and the CLI attach the sink themselves. A process without both keys does not contact Future AGI. If you set those keys for another reason, such as Future AGI's evaluation SDK, and do not want traces sent, turn it off:

```text title="Not run by CI"
export OMEGA_FI_TRACING=off
```

**v1.1.0 / 1.2.0 upgrade note:** Future AGI trace content capture (`OMEGA_FI_CAPTURE_CONTENT` / `captureContent`) now defaults to **off (`false`)** rather than on. Teams upgrading from 1.0.1 that use Future AGI Observe evaluations or prompt/answer views must set `OMEGA_FI_CAPTURE_CONTENT=true` (or `captureContent: true`) to keep sending prompts, answers and tool payloads. [Future AGI tracing](../integrations/observability/futureagi.md#configuration) lists the variables, and its tests check that a run with `OMEGA_FI_TRACING=off` sends nothing.

<details><summary>Source</summary>

The runtime attaches the sink when the configuration allows it: `packages/core/src/runtime.ts:2382` and `packages/core/src/futureagi-tracing.ts:68-83`.

</details>

### Changed defaults

*Changelog: 2026-10-03, and Unreleased for the memory write gate, scope ids and A2A push authentication.*

| Change | What to do |
| --- | --- |
| A runtime given no `trace` keeps at most 100,000 events in memory; past that it drops the oldest whole traces | To keep every event, pass `trace: new InMemoryTraceSink()` with no `maxEvents` |
| Memory's keyword and BM25 search fold accents (`café` matches `cafe`) and keep words in every script; Chinese, Japanese and Thai text becomes overlapping character pairs. Results for text that is not ASCII rank differently | ASCII text is split as before. No option restores the old split; run your retrieval evals again |
| `omega gateway` resumes each conversation after a restart in the same directory | Pass `--new-session` to start fresh conversations for that run. With one allowed id, `--session <id>` picks another saved session for your DM |
| `omega gateway` sends the chat only a short headline when a turn fails | The bot's terminal shows the same headline and `Details withheld.`; provider error details appear in neither |
| `createBitemporalEnvelope` throws `MTEMP_INVALID_ENVELOPE` for a `coverage` other than `asserted` or `observed`, such as `untimed` read from JSON | Map the value before you create the envelope |
| Memory writes are screened by default. A record store's `put` throws `MemoryWriteBlockedError` on a detected secret pattern and masks detected personal data. The same screening applies to `omega memory put`, ingestion and the agent loop's memory writes | To store content as given, pass `writeGate: false` to the store, and also `memoryWriteGate: false` to the runtime or `writeGate: false` to an ingest when they write to it; pass `--no-write-gate` to `omega memory put` |
| `PgVectorMemoryStore` in `ann` mode reads only candidates: the `annLimit` nearest records, the `annLimit` sharing the most words with the query, and records `indexVectors()` has not indexed. BM25 and graph statistics come from those candidates | Run `indexVectors()` after writing, as before; raise `annLimit` for results closer to exact mode |
| `PgVectorMemoryStore` in `ann` mode runs its candidate read as `BEGIN; SET LOCAL ...; SELECT ...; COMMIT;`, with pgvector's scan settings for that transaction only | A custom `client` returns the value of the statement that selected rows: for a pool, the last result that has rows. A client that returns `COMMIT`'s result gets an error naming this. A search through a client whose session has a transaction open is refused before the read's `BEGIN`, with an error naming it, and that transaction stays open: give the store a pool, or a client with no transaction open. The custom client also answers the check sent before the read with its value. After a read that fails, the store sends `ROLLBACK;` through the client |
| A stored write-gate finding of a secret or personal data, under a record's `metadata.memoryGuard`, keeps only its kind and location (`detector`, `class`, `field`, `path`, and `start`, where its label begins in the stored text), with no `redactedPreview`, `span`, `message`, length or hash of the value, so `omega memory put --json` and `RunOutput.memoriesWritten` print nothing of a value. The write gate's `token-fingerprint` contradiction `subjectKey` is stored keyed (HMAC-SHA256 under the gate's own in-memory secret). `omega chat` prints one line when a turn's memory writes were masked, and its `--json` turn record carries `memoriesMasked` | Read `detector`, `class`, `field`, `path` and `start` where you read a stored `secret` or `pii` finding's `redactedPreview` or `span`; the gate's `screen` result still has both. Records stored before this release keep their old fields: `put` writes a new record and does not rewrite one, and no command rewrites them in place. To drop one, erase the record with `omega memory delete <memoryId> --verify` (in code, `verifiablyDeleteMemory(store, id)`) and write its content again: the erase also scrubs the record from the store's operation log, and its receipt says when a store cannot. A plain `omega memory delete <memoryId>` keeps the record, preview included, in the store's operation log, where a store keeps one, as the File store `omega memory` and `omega chat` use does. A store's `put` drops such fields from metadata you copy into a new record |
| A memory view in `exact` or `hierarchy` mode, and the managed gate, do not match two scopes by an equal `id` alone; the gate refuses a reference whose identity fields differ from the one bound to that id with `MMS_SCOPE_MISMATCH` | Give each tenant its own scope id |
| Under the `release` and `enterprise` policies, a handoff to a registered agent passes; a target the app does not register stops the run with `handoff.missing_agent`, not `policy.handoff_unresolved` | Register every agent a handoff names. A policy without `requireResolvedHandoffs` does not check targets |
| With `forgeSandbox`, tools the toolkit attaches from `forgedToolStore` run in the sandbox too, including ones forged in-process | A stored tool whose code defines no function is not attached; `sync_tools` lists it under `skipped` |
| With no `OMEGA_SEARCH_PROVIDER`, a Tavily, Exa, Firecrawl, You.com or Perplexity key alone selects that provider for `web_search`, where it used DuckDuckGo before; Parallel and Brave keys still come first. Queries go to that vendor, and a Perplexity search is a billed model call. The CLI follows `OMEGA_SEARCH_PROVIDER` as the library does; before, it ignored it and attached Parallel, then Brave, whenever their keys were set. A provider named there without its key, or an unknown name, gets DuckDuckGo even when a Parallel or Brave key is set | Set `OMEGA_SEARCH_PROVIDER=duckduckgo` to keep the keyless provider. To keep Parallel or Brave in the CLI, name it (`parallel` or `brave`) or unset `OMEGA_SEARCH_PROVIDER`. [Web search](../integrations/tools/web-search.md#how-the-provider-is-chosen) has the order |
| A runtime with a `speechProvider` transcribes consecutive inline audio parts of one media type as one recording: two voice notes side by side in one message become one transcript, and raw PCM whose media type names its rate goes out as one WAV file | To transcribe each audio part on its own, as before, pass `audioPartTranscription: "part"` to the runtime |
| Adjacent MP3 parts in one message, and WebM or Ogg continuation chunks of one stream, are one transcription instead of one request each; a part that opens its own WebM or Ogg stream still starts a new request | To transcribe each audio part on its own, as before, pass `audioPartTranscription: "part"` to the runtime |
| An A2A server's push config Create refuses with `-32602` an `authentication` without credentials, with a scheme that needs a server challenge such as Digest or a scheme that is not an HTTP token, or with control characters or characters beyond one byte; most such configs were stored and sent nothing, but a legacy `schemes` list with Bearer beside a value that is not a token, and Bearer with blank credentials, credentials ending in CR or LF, or credentials holding a tab or a C1 control character, were delivered before and are refused. Basic and other token schemes are delivered, and a legacy `schemes` list sends its first sendable entry, so `["Basic", "Bearer"]` sends Basic, where it sent Bearer before | Give `credentials` and a scheme sent with the first request, such as Bearer or Basic, and list the scheme you want first in `schemes`. Remove a trailing newline from `credentials`. The error message names the field to change |
| `createOmegaBufferedStreamingSpeechProvider` with `mimeType` `audio/mpeg`, `audio/webm` or `audio/ogg`, and no `utterance` or `minChunkBytes`, sends one request per stream (at most 24 MiB; MP3 in blocks of about 64 KiB as it arrives) instead of one per chunk, and a WebM or Ogg stream is sent when it ends | To send every chunk alone, as before, set `minChunkBytes: 1`; for live captions use `utterance` and commit |

<details><summary>Source</summary>

The trace bound: `packages/core/src/default-trace-sink.ts:57` and `packages/core/src/default-trace-sink.ts:271-309`. The split: `packages/memory/src/lexical/tokenize.ts:24-42`. The gateway sessions: `packages/cli/src/gateway/gateway-turn-policy.ts:24-41` and `packages/cli/src/gateway/gateway-sessions.ts:29-39`. The failed-turn reply: `packages/cli/src/gateway/gateway-turn-policy.ts:156-163`. The coverage check: `packages/memory/src/temporal/envelope.ts:86-87`. Handoff targets are resolved only under `requireResolvedHandoffs`: `packages/core/src/runtime.ts:1863-1870`. Stored tools under a forge sandbox: `packages/core/src/agent-toolkit-forge.ts:165-180` and `packages/core/src/agent-toolkit-forge.ts:206-258`. The audio parts: `packages/core/src/speech-audio-parts.ts:74-157`, read with the default at `packages/core/src/runtime.ts:2415`.

</details>

### Safer defaults: guardrails, skeptics, turn limits, shell confinement and flags

*Unreleased.* Each default below was safer to change than to keep. The option `exhaustion: "fail_closed"` keeps the old behaviour, and `strictGuardrails: false` runs the agent as before, still reporting each guardrail with no check `unenforced`. With `--confine-shell off`, shell commands run unconfined again. `omega web` still refuses a command that names `~/.ssh`, `~/.aws`, `~/.gnupg` or `~/.config/gcloud`, but a program the command starts can still read them. Only a confined shell (`--confine-shell auto` or `required`) keeps them out of reach, and only on macOS today. The other rows say what to change instead.

| Change | What to do |
| --- | --- |
| A `block` guardrail with no check (none attached by id, no `builtin`) refuses the run with `OmegaGuardrailUnenforcedError` before any model call; every guardrail with no check is reported `unenforced` | Attach a check by id, set `builtin`, or pass `strictGuardrails: false` |
| An answer still refuted after the repairs is returned with a `refuted` receipt, unless the verifier declares `kind: "executed"` | Pass `exhaustion: "fail_closed"` to fail the run instead |
| `maxTurns` must be a positive safe integer, or the runtime is not built (`RangeError`) | For no limit, leave `maxTurns` out and set `unboundedTurns: true` |
| `omega code-worker chat`, `repl` and `omega web` confine shell writes on macOS (Seatbelt) and Linux 5.13+ (Landlock) (`--confine-shell auto`) | Pass `--confine-shell off`, or set `OMEGA_SHELL_CONFINEMENT=off` |
| `omega code-worker chat` returns a refuted answer with its receipt instead of failing; by default each `repl` or `continue` turn is a saved interactive session, which still runs no skeptic | Pass `--no-adversarial-verify` to turn the skeptic off; no flag brings back the failed run |
| `omega run`, `omega release`, `omega worker --max-turns` and `agent-harness run --max-turns` exit 2 on an unknown flag or a bad turn limit, and read `--flag=value` | Correct the flag; nothing else needs a change |

<details><summary>Source</summary>

Under `--confine-shell off`, `omega web` refuses a command that names a home credential directory (`packages/cli/src/surface-shell-confinement.test.ts:152-166`), and a script that command starts still reads it (`packages/cli/src/surface-shell-confinement.test.ts:137-147`). On macOS the kernel denies that script's read under `auto` (the same case) and under `required` (`packages/cli/src/surface-shell-confinement.test.ts:170-179`); on Linux `auto` confines nothing (`packages/core/src/sandbox-shell-confinement.test.ts:88-98`).

</details>

### Handoffs that need approval

*Changelog: 2026-09-24.* `app.run` does not route a handoff whose policy sets `requireApproval: true`. It returns the source agent's result, with `metadata.handoffBlocked` naming the target. Route it yourself once someone approves:

<!-- diff-of: examples/docs/help/hl3/upgrading/handoff-approval/before.ts examples/docs/help/hl3/upgrading/handoff-approval/after.ts -->

With the old code, the run ends at triage and returns triage's reply; the security agent does not run. [Hand off between agents](../how-to/multi-agent/hand-off-between-agents.md) shows the same pattern with an operator's decision. Since 2026-10-05, `app.run` can also ask for you: pass an `approveHandoff` handler with `maxHandoffs`, and the handoff is routed when it approves ([Routes that need approval](../orchestration/handoffs-and-teams-protocols.md#routes-that-need-approval)).

### Stricter structured output

*Changelog: 2026-09-24.* Structured output checks `minimum`, `maximum`, `minLength`, `maxLength`, `minItems` and `maxItems`, so `runJson` throws on replies it used to accept. Handle the throw, for example by asking once more with the reason:

<!-- diff-of: examples/docs/help/hl3/upgrading/structured-bounds/before.ts examples/docs/help/hl3/upgrading/structured-bounds/after.ts -->

The old code's `runJson` call throws `Structured output failed validation: $.priority must be <= 3` when its reply breaks the bound and so does the reply to `runJson`'s own [repair turn](../components/structured-output.md#repair-turns). The new code also sends that reason in one more run, and the corrected reply is accepted. [Structured output](../components/structured-output.md) covers the check.

Tool input is checked against the same bounds: `createOmega` and `runAgent` turn the check on for the list of tools you pass, unless you set `validateToolInput: false`. A call whose arguments break a bound does not run the tool. It becomes a failed tool result, such as `Invalid input for set_priority: input.priority must be <= 3. Fix the arguments and call the tool again.`, which the model sees and can correct on its next turn.

<details><summary>Source</summary>

The tool input check and its message: `packages/core/src/tools.ts:631-665`. The bounds on numbers: `packages/core/src/tool-contract.ts:400-407`. `createOmega` turns the check on for a list of tools unless `validateToolInput` is `false`: `packages/core/src/framework.ts:5515-5527`.

</details>

### Forged and composed tools ask for approval

*Changelog: 2026-09-24.* With `createFullAccessAgentToolkit({ fullAccess: false })`, every `forge_tool` and `compose_tool` call goes to the app's `approveTool` handler, and with no handler it is refused. Code that let the agent add tools by itself gets a refused call and no new tool. Pass a handler that shows the call's code to a person:

<!-- diff-of: examples/docs/help/hl3/upgrading/forge-approval/before.ts examples/docs/help/hl3/upgrading/forge-approval/after.ts -->

The old code's `forge_tool` call fails with `Tool approval is required, but no approval handler is configured.`, and no tool is added. With the handler, the reviewer receives the call with its `code`. Once approved, the forged tool is added to `toolkit.registry`, and once declined, nothing is added.

This app does not see a tool added there: it was built from `toolkit.tools`, a copy, so a call to the forged tool fails with `Unknown tool: slugify`. Build the app with `tools: toolkit.registry`, or build the toolkit with `attachTo` set to the app's `ToolRegistry`, to offer and run forged tools from the next turn. To stop the agent adding tools at all, leave the two tools out with `enableForge: false` and `enableCompose: false`. The default, `fullAccess: true`, asks for no approval, as before ([The built-in toolkit](../integrations/tools/built-in-toolkit.md#choose-a-profile)). [Self-improvement](../production/self-improvement.md#the-tool-forge) covers the forge.

<details><summary>Source</summary>

In the `fullAccess: false` profile both tools carry an `always` approval policy: `packages/core/src/agent-toolkit.ts:107-110`, `packages/core/src/agent-toolkit.ts:144-160`, `packages/core/src/agent-toolkit.ts:260-262` and `packages/core/src/agent-toolkit.ts:255-264`. A call that needs approval is refused when the app has no handler: `packages/core/src/runtime.ts:11004-11020`. `toolkit.tools` reads the toolkit's registry each time: `packages/core/src/agent-toolkit.ts:90-102` and `packages/core/src/agent-toolkit.ts:279-284`. `createOmega` copies the list into a registry of its own when it is built: `packages/core/src/framework.ts:5515-5527`. `attachTo` also registers each later tool in the app's registry: `packages/core/src/agent-toolkit.ts:275-277` and `packages/core/src/agent-toolkit-forge.ts:314-342`.

</details>

### A tool needs an inputSchema

*Changelog: 2026-09-24.* An app refuses a tool object with no `inputSchema` object when it registers the tool, so `createOmega` throws. A tool written in the OpenAI style, with its schema under `parameters`, used to register and then fail inside the run with a `TypeError`. TypeScript accepts such an object only through a cast; JavaScript accepts it as it is. Rename the field, or define the tool with `tool()`:

<!-- diff-of: examples/docs/help/hl3/upgrading/tool-input-schema/before.ts examples/docs/help/hl3/upgrading/tool-input-schema/after.ts -->

The old code's `createOmega` call throws `Tool lookup_order has no inputSchema (did you mean inputSchema instead of parameters?)`, before any model call. With the field renamed, the tool runs.

A tool made with `tool()` does not throw here: with no `inputSchema` it gets a schema that takes no arguments and allows no others. So in JavaScript, `tool({ parameters })` registers a tool whose every argument is refused, with `Invalid input for lookup_order: input.id is not an allowed property.` Rename the field there too. [Tools](../components/tools-options.md#inputschema) shows the forms `inputSchema` takes.

<details><summary>Source</summary>

The check: `packages/core/src/tools.ts:523-545`. `createOmega` registers each tool it is given: `packages/core/src/framework.ts:5515-5527`. `tool()` fills in an empty object schema that allows no other properties: `packages/core/src/framework.ts:3416-3422` and `packages/core/src/framework.ts:5352-5358`.

</details>

### Command-line changes

*Changelog: 2026-10-11; the `omega learn loop` evaluation row: Unreleased; the `omega a2a` row: Unreleased.*

| Change | What to do |
| --- | --- |
| `omega gateway` refuses `--allow-all`, and `--session` when more than one user id is allowed | Name each user with `--allow`. Drop `--session`, or allow one id ([The Telegram bot keeps one session per sender](#the-telegram-bot-keeps-one-session-per-sender)) |
| `omega chat --backend gateway` refuses to start without `OMEGA_MODEL_BASE_URL` | Set it to your endpoint's base URL |
| `omega bench self-improvement-gate` exits 1 when the gate fails | Treat exit 1 as the gate's verdict in scripts |
| `omega learn cohort`, `omega learn export` and `omega learn loop` exit 2 for a missing `--dataset` file | Check the path; nothing is written |
| A Docker sandbox with `network: "egress"` is refused | Use `"none"` for no network or `"full"` for unrestricted; `"egress"` means an allow-list and only a `remote` sandbox enforces one |
| `omega init --sandbox remote` needs a known `--sandbox-provider` | Use `e2b` or `daytona`, or pick `local`, `auto`, `docker` or `none` |
| `omega update` has no default release server | See [Update a copy installed by install.sh](#update-a-copy-installed-by-installsh) |
| `omega learn loop` exits 2 without `--base-model`, `--candidate-model` and `--train-file`, and with a `--min-net-improvement` below 1. It does not promote a stand-in: it promotes only a candidate that passes more held-out rows than the base model | Train the candidate on the `--out` file of `omega learn export --holdout-out`, then pass the three flags, and `--outputs` to score recorded answers instead of calling both models. `--dry-run` shows the split and exits 1 ([Promote a trained candidate](../production/self-improvement-learning.md#promote-a-trained-candidate-omega-learn-loop)) |
| `omega learn loop` scores each answer by meaning, graded by the model in `--grader-model` or, with no flag, by `--base-model`. It exits 2 only when no grader can be built or when both `--grader-model` and `--overlap-scoring` are given. It used to score by the words an answer shares with the correction | Nothing, if `--base-model` can grade; name a separate `--grader-model <provider>:<model>` so the base model does not grade its own answers, or pass `--overlap-scoring` to keep the old scoring (it prints a warning and `evaluation.warning` says it is not a judgement of meaning) ([Promote a trained candidate](../production/self-improvement-learning.md#promote-a-trained-candidate-omega-learn-loop)) |
| `omega run`, every `omega release` subcommand and `omega memory list` exit 2 on a flag they do not read, and read `--flag=value` as `--flag value` for a flag that takes a value (a switch given a value, such as `--json=yes`, exits 2). Each `omega release` subcommand accepts only its own flags: a flag only another subcommand reads exits 2 too | Fix the flag. The message suggests the nearest flag when one is within two edits (three for a typed flag longer than eight characters); `--policy=release` and `--policy release` do the same. `omega release <subcommand> --help` lists the flags that subcommand accepts, and on its aliases too leaves out those whose input no command writes |
| In `omega run`, every `omega release` subcommand and `omega memory list`, a flag that takes a value exits 2 with `<command>: <flag> needs a value.` when it is given none: given last, followed by a token that starts with `--` (another flag, or `--`), or written `--flag=` with nothing after the `=`. An empty value, `--flag ""` or `--flag=`, is refused the same way. Given last, it used to be read as not given, so `omega release create --spec S --policy` recorded the release under `development`, and `omega memory list --workspace-id` listed every workspace; a value that starts with `--`, given as the next token, counts as a flag | Give the flag its value. Write a value that starts with `--` as `--flag=--value` |
| `omega memory list` with none of `--org-id`, `--workspace-id`, `--owner-id`, `--user-id`, `--agent-id` or `--session-id` prints `Listing records of ALL tenants (...)` as its first line, and its `--json` result carries `allTenants` (`true` there, `false` with a tenant flag) | A script that reads the text output skips that first line, or reads `--json`; pass a tenant flag to list one tenant's records |
| `omega init` writes no model key into `sandbox.secretEnv`, and a docker scaffold mounts the project's `.omega/workspace` at `/workspace` (`root` and `containerWorkspaceRoot`) | Name a tool's own credential in `secretEnv`; the model key stays with the runtime. Keep the files a docker sandbox works on in `.omega/workspace` |
| `omega run` resolves a relative sandbox `root` against the spec file's folder, not the shell's | Give an absolute `root` to keep one outside the spec's folder |
| `omega init --category` and the brief compiler's `category` option pick the template outright, and brief keywords match whole words | Pass `--category` for the template you want: a brief whose only keyword was inside another word ("locally", "report") compiles to another category |
| `omega a2a` exits 2 before any request for a flag given with its alias, such as `--card` with `--agent-card`, `--endpoint` with `--url` or `--config-id` with `--push-config-id`, and for `--card` beside `--card-file`; one of the two values used to be dropped | Give each flag in one spelling, and either a card URL or a card file. [A2A options](../integrations/protocols/a2a-options.md#where-the-agent-is-agentcardurl-agentcard-and-endpointurl) lists every alias |

Each refusal stops before it writes anything:

<!-- verified-by: examples/docs/help/hl3/upgrading/cli-refusals.test.ts -->
```bash
omega init --sandbox remote --sandbox-provider nope
omega learn cohort --dataset missing.json
omega gateway --platform telegram --allow-all
omega gateway --platform telegram --allow 111 --allow 222 --session mine
```

`omega init` exits 1 with a message that ends `Nothing was written.` Each `omega learn` command exits 2 with `error: cannot read dataset missing.json: file not found`. `omega gateway` exits 1 with `--allow-all is refused` before it starts the bot. With two allowed ids and `--session`, it exits 1 the same way, with a message that ends `Drop --session or allow exactly one id.`

<details><summary>Source</summary>

The gateway's refusals: `packages/cli/src/gateway/gateway-command.ts:50-85`. The chat gateway backend's refusal: `packages/cli/src/chat/backend-resolution.ts:117-119` and `packages/cli/src/chat/backend-resolution.ts:375-384`. The gate's exit code: `packages/cli/src/cli-main.ts:7161-7202`. The missing dataset: `packages/cli/src/learn-command.ts:74-77` and `packages/cli/src/learn-loop-command.ts:74-77`. The learn loop's evaluation flags: `packages/cli/src/learn-loop-command.ts:179-246`. The remote sandbox: `packages/cli/src/init-command.ts:992-1004`.

</details>

## Replace deprecated names

A deprecated name keeps working, so this can wait. Each has a replacement on [Deprecations](deprecations.md), and most are renames: `ComputedResultFidelityLedger.record` becomes `observe`, for example.

## Go back to an earlier commit

Check out the commit you noted and rebuild:

```text title="Not run by CI: it changes your checkout"
git checkout <that-commit>
pnpm install
pnpm build
```

To undo the last `omega update` instead, run `omega update rollback`. It goes back one update:

- In a source checkout it moves your branch back to the commit the update pulled from, with `git reset --keep`, so the branch keeps its upstream, and rebuilds `@omega/cli`. Run `pnpm install` and `pnpm build` after it, as after an update. It changes nothing and exits 1 when tracked files have local changes, when the branch has moved since the update, or when `omega update` has not moved this checkout.
- In a copy installed by `install.sh`, it checks that the kept copy's `omega --version` reports its own version, then swaps the kept copy back in. It exits 1, changing nothing, when no copy is kept.
- In a copy installed from a package registry, it shows the `npm i -g --prefix <prefix> <package>@<version>` command for the version `omega update` recorded before you updated with npm, and runs it only with `--yes` ([Roll back a registry install](#roll-back-a-registry-install)).

Untracked files in a checkout stay as they are, including the files git ignores. Rollback refuses only when one sits where it would write, such as a file the update deleted that you created again. It names each one, up to 20, and then says how many more there are.

It checks ignored files as well, because `git reset --keep` would write over them without asking, and marks each one `(ignored by git)`, since `git status` does not list them. Rollback does not move your files aside: move or delete what it names, then run it again.

If git cannot list the paths the reset would write, rollback shows git's error, changes nothing and exits 1. It does not reset without that check.

Running it again returns to the version you rolled back from, and `omega update` moves forward again.

An older build's `omega schema migration-plan` reports `blocked` for a spec stamped with a newer schema version than its own.

<details><summary>Source</summary>

`omega update rollback` picks its route from the install: `packages/cli/src/update/update-command.ts:624-638`, and runs it at `packages/cli/src/update/update-command.ts:674-740`. A checkout update records the commit it pulled from: `packages/cli/src/update/update-command.ts:331-344`. The checkout rollback refuses, moves the branch and rebuilds: `packages/cli/src/update/checkout-rollback.ts:118-149`. It finds what the reset would write over, ignored files included, on disk: `packages/cli/src/update/checkout-in-the-way.ts:53-140`. Any git failure while listing those paths is reported, not read as an empty list: `packages/cli/src/update/checkout-in-the-way.ts:24-43`. The kept copy is checked and swapped back: `packages/cli/src/update/bundle-rollback.ts:97-183`. `packages/cli/src/update/update-rollback.test.ts` runs `omega update` and `omega update rollback` end to end on local git repositories and on install.sh's layout, with no network. The `blocked` verdict for a newer version: `packages/core/src/schema-versioning.ts:52-56`.

</details>

## Next steps

<!-- cards -->
- [Changelog](../../../CHANGELOG.md): every change, by date.
- [Versioning](versioning.md): what is stable today, and what CI holds in place.
- [Get help](get-help.md): what to include when an upgrade goes wrong.
<!-- /cards -->
