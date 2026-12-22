# Inspect a Studio thread
<!-- page: type=reference status=ready applies-to=web -->

In Studio, choose the entry and open its thread from **Conversations**, rather than **Chat**. Select the turn whose answer or agent ask you want to inspect.

## Open or download a file an agent sent

Under the turn's answer text, look for the file name, decoded size (for example, **17 bytes**), and `Sent by <agent> in this turn`. Selecting the step that produced the file shows the same file row without the sender line.

- **Open** opens supported types in a new tab: plain text, CSV, Markdown and JSON as plain text; supported images, PDF, audio and video as media. Use **Download** to save the file; HTML and SVG are download only. A file supplied as a `data:` URL has no open action. Return the file as a content part with `type: "file"`, `filename`, `mimeType` and base64 `data` instead.
- **⋯ → Copy answer** copies a text summary such as `File: report.txt (17 bytes)`. **⋯ → Export turn** downloads the full turn JSON. If the file row is missing, check `output` (or `output.content`) in that export. Studio Chat shows the content parts as JSON rather than file rows.
- On a turn a channel started, a file the serve would hold back shows `Not sent to the chat: ...` in place of `Sent by <agent> in this turn`: `too large (21.0 MB; the limit is 20 MB). Ask Desk for a smaller copy, or download it here.`, `too many files (the limit is 10 in one reply). Ask Desk for the rest in another message.` or `over the 25 MB limit for one reply. Ask Desk to send it in a separate message.` **Download** stays on the row. Studio derives this from the same caps the serve applies before it sends (10 files, 20 MiB each, 25 MiB in all); it does not report a Slack-side upload failure.
- The run does not record the Slack channel or thread the file went to. Verify delivery in Slack, not from the sender line or the export. See [Slack file replies](slack-channel.md#sending-files) for upload failures.

## See who started a Slack turn

A turn that came from Slack reads `Started by Slack user <Slack user id>`, for example `Started by Slack user ULOOPADA`, in the turn view and in the input step's **Why**. The id is the Slack event's user id; Studio looks up no display name. The run records it as `metadata.channelStartedBy` (`{ channel, userId }`), and Studio keeps it only when the serve's own channel client started the run. The caller-metadata line leaves out the admission stamp, so a Slack turn does not show `Metadata (sent by the caller)`. If the turn fails, the failure card is followed by `Sent from a channel. Retrying here answers in Studio only; to answer in the channel, send the message again there.` See [Slack channel defaults and limits](slack-channel.md#defaults-and-limits) for the reply Slack gets.

## See which agent a turn asked

Look under the turn's steps group for an **Asks** row for each recorded ask. It shows the status, asked agent, call ID, and the question and answer when recorded. **Answered by Reviewer · ask-1** means an answer came back (the part after the dot is the call ID); use **Open Reviewer's run** when the link is present.

**Asked Reviewer · waiting (2 min limit)** means the ask is in progress; the row names the agent, not its id. Check the row again when the turn finishes. The thread's **Asks** rows only read: a row that says **Stopped waiting · answer can be collected later** has no **Collect** button here. To collect that answer, open the same thread in **Chat** and [select **Collect** on the row](../reference/ask-agent-tools.md#collect-a-stopped-ask-in-studio-chat). For **No answer from Reviewer** or a missing row, check the [ask setup and outcomes](../how-to/multi-agent/agents-asking-agents.md#follow-an-ask-in-a-studio-thread). Steers sent from Studio or `omega runs steer` appear durably under the turn or ask row across reloads with their final status (never storing message text). `omega chat` background lanes run inside the CLI process and are not Studio runs, so their `/continue-task` receipts stay in [terminal Chat](../chat/background-tasks.md#continue-a-background-lane) (`/task <id>`).

## See an agent's tool calls on the map

The graph declares an agent as one card, so the map draws the tools its step called in the turn shown under that card, in a **Tool calls** lane joined to it by a dashed line. Each tool shows once, with **×N** when called more than once, its state (**Done**, **Failed**, **Waiting for you** or **Refused**) and its time. Select a tool to open the step's calls, with each call's arguments and result.

The lane shows only while a turn is shown, and only on an agent that ran by the step selected; a step reused from the run a fork came from shows no lane. The graph outline reads the same calls after the agent's status, for example `assist, agent, Done, called write_file (Done)`.

## Stop or resume from the thread header

With `omega serve`, click **Stop** in the thread header on desktop or mobile. `Stop or resume <project>` offers **Stop new work** and **Emergency stop** while the deployment runs, and **Resume deployment** while it is stopped; after **Stop new work** it also keeps **Emergency stop**. When `omega serve` runs for a project, the sheet is `Stop or resume this server` and its buttons read **Stop this server**, **Emergency stop this server** and **Resume this server**: they act on that serve process, not on the project's local deployments. The **Deploy** dialog keeps its own stop and resume, without an emergency stop. This **Stop** button is absent under `omega dev`.

Use [Stop new work or cancel running work](deployment-operations.md#stop-new-work-or-cancel-running-work) for the confirmations, stopped notices, **Resume deployment**, and recovery if Studio cannot confirm the action.

## Related

- [Studio browser package](../reference/packages/studio-ui.md) and [Studio server package](../reference/packages/studio.md): entry points and exports.
- [Deploy a project from Studio](studio-deploy.md).
- [Test a deployed Slack entry without Slack](../integrations/channels/end-to-end.md#test-a-deployed-slack-entry-without-slack).
