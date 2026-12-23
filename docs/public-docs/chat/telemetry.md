# Telemetry and crash reporting
<!-- page: type=reference status=ready applies-to=cli,chat -->

The Omega CLI and TUI send anonymous product usage analytics and crash reports without the text of the error to help find broken releases, diagnose terminal crashes, and guide product quality. Telemetry is **on by default** and never asks you a question. It is anonymous: it never sends prompts, file contents, paths, command arguments, or keys. Turn it off any time with `omega telemetry off` or `OMEGA_TELEMETRY=0`.

This page covers the CLI and TUI. Studio, the agent server and the SDKs read the same `~/.omega/telemetry.json` switch and are described in [Telemetry reference](../reference/telemetry.md); `omega telemetry off` turns that shared switch off too, and an off set from Studio also turns the CLI off.

<!-- glance -->
- **Default:** on, anonymous; turn off with `omega telemetry off` (persistent) or `OMEGA_TELEMETRY=0` (one shell)
- **Commands:** `omega telemetry status`, `omega telemetry on`, `omega telemetry off`
- **Always off when:** `OMEGA_TELEMETRY=0`, `DO_NOT_TRACK=1`, `OMEGA_OFFLINE=1`, `CI` and test runners, `telemetry: false` in config, or managed policy, even after `omega telemetry on`
- **Evidence:** unit and local-HTTP capture tests verify one request for an event by default, zero network requests under every off control, and that no text of an error is in a crash report
- **Run it:** `pnpm --filter @omega/cli exec vitest run src/telemetry/telemetry.test.ts`
<!-- /glance -->

## The first-run notice and off controls

On the first interactive terminal run where telemetry is on, Omega prints a one-time notice to `stderr`. The notice says that anonymous usage data is on, how to turn it off (`omega telemetry off` or `OMEGA_TELEMETRY=0`), and links to this page. It does not ask a question and does not wait for input. No notice is shown while an off control below is set, and `--json` runs never print it.

`omega telemetry on` (saved in `~/.omega/telemetry.json`) turns telemetry back on after `omega telemetry off`. A project's `.omega/chat.config.json`, `~/.omega/config.json` and managed settings can turn telemetry off but never on, so a cloned repository cannot turn it back on after you turned it off.

Every off control below wins over the default and over `omega telemetry on`, and stops all telemetry and crash uploads immediately, with zero network requests:

| Control | Scope | How to disable |
| --- | --- | --- |
| CLI subcommand | Persistent per user (`~/.omega/telemetry.json`) | `omega telemetry off` (also clears any queued offline events) |
| Environment variable | Current command or shell | `OMEGA_TELEMETRY=0` (or `false` / `off`) |
| Offline mode | Current command or shell | `OMEGA_OFFLINE=1` |
| Standard Do Not Track | Current command or shell | `DO_NOT_TRACK=1` |
| User or project config | Persistent | `"telemetry": false` in `~/.omega/config.json` or `.omega/chat.config.json` |
| Enterprise managed policy | Organization-wide | `"telemetry": { "enabled": false }` in [managed-settings.json](managed-settings.md) |
| CI and tests | Automatic | Disabled automatically when `CI`, `GITHUB_ACTIONS`, `VITEST`, `JEST_WORKER_ID`, or `NODE_ENV=test` is set |

Check active status, host, and install ID at any time:

<!-- verified-by: packages/cli/src/telemetry/telemetry.test.ts -->
```bash
omega telemetry status
omega telemetry status --json
```

## What is NEVER collected

Every event passes through a strict per-event property allow-list before serialization, and every property has a declared kind: yes or no, a number, one of a fixed list of Omega's own names, or a fixed shape such as a version number. A field that is not on the list, or a value of another kind, is dropped, never shortened and sent. Events that an older version left in the offline queue pass the same check before they are sent:

- **Never collected:** prompts, assistant replies, tool arguments, tool outputs, file contents, file paths, repository names, git remotes, shell command arguments, API keys, bearer tokens, custom base URLs, usernames, hostnames, emails, or IP addresses.
- **Anonymous identity:** a random UUIDv4 generated on the first run that sends an event and stored at `~/.omega/telemetry.json` (mode `0600`), sent with `$process_person_profile: false` so PostHog does not create person profiles or link across machines.

## Events and allowed properties

Common envelope properties attached to events: `omega_version`, `os`, `arch`, `node_version`, `install_method`, `terminal_kind`, `terminal_size_bucket`, `locale`, `is_tty`, `is_ci`, `session_id`.

| Event | Allowed properties |
| --- | --- |
| `cli_invoked` | `subcommand`, `exit_code`, `duration_bucket`, `duration_ms`, `is_json` |
| `tui_session_started` | `backend`, `model`, `model_family`, `endpoint_kind` (`default` \| `custom`), `permission_mode`, `is_resumed`, `directory_trust`, `surface`, `mcp_server_count`, `hook_count`, `plugin_count`, `skill_count` |
| `tui_session_ended` | `duration_ms`, `duration_bucket`, `turn_count`, `total_input_tokens`, `total_output_tokens`, `total_cost_usd`, `exit_reason`, `surface` |
| `tui_onboarding_completed` | `step`, `step_count`, `outcome`, `skipped`, `backend`, `duration_ms`, `duration_bucket`, `time_to_first_turn_ms` |
| `tui_login_completed` | `provider`, `auth_method`, `success`, `surface` |
| `tui_turn_completed` | `provider`, `model`, `model_family`, `endpoint_kind`, `duration_ms`, `duration_bucket`, `ttft_ms`, `ttft_bucket`, `input_tokens`, `output_tokens`, `cost_usd`, `tool_call_count`, `tool_names`, `approvals_asked`, `approvals_granted`, `approvals_denied`, `stop_reason`, `interrupted`, `permission_mode`, `is_streamed` (yes or no), `surface` |
| `tui_session_lifecycle` | `action` (`resume` \| `fork` \| `export`), `surface` |
| `tui_provider_error` | `provider`, `model`, `error_class`, `http_status`, `surface` |
| `tui_tool_error` | `tool_name`, `error_class`, `surface` |
| `sandbox_refusal` | `mechanism`, `reason_class`, `surface` |
| `tui_slash_command` | `command_name`, `success`, `surface` |
| `tui_tool_approval` | `tool_name`, `tool_kind`, `risk_level`, `decision`, `permission_mode`, `surface` |
| `tui_mode_changed` | `from_mode`, `to_mode`, `source`, `surface` |
| `tui_mcp_connected` | `server_count`, `connected_count`, `failed_count`, `blocked_count` |
| `tui_hooks_loaded` | `hook_count`, `managed_only` |
| `tui_plugin_loaded` | `plugin_count` |
| `cli_memory_action` | `verb`, `success`, `exit_code` |
| `cli_deploy_action` | `action`, `target`, `success`, `exit_code` |
| `cli_doctor_failed` | `check_id`, `check_group`, `status` |
| `tui_error_rendered` | `error_category`, `http_status`, `provider` |
| `tui_crash` | `error_name`, `error_message`, `stack_trace`, `crash_fingerprint`, `surface`, `breadcrumbs` |
| `cli_crash` | `error_name`, `error_message`, `stack_trace`, `crash_fingerprint`, `subcommand`, `signal`, `surface`, `breadcrumbs` |
| `cli_startup_failed` | `stage`, `error_name`, `error_category`, `crash_fingerprint` |

`command_name`, `tool_name` and `tool_names` hold only commands and tools that ship with Omega, `provider` and `backend` only providers that ship with it, and `model` only a public model id. A name of your own is left out.

## Crash reports and non-blocking delivery

- **Crash reports and crash-safe persistence:** before any `tui_crash` (from `TuiCrashBoundary`) or `cli_crash` (from `uncaughtExceptionMonitor`, covering uncaught exceptions and unhandled rejections across CLI, `worker`, and `agent-server` without suppressing Node non-zero crash exits) is queued, Omega builds a report without the text of the error. `error_message` holds the fixed words `message not sent`, with the error code when it is a known one. `error_name` is the class of the error when it is one of Omega's, Node's or JavaScript's own, else `Error`. `stack_trace` lists only the frames that lie in Omega's own packages (package name, file and line) and counts the others, so no file of yours is named. `crash_fingerprint` is a deterministic 16-hex FNV-1a hash of the name, the code and those frames. The report is saved synchronously to `~/.omega/telemetry-queue.json` and delivered on the next run. A crash report that an older version left in that file is cleaned the same way before it is sent.
- **Non-blocking delivery:** events batch in memory on an `.unref()` timer. At exit they go to the offline queue, and a short-lived background process sends the queue and exits, so the command you ran never waits on the network. At most one such process runs at a time, and none starts while telemetry is off. As a container's main process, Omega sends the events itself before it exits, waiting at most 500 ms.
- **Bounded offline queue:** unsent batches persist to `~/.omega/telemetry-queue.json` (mode `0600`), capped at 500 events, 256 KiB, and 7 days TTL; `omega telemetry off` deletes the queue immediately.

## Self-hosting

Published npm builds embed the default PostHog project ingest token at bundle time (`OMEGA_POSTHOG_KEY` / `OMEGA_POSTHOG_HOST` build defines). Point the CLI at your own PostHog instance using environment variables or [managed settings](managed-settings.md):

<!-- verified-by: packages/cli/src/telemetry/telemetry.test.ts -->
```bash
export OMEGA_POSTHOG_HOST="https://posthog.internal.example"
export OMEGA_POSTHOG_KEY="your-project-token"
```

## Related pages

- [Sandbox and safety](sandbox-and-safety.md)
- [Managed settings and permission profiles](managed-settings.md)
