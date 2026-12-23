# Directory trust for Omega Chat
<!-- page: type=reference status=ready applies-to=cli,chat -->

This page holds the directory trust rules for [Sandbox and safety](sandbox-and-safety.md).

## Directory trust

When the full-screen interface opens in a directory with no saved decision, it asks whether you trust it, before setup, before your first message and before it reads the directory's instruction files, agents, skills or project settings. It names the two risks: a README, `CLAUDE.md` or source file can carry instructions aimed at the model, and trust follows the git repository, which can reach above the folder you opened.

The card has two rows: **trust this directory** and **run reduced**. Press `p` to show or hide a preview of what would load. The preview lists, by name only, the instruction files, `.omega/agents` files, stored skill files and project setup fields that trust would load, with any control characters in a name escaped; it shows none of their text, runs nothing and decides nothing. A launch with no terminal, or in CI (`CI` set), shows no card: the directory stays undecided, which runs reduced.

The card also lists what the folder brings, grouped and counted: its instruction files, skills, MCP servers, hooks, approval settings and tools, by name, such as `instruction files (2): AGENTS.md, CLAUDE.md` and `skills (1): deploy-check`. When the folder has a `.omega/models.json`, `models and providers` comes first, with each provider's address and the variables it sends; trusting confirms the providers the card shows in full ([what a project may set](../reference/configuration.md#what-a-project-may-set)). Each line wraps at the card's width, and a character that cannot be seen is written as a code such as `\u200b`. At 60 columns or fewer the empty groups are left out and each group keeps to one row. On a short screen the list is cut, and its last row says how many rows it left out and names `omega permissions trust-directory status`. It shows no file contents and no env values. `/trust` shows the same list, and so does the question of `omega permissions trust-directory trusted`. `omega permissions trust-directory status` prints the directory's decision, the log it is recorded in and the list, without asking anything ([trust-directory status](../reference/cli/permissions.md#trust-directory-status)).

A directory with no decision runs reduced, so the card opens on **run reduced**: one Enter keeps the session reduced, and ↑ then Enter trusts the directory for this session. Either answer is for this session only and is not saved, so the next launch asks again. It opens there when the trust log fails verification too.

To save the answer, press Space to tick **remember** before Enter: the choice is recorded with a receipt under `~/.omega/directory-trust/`, outside the repository, and later launches here do not ask.

Esc or Ctrl-C decides later: this session runs reduced and the answer is not saved, so the next launch asks again.

Typing at the card does not answer it: it moves the highlight to **run reduced** and turns remember off for as long as the card is up.

Once you have typed, Enter is paused, and the card and the row under it say so. Press an arrow key or Tab to unlock it without moving the highlight. Enter then answers with remember off.

Your text is kept for your next message: it shows under the card, where Backspace and Delete edit it. After you answer the card, it waits in the composer until you press Enter to send it.

Choosing **reduced** withholds nine things in that directory, and a directory with no decision withholds the same nine: only **trust** gives them back. Risky shell commands and deletes ask in every directory either way.

| What reduced withholds | In that directory |
| --- | --- |
| Remembered approvals | Session approvals and saved rules go back to asking. |
| Low-risk commands that run on their own | Every shell command asks, however low its line is rated. |
| The `/browser auto` waiver | Read-only browser steps ask. |
| Network tools that run unasked | Any other tool that declares `openWorld` or a network permission asks, such as `web_search`, `web_fetch` and MCP tools. |
| Stores for forged tools inside the workspace | With `--forge-tools`, `forge_tool` is available, but `improve_tool` needs a store. Chat withholds stores inside a reduced workspace. Forge controls and forged tools ask except in full-access mode. `omega code-worker` started there builds no forge. |
| Consent to orchestrate | A task tree or a `delegate_to_society` delegation the model starts asks every time. Asking for one by name, a multi-agent route and team replies do not count as consent in the full-screen interface, and the card offers no "this session". |
| Repository instruction files | `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules` and the rest, their `@` imports, and the rules in `.omega/rules/` and `.cursor/rules/` stay out of the prompt unopened, and `/instructions` names each one with none of its text. While they are out, the session says so in one line, such as `AGENTS.md not loaded (directory not trusted) · /trust`. |
| Workspace agents | AgentSpec files under `.omega/agents` do not join the roster. |
| Project setup | The `setup` block of the project file `.omega/chat.config.json` (`setup.projectInstructions`, `setup.sandboxRoots`, `setup.commands`, `setup.completedAt` and the rest) is not used; yours in `~/.omega/config.json` is. A config warning names the fields without their values, and `/instructions` lists the project's setup text as withheld, with no characters of it. |

Until you trust a directory, Omega does not upgrade the files its `.omega/` folder came with: `chat.config.json` gets no version stamp, an early `.gitignore` that git tracks is not repaired, and a clear-text memory file from an older release is not encrypted. Chat does not use that memory: its memory commands and the model's memory tools answer that the file is held until you trust the directory, and how to do that. A command you point at the file, such as `omega run --memory-store`, `omega memory` or a one-shot `omega chat --memory-store`, reads it and saves nothing new in it. Each says so in one line. Once you trust the directory, Omega backs the memory file up and encrypts it with a key that stays on this machine.

A memory file that git tracks stays in clear text in a trusted directory too, because nobody else who pulls it could read it encrypted. Chat and the commands read it and save nothing new in it. To save in it too, either run `omega memory list --store <file>` once with `OMEGA_MEMORY_FILE_ENCRYPTION=true`, or take it out of git first with `git rm --cached`. Omega looks for the repository's `.git` above the file, so a file tracked only by a repository whose git folder is elsewhere (`--git-dir` with `--work-tree`) counts as untracked. A session you run in an untrusted directory still writes its own files there: its record under `.omega/chat-sessions.v2/`, and a memory file that is already encrypted.

A session that starts in a reduced directory says so in one line, which names the command that trusts it. Line mode and `omega web` and `omega code-worker` write it to stderr, and the full-screen interface shows it as a message:

| Where | The line (*directory* is the one trust is keyed to) |
| --- | --- |
| `omega chat`, with someone to answer | omega chat: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, unless you chose full access. To trust it, run `omega permissions trust-directory trusted` in *directory*. |
| `omega chat`, with nobody to answer | omega chat: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, and nobody here can answer, so the run stops at the first one. To trust it, run `omega permissions trust-directory trusted` in *directory*. |
| `omega chat --dangerously-allow-all-tools` | omega chat: this directory is running REDUCED (directory trust), but full access approves every call, commands and network tools included. To trust it, run `omega permissions trust-directory trusted` in *directory*. |
| `omega web` | omega web: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, and nobody here can answer, so they are refused. To trust it, run `omega permissions trust-directory trusted` in *directory*. |
| `omega code-worker` | omega code-worker: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, and nobody here can answer, so the run stops at the first one; the tool forge is off, since a forged tool can read files and reach the network. To trust it, run `omega permissions trust-directory trusted` in *directory*. The clause about the forge is there only when it would otherwise be built, without `--minimal` or `--no-forge-tools`. |

A run that nobody can answer stops at its first command, network tool or forge tool, before that call runs. It does not wait for an answer, and its record shows the stop, which names `omega permissions trust-directory trusted`:

| Run | What the stop does |
| --- | --- |
| Line mode with no terminal (a pipe, or `--json` into a file), a prompt given as an argument, or a script on stdin while stdout is a terminal | Prints the stop, as a record whose `stopped` names the tool with `--json`, reads no further input and exits 1. A slash command whose own run stops, such as `/delegate` or `/plan`, ends the session the same way |
| A background lane of such a session | The lane settles `failed`, with the stop as its error |
| `omega code-worker` | The run fails |
| Any of them | The trace ends in `run.failed` with the class `ReducedDirectoryRunStopped` and the code `OMEGA_REDUCED_DIRECTORY_STOPPED`, not in `run.finished` |

Full access approves instead of stopping. `omega web` refuses the call rather than stopping, because a person is at the page, and its conversation goes on.

The stop is checked before plan mode's gate, so in `/mode plan` a command, network tool or forge tool still stops such a run, even one plan mode allows: `web_fetch`, `web_fetch_many` or any tool that declares `readOnly: true`.

Every other call the gate refuses in such a run is a refusal, not a stop: a `file_write` with no confirmation handler, a `file_delete`, an orchestration card, or a call plan mode refuses. The call does not run, the model reads the reason, and the run goes on. Except in a background lane, its record names each refusal, so it does not read as a plain success:

| Run | Where the refusals are named |
| --- | --- |
| Line mode | With `--json`, the turn's record lists each one in `refused`: the tool, its call id and the reason. A slash command whose run refused a call, such as `/delegate`, prints a record of its own after it. Text mode prints `refused, and did not run:` and the tools after the reply, or after the notice of an interrupted turn, and the line that ends the session names them too. Chat exits 0 |
| `omega code-worker` | Its run record lists each one in `refused`, in any directory, since nobody can answer it anywhere, and its status is `completed_with_refusals` instead of `succeeded`. Its text output names them. It exits 0 |
| A background lane | Not named: the lane settles `done`, and each refusal is in its tool result |

To trust a directory you ran reduced, run `omega permissions trust-directory trusted` in it yourself, at a terminal. It names the two risks and asks you to confirm. `omega permissions trust-directory reduced` takes the trust back. Either one replaces the recorded decision, and a running session reads it on its next tool call. The launch flag `--trust-directory trusted` asks nothing, so a provider in the folder's `.omega/models.json` that sends an environment variable stays out of use until you confirm it with this command or with `/trust`.

The command refuses to run under an Omega tool call, whichever decision you ask for, and a `script` pseudo-terminal does not get around that. It counts as one when any of these holds:

| Signal | Where it comes from |
| --- | --- |
| `OMEGA_TOOL_CALL` is set | The local tool sandboxes of `omega chat` (its lanes and its forge included), `omega web` and `omega code-worker` set it on every command they run. The refusal prints the value only when it is one of theirs |
| A process above it, pid 1 included, is Omega or a process sandbox | `omega`, or Node, `tsx` or `bun` running the CLI's entry file or its launcher; `bwrap`, `firejail` or `nsjail`. The refusal names the process by pid and the base names of its program and script, not its arguments. It reads only the program and the script: a renamed copy of Omega, or an interpreter option it does not know followed by a value that is not a number, hides it |
| Its own process cannot be read | It cannot rule out a tool call. If a process above it cannot be read, only the processes below that one are checked. On Windows no process is read, and only `OMEGA_TOOL_CALL` is checked |

This stops a model-initiated or accidental change. It is not a security boundary: code that a trusted session runs already has your shell rights, so it can double-fork away from Omega, unset the variable or edit the trust files. The trust log is hash-chained and keyed, so an edit made without the key is detected and every directory then runs reduced. The key is a file your account can read, so the log is tamper-evident, not tamper-proof. `omega permissions trust-directory --help` says the same.

If the trust log fails verification, every directory runs reduced. The command then says so and asks first, whichever you record, since it moves the log aside and starts a new one, which drops every directory's decision.

`/trust` opens the card again and shows what is in force; Esc there changes nothing.

It opens on **run reduced** whenever the session runs reduced or the directory is saved reduced. This includes a directory with no decision, Esc on the launch card, Enter on **run reduced**, or a trust log that fails verification. Thus a second Enter after `/trust` keeps the session reduced; ↑ then Enter trusts it for this session.

A choice applies from your next message, in the session that made it. A decision recorded elsewhere, by another session or `omega permissions trust-directory`, applies to a running session's instruction files and project setup text from its next message.

`/trust reset` forgets a saved **trust** for this directory, so the next launch asks again; the running session keeps what it has. Your answers about the providers in its `.omega/models.json` are forgotten too.

It keeps a saved **reduced** and says why: an older Omega build sharing your Omega home reads a directory with no decision as trusted, so forgetting it would hand that build its saved approvals and instruction files.

`/trust` changes it.

Line mode at a terminal asks the same question before it reads the directory, on one line: `trust` trusts it and `d` runs it reduced, both saved with a receipt, `p` prints the preview and asks again, and Enter, end of input or Ctrl-C leaves it undecided. Line mode with no terminal, in CI, with `--json` or with a prompt given as an argument does not ask: without a recorded decision the directory runs reduced. A script that runs the chat in a repository you trust passes `--trust-directory trusted`, which records the decision without a terminal for a directory with none; under an Omega tool call (the `OMEGA_TOOL_CALL` marker, or an Omega process above the launch) it is refused, and after `--` it is prompt text, not an answer. `--trust-directory reduced` records the other answer:

See the [smallest working example](sandbox-and-safety.md#smallest-working-example) for the transcript.

<details><summary>Source</summary>

The threat model and the policies that hold in every posture: `packages/cli/src/chat/directory-trust.ts:854-866`. Every command asks in a reduced directory: `packages/cli/src/chat/approval-gate.ts:1205-1253`. The session line: `reducedTrustSessionNotice` and the clause for each outcome, `packages/cli/src/chat/unattended-trust-gate.ts:186-222`. The stop: `ReducedDirectoryRunStopped`, `packages/cli/src/chat/reduced-run-stop.ts:39-60`, made by `reducedRunStopFor` and thrown by `stopReducedCallsNobodyCanAnswer` (`:113-133`) for the calls `reducedRoutedCallKind` names (`:76-84`); who can answer line mode, `chatNobodyCanAnswer` (`:141-147`); line mode prints it and exits 1 at `packages/cli/src/chat-command.ts:3166` and `packages/cli/src/chat-command.ts:3228`, and after a slash command whose run stopped at `packages/cli/src/chat-command.ts:2209`, which `dispatchHoldingReducedRunStop` (`packages/cli/src/chat/reduced-run-stop.ts:242-251`) feeds; a lane records it at `packages/cli/src/chat/background-runtime.ts:1110`, and a lane that runs on the chat's own runtime keeps its stop to itself (`packages/cli/src/chat/reduced-run-stop.ts:159-212`). The stop wraps the gate, so it comes before plan mode's refusal at `packages/cli/src/chat/approval-gate.ts:714-721`; what plan mode lets run, `planModeRefuses`, `packages/cli/src/chat/approval-gate.ts:561-572`. A refusal is listed by `recordReducedRunRefusal`, `packages/cli/src/chat/reduced-run-stop.ts:267-276`, into the turn's record at `packages/cli/src/chat-command.ts:3475` (an interrupted turn's at `packages/cli/src/chat-command.ts:3077`), or a record of its own (`reportReducedRunRefusals`, `packages/cli/src/chat/reduced-run-stop.ts:302-312`); `omega code-worker` reads its refusals from its trace, `packages/cli/src/code-worker-chat-run-receipt.ts:370-379`. The command that changes a recorded decision: `trustDirectoryCommand`, `packages/cli/src/chat/directory-trust-command.ts:103-195`; what counts as a tool call, and how the refusal names the process (`ancestorLabel`), `packages/cli/src/chat/tool-call-ancestry.ts:94-148`; the marker the chat's sandbox sets, `packages/cli/src/chat/sandbox-policy.ts:233`. What reduced withholds: `directoryTrustAllowsRelaxations`, `packages/cli/src/chat/directory-trust.ts:421-434`, which only a verified `trusted` decision passes, so a directory that resolves with no decision (`:354`) is reduced, the browser waiver at `packages/cli/src/chat/approval-gate.ts:754-763`, the tools that declare `openWorld` or a network permission, `packages/cli/src/chat/approval-gate.ts:2747-2749` and `packages/cli/src/chat/approval-gate.ts:2693-2707`, the instruction files, `packages/cli/src/chat/project-instructions.ts:49-55` and `packages/cli/src/instruction-files.ts:262-263`, the consent to orchestrate, `packages/cli/src/chat/approval-gate.ts:478-485`, the workspace agents, `packages/cli/src/chat/workspace-subagents.ts:121`, the project setup text, `TRUST_GATED_PROJECT_SETUP_FIELDS` and `withholdTrustGatedProjectSetup`, `packages/cli/src/chat/config.ts:197-209`, `packages/cli/src/chat/config.ts:698-705` and `packages/cli/src/chat/config.ts:1283-1338`, with its `/instructions` receipt at `packages/cli/src/chat/project-instructions.ts:145-156`, and `omega code-worker`'s forge, `packages/cli/src/code-worker-chat-runtime.ts:1714-1718`. `--trust-directory` re-decides a saved decision, refuses to widen `reduced` without a terminal and refuses `trusted` under an Omega tool call: `applyDirectoryTrustArgv`, `packages/cli/src/chat/directory-trust-argv.ts:155-221`, applied by line mode before it reads the directory, with its trust card, at `packages/cli/src/chat-command.ts:669-737`; the card is `runLineModeTrustCard`, `packages/cli/src/chat/directory-trust-line-card.ts:48-89`, and the preview `directoryTrustPreview`, `packages/cli/src/chat/directory-trust-preview.ts:18-34`. The full-screen interface starts its controller once the launch card is answered: `packages/cli/src/chat/tui/App.tsx:1947-1948`. The card's keys: `trustPromptAction`, `packages/cli/src/chat/tui/components/TrustPrompt.tsx:192-224`; the option it opens on, `trustCardOpensOn`, `:157-160`. A choice without remember is held for the session and saved nowhere, and Esc holds nothing: `holdDirectoryTrustForSession`, `packages/cli/src/chat/directory-trust.ts:756-766`. `/trust reset` is `forgetDirectoryTrustDecision`, `packages/cli/src/chat/directory-trust.ts:793-837`.

</details>
