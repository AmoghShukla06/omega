# Sandbox and safety
<!-- page: type=core-component status=ready evidence=ci applies-to=cli,chat -->

The sandbox and directory trust constrain what `omega chat` can touch. Read [Approvals and safety](approvals-and-safety.md) for permission modes, approval cards and remembered approvals. No approval can lift the sandbox's protected-path checks.

> **Self-hosted tracing:** For Omega or the Future AGI SDKs' default HTTP transport, set `FI_TRACES_URL` to your own collector's full traces URL, for example `http://localhost:4318/tracer/v1/traces` on the Compose host (not Django's port 8000), before or together with `FI_API_KEY` and `FI_SECRET_KEY`.
>
> Keep `FI_BASE_URL` as the Future AGI API address. With neither set, trace content and both keys go to Future AGI cloud.
>
> Compose publishes port 4318 only on loopback; containers and remote clients need a collector address they can reach.

<!-- glance -->
- **Commands:** `/sandbox`, `/permissions`, `/privacy` and `omega permissions trust-directory`
- **Evidence:** the transcript runs the built CLI with the keyless echo backend in CI
- **Run it:** `pnpm docs:snippets --only chat/ch1`
<!-- /glance -->

## When to use

- Before running chat in an unfamiliar repository, choose [directory trust](sandbox-and-safety-trust.md#directory-trust).
- To understand protected paths and shell confinement, inspect [the sandbox](#the-sandbox).
- For an unattended script, follow the [reduced-trust example](#smallest-working-example).

## When not to use

- To choose permission modes or answer an approval card, use [Approvals and safety](approvals-and-safety.md).
- To configure a runtime outside chat, use the [Sandbox component](../components/sandbox.md).

## Smallest working example

A script can select reduced trust without an interactive trust question. A launch flag can change a saved decision, but changing a saved `reduced` to `trusted` needs a terminal:

<!-- verified-by: examples/docs/chat/ch1/trust.test.ts -->
```bash
echo "/instructions" | omega chat --backend echo --json --trust-directory reduced
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/trust.ts timeout=90 -->
```text
$ omega chat --backend echo --json --trust-directory reduced    # then /instructions
  AGENTS.md withheld: not trusted
$ omega chat --backend echo --json --trust-directory trusted    # same directory, later, from a script
  omega chat: --trust-directory trusted: not recorded. <project> is recorded reduced, and changing that to trusted needs you at a terminal (stdin and stdout); run omega chat there and type /trust
  AGENTS.md withheld: not trusted
$ omega chat --backend echo --json --trust-directory trusted    # another directory
  AGENTS.md in the prompt
$ omega chat --backend echo --json --spend-max-usd 5
  exit 1: omega chat does not honor --spend-max-usd.
$ omega chat --backend echo --json --dangerously-allow-all-tools    # then /mode
  full-access: FULL ACCESS — everything auto-approved (use with care)
$ omega chat --backend echo --json    # then /privacy and /sandbox off
  telemetry=false  phoneHome=false  uploaded=false
  network checks: updateCheck (opt out: OMEGA_NO_UPDATE_CHECK=1); modelCatalogRefresh (opt out: OMEGA_OFFLINE=1 or OMEGA_MODELS_DEV_REFRESH=0); trajectDbAutodetect (opt out: OMEGA_TRAJECTDB_AUTODETECT=0 or OMEGA_OFFLINE=1)
  /sandbox off: applied=false, A running governed chat cannot weaken or disable its sandbox from inside chat.
```

The reduced directory kept its `AGENTS.md` out of the prompt. A later `--trust-directory trusted` from a script was refused, because changing a saved `reduced` to `trusted` needs you at a terminal; run there, it records the change and prints the receipt, `omega chat: --trust-directory trusted: recorded for <directory> (it was reduced) · receipt <n> at <time> in <log>`. A new directory marked trusted got the file. The same run shows the hard spend flags refused, full access as an explicit flag, no telemetry, and `/sandbox off` refused.

## Options

The [chat safety options](approvals-and-safety.md#options) list the trust flag, confinement variables, budgets and privacy controls alongside the permission modes they constrain.

## The sandbox

The file tools read and write inside the workspace only. Six programs are refused outright (`rm`, `sudo`, `shutdown`, `reboot`, `mkfs`, `dd`), and five paths are protected: `.git`, `.env`, `.ssh` and `.omega` in any folder of the workspace, and `secrets` at its root. In every mode the file tools refuse them, and so does a shell command that names one to read it. `.env` includes its variants, such as `.env.local` and `.env.production`, but not templates: a name that ends in `.example`, `.sample`, `.template` or `.dist`. The file tools, searches and diffs cover every variant. A shell command covers the usual ones (`local`, `dev`, `development`, `test`, `staging`, `prod`, `production`, `preview` and `ci`, each also with `.local` after it), because another word such as `.env.PORT` can be a filter for `jq`. A quoted pattern that starts with a protected name, such as `rg KEY -g '.env*'`, is refused too, unless the command leaves those files out; `.git*` is allowed. The home directory's credential stores are protected the same way: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, `~/.kube`, `~/.docker/config.json`, `~/.netrc`, `~/.git-credentials`, `~/.config/gh`, `~/.npmrc`, `~/.pypirc`, `~/.cargo/credentials`, `~/.cargo/credentials.toml`, `~/.azure`, `~/.terraform.d`, `~/.config/op` and `~/Library/Keychains`. Paths are checked after they resolve, so `cat .env` is refused while `.env.example` and `.gitignore` are not.

Some commands ask first, and run without a question under full access:

- one that only lists protected names, such as `find . -name '.env*'`
- one that creates or changes a variant, or a `.env` in a subfolder, such as `cp .env.example .env.local`, `touch .env.local` or `echo PORT=3000 >> .env.local`
- one that has a program load such a file, such as `node --env-file=.env.local app.js`, `source .env.local` or `docker build --secret id=env,src=.env.local .`: that program can read the file and may show its values

Name the file directly in these. A line that reaches it through a variable, a loop or `bash -c`, or with `install` or `rsync`, is refused. A commit message, the text of a pull request or the name of a test may mention such a file. The `.env` at the root of the workspace stays refused in all of these, apart from `docker build --secret`.

A session's turns and `!` commands share one `$TMPDIR`, deleted when the session ends. On macOS, shell commands run under Seatbelt kernel confinement; on Linux (kernel 5.13+ with Landlock LSM), shell commands run under Linux Landlock kernel write confinement. Network `off` and `allowlist` on Linux need an unprivileged network namespace; Landlock is not used for them because it filters TCP only (UDP would stay open), so where user namespaces are restricted those settings refuse every command instead. Kernel confinement keeps shell writes inside the workspace plus that private `$TMPDIR` (writes to `/tmp`, `/var/tmp`, and `$HOME` outside the workspace are denied). Set `OMEGA_SHELL_CONFINEMENT=required` to fail closed if kernel confinement is unavailable on Linux (recovery: enable the Landlock LSM in your kernel, use a Docker sandbox, or set `OMEGA_SHELL_CONFINEMENT=off`). Chat also accepts `--sandbox-network <full|allowlist|off>` (`OMEGA_SANDBOX_NETWORK`) and `--sandbox-egress-allowlist <hosts>` (`OMEGA_SANDBOX_EGRESS_ALLOWLIST`), and enterprise administrators can lock sandbox, mode, tool, hook, MCP, auth, and model policies via [Managed settings and permission profiles](managed-settings.md). With confinement on, `rm` moves from refused to asked every time, because a delete cannot leave the workspace. `/sandbox --json` reports the mechanism in force. A running session cannot switch its own sandbox off.

Code scripts use a separate sandbox with the network off. The launch line describes the local project sandbox's ability to enforce `network: "none"`, not whether a code script's sandbox passes its probe. For script diagnostics, see [Sandbox refusals](../reference/orchestration-script-sandbox.md#sandbox-refusals).

Chat's own shell commands run with full network. The project `omega init` writes, and the personal-agent templates, ask for a sandbox with no network, which a local sandbox cannot hold on some hosts: Ubuntu 24.04 by default, and Windows. There, they get a docker sandbox where Docker can hold it, and a local sandbox that stays refuses every shell command. Chat reports it in three places:

- `/sandbox --json` and `/permissions --json` carry `networkNone`: `enforceable`, `backend` (`local`, `docker` or `refused`), `reason`, Docker's answer and a one-line `fix`. `/sandbox` and `/permissions` print it as one line where it is not enforceable.
- A first launch prints one `Sandbox:` line, only where it matters: chat's own shell gets no mount namespace here, or this host cannot hold network "none" for a local sandbox and the workspace's `omega.agent.json` sets a sandbox with `network: "none"`, or a local one with `network: "egress"`. Line mode prints it before the setup guidance; the full-screen interface shows it as a system message before anything you typed runs. A first launch is a session with nothing to resume in a project whose setup has not completed. Otherwise it prints nothing about the sandbox.
- Chat's own shell: where the session runs `shell` and `terminal_exec` on this host and the host makes no Linux mount namespace (restricted user namespaces), the line says `the shell tool runs without filesystem isolation, so every command asks first`: protected paths are put back after a command, not made read-only before it, and home credential stores stay readable. Commands are then treated as in a reduced directory: no command runs unasked, even a low-risk one in a trusted directory, and `/approve` grants and saved rules ask again; the approval card offers only once or deny, and `/permissions` says every command asks. `omega doctor sandbox` shows the probe and fixes. Where the mount namespace works and only Landlock is missing (it needs `python3` and a kernel that has it), the line says `shell commands can change files outside the workspace, so every command asks first`: the credential stores stay hidden, but writes are not kept in the workspace.
- The line names the cause in a few words, `no user namespaces` where a kernel setting restricts them, then chat's shell clause, then `code scripts run in Docker` where it is true (see [when it applies here](../reference/cli/doctor.md#this-hosts-sandbox)), then what happens to the project's shell commands on this host: they run in Docker (a docker sandbox, and Docker answers), need Docker (a docker sandbox, and Docker does not answer), or are refused (a local sandbox; for network "none" where Docker answers, the line adds that a docker sandbox works here). For example, on Ubuntu 24.04 without Docker, in an `omega init` project:

<!-- verified-by: packages/cli/src/chat/sandbox-start-line.test.ts -->
```text
  Sandbox: restricted on this host (no user namespaces): the shell tool runs without filesystem isolation, so every command asks first; this project's shell commands are refused. Details: omega doctor sandbox
```

- `omega doctor sandbox` prints the detail: the probe's answer, the kernel setting, Docker's answer, what is affected, the workspace project's sandbox, whether chat's own shell gets its Linux mount namespace, each fix with what it gives up, and the line a launch here prints ([omega doctor](../reference/cli/doctor.md#this-hosts-sandbox)). On Linux the fixes name the `sudo sysctl -w` command where a kernel setting restricts user namespaces, or installing util-linux where `unshare` is missing, and Docker: install it, start it, turn off its `userns-remap`, or switch from a rootless daemon to a rootful one, whichever this host needs. Last comes `"network": "full"` in the spec. Omega does not pick a rootless daemon for the docker sandbox that replaces the local network-none one. This is a precaution: whether the daemon's user mapping lets the container write the owner-only root has not been measured.

On Linux the first of these runs the namespace probe and, where it fails, `docker version` and `docker info`, each once per process. On macOS it checks one file. A launch probes network "none" only when the project sets it, the mount namespace only when chat's shell runs here.

<details><summary>Source</summary>

The denied programs and protected paths: `packages/cli/src/chat/sandbox-policy.ts:19-76`. The launch line and the project check: `packages/cli/src/chat/sandbox-start-line.ts`; `omega doctor sandbox`: `packages/cli/src/doctor/sandbox-command.ts`. The network-"none" report and the earlier first-run note (`chatNetworkNoneNotice`, which only its test calls): `packages/cli/src/chat/sandbox-policy.ts:250-360` and, for the note without the kernel setting, `packages/cli/src/chat/sandbox-policy.ts:334-346`, with Docker's check, `userns-remap` and rootless included, at `packages/core/src/sandbox-network-host.ts:154-209` and the fix at `packages/core/src/sandbox-network-fix.ts:213-224`, and the launch check at `packages/cli/src/chat-command.ts:1795-1799` and, in the full-screen interface, at `packages/cli/src/chat/tui/live-controller.ts:10035-10040`. Confinement and `rm`: `packages/cli/src/chat/sandbox-policy.ts:393-410`; the platform check, `packages/core/src/sandbox-shell-confinement.ts:447-458`. `/sandbox off` is refused at `packages/cli/src/chat/config-surface.ts:909-918`, which `trust.test.ts` pins.

The wording of the earlier first-run note, which `chatNetworkNoneNotice` builds and a test calls, and a launch does not print. It names code scripts and, with Docker:

```text
  note: code scripts (orchestration scripts) run with the network off, and chat does not run one where it cannot turn the network off. This host cannot turn the network off for a local sandbox (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces), so a local sandbox that asks for network "none" refuses shell commands, and omega init writes a docker sandbox here (Docker 29.2.1). Chat's shell tool and ! commands, its web tools, MCP connectors and the model connection use this host's network.
```

Without Docker:

```text
  note: code scripts (orchestration scripts) run with the network off, and chat does not run one where it cannot turn the network off. This host cannot turn the network off for a local sandbox (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces), so shell commands of a local sandbox that asks for network "none", such as the omega init project's, are refused. Fix for that project: install Docker and use a docker sandbox with "network": "none" (omega init writes one where Docker answers), or opt in to full network with "network": "full" in the spec. Chat's shell tool and ! commands, its web tools, MCP connectors and the model connection use this host's network.
```

The `"network": "full"` opt-in applies to that project's shell commands, not to code scripts. The note omits host-wide kernel settings; the `networkNone` fields are in the first bullet above.

</details>

For directory trust rules and saved workspace entries, see [Directory trust for Omega Chat](sandbox-and-safety-trust.md).

## Spend and privacy

**Check-call cost:** The skeptic asks a model to review completion claims about executed work; it does not guarantee correctness. Local interactive chat with `flagship` organs (TTY, without `--json`) adds one model call for each answer sent to its skeptic. Repairs and continuations can add checks; skipped answers add no skeptic call. The answer is shown after the check decision. `--lean` removes the organs, skeptic calls and skeptic-triggered repairs; with a streaming provider and no other output check, it can show reply text as it arrives. Separate full-screen completion checks can still run and can add model calls. See [Answer display and check calls](index.md#answer-display-and-check-calls) for answer display and [check eligibility](approvals-and-safety.md#checking-work-before-it-finishes).

Budgets in chat warn, and they bind the work of a society route or task-tree team but not the lead's turn.

`--cost-budget-usd` and `--token-budget` print a warning when crossed.

A society checks them before each member call.

Past a budget, it starts no further member and returns its members' finished work with the budget named (`session token budget`).

`/cost` and `/usage` report spend so far, with society, task-tree, lane and delegated calls included.

See [Costs in the terminal chat](../production/cost-and-budgets.md#costs-in-the-terminal-chat).

The hard `--spend-*` flags are refused at launch with a pointer to `omega code-worker`, where they block calls before they are made.

The CLI sends anonymous product analytics and scrubbed crash reports by default, never in CI or test environments. It never asks: the first run prints a one-time notice that says how to turn it off. The transcript above was taken with telemetry off (`telemetry=false`). Studio and the agent server that `omega serve` starts have their own setting ([Telemetry reference](../reference/telemetry.md)); `omega telemetry off` turns both off. Turn it off any time with `omega telemetry off`, `OMEGA_TELEMETRY=0`, `DO_NOT_TRACK=1`, or `telemetry: false` in config; see [Telemetry and crash reporting](telemetry.md) for the exact allow-listed events, scrubbing rules, and self-hosting options. The CLI also makes three automatic network requests, each with an opt-out:

- an update check, at most once a day: `OMEGA_NO_UPDATE_CHECK=1` turns it off;
- a model list refresh in the full-screen interface, at most every 6 hours (models.dev and each connected provider's own model list; a key goes only to its own provider): `OMEGA_OFFLINE=1` turns it off;
- a local TrajectDB loopback health probe (`GET http://127.0.0.1:8090/health`, 300 ms timeout) when no TrajectDB URL is set: `OMEGA_TRAJECTDB_AUTODETECT=0` or `OMEGA_OFFLINE=1` turns it off.

With `FI_API_KEY` and `FI_SECRET_KEY` set, each chat turn's trace also goes to [Future AGI](../integrations/observability/futureagi.md); `OMEGA_FI_TRACING=off` stops it. `/privacy` lists what is stored on your machine and where, and says when traces go to Future AGI.

<details><summary>Source</summary>

The spend refusal: `packages/cli/src/chat/spend-cap-guard.ts:1-32` and `:74-83`, called at `packages/cli/src/chat-command.ts:553-565`. The network requests and their opt-outs: `packages/cli/src/chat/privacy-surface.ts:17-54`; the Future AGI line in `/privacy` (`packages/cli/src/chat/privacy-surface.ts:150-160`).

</details>

## How it behaves under failure

- **Nobody to ask in a reduced directory.** A command, network tool or forge tool stops the run, and refusals are listed ([Directory trust](sandbox-and-safety-trust.md#directory-trust)). For other approval failures, see [Approvals and safety](approvals-and-safety.md#how-it-behaves-under-failure).
- **A protected path** is refused by the sandbox in every mode, `full-access` included, and no approval can let it through. A search or a `/review` over the project leaves it out and says so. A line that is too long or nested too deeply to check to its end is the exception. Its card says that deny rules and protected paths were not applied, and a yes runs that line once. Omega refuses it when nobody can answer, when a managed policy is set, and when the permission profile has a deny rule for commands.
- **A tampered rules file or trust log** fails keyed verification and is not honored. The next save moves it aside to `*.corrupt-<time>` rather than deleting it.
- **A full-screen card left open** waits for you, however long it takes. An unattended run sets an auto-deny timeout with `OMEGA_TUI_APPROVAL_TIMEOUT_MS`, and a card that times out denies.

<details><summary>Source</summary>

Headless decisions: `packages/cli/src/chat/reduced-run-stop.ts:113-133` and `:267-276`. Policy refusals before a prompt: `packages/cli/src/chat/approval-gate.ts:1161-1169`. Fail-closed stores: `packages/cli/src/chat/approval-rules.ts:20-25` and `packages/cli/src/chat/directory-trust.ts:21-31`. The unattended auto-deny: `packages/cli/src/chat/tui/components/ApprovalOverlay.tsx:130-183`.

</details>

## Limits

> [!WARNING]
> **Limits.**
>
> - A card is approve or deny: you cannot edit the command or the change before it runs.
>
> - On Linux, Landlock confines shell writes (not the network) without confining arbitrary reads unless a Linux mount namespace is active; on hosts without Landlock or Seatbelt, only path and command-line checks apply and `rm` is refused outright.
>
> - Shell lines are rated by patterns, so a line that matches none, such as `npm test`, counts as low risk and runs in every mode except `plan`.
>
> - Past a budget in chat (`--cost-budget-usd`, `--token-budget`), no further society member starts (a running member finishes) and the budget does not stop the lead’s turn; a `delegate_to_society` call, `plan_task_tree` and `wide_research` are counted but not stopped by them.
>
> - In line mode, a trust log that fails verification withholds session approvals and saved rules without printing why.
>
> - Built-in team members and the `researcher` get read-only tools, so the gate does not ask about their calls. A `coder` background lane works in its own Git worktree, and you review any changes before merging. If the lane finishes with no changes, chat releases the worktree if Git permits it, and there is no diff to review.
>
<details><summary>Source</summary>

Linux confinement: `packages/core/src/sandbox-shell-confinement.ts:447-458` and `packages/cli/src/chat/sandbox-policy.ts:393-410`. Lines that match no pattern, `npm test` among them: `packages/cli/src/chat/approval-gate.ts:1034-1039`. The silent line-mode case is stated at `packages/cli/src/chat/directory-trust.ts:415-421`. Read-only members: `packages/cli/src/chat/delegate-society-wiring.ts:1-12`; coder worktrees and merge review: `packages/cli/src/chat/background-worktrees.ts:103-148` and `packages/cli/src/chat/background-merge-review.ts:13-34`.

</details>

## Related

<!-- cards cols=3 -->
- [Approvals and safety](approvals-and-safety.md): permission modes, approval cards and remembered approvals.
- [Sandbox](../components/sandbox.md): configure the runtime's file and command boundary.
- [Security](../production/security.md): runtime guardrails and their limits.
<!-- /cards -->

## Next steps

<!-- cards cols=3 -->
- [A release, end to end](approvals-and-safety.md#a-release-end-to-end): approvals and the sandbox in one session.
- [The terminal agent](index.md): routes, teams and the task tree.
- [Sessions and context](sessions-and-context.md): what reaches the model on each turn.
<!-- /cards -->
