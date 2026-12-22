# Deploy a project from Studio
<!-- page: type=how-to status=ready applies-to=cli backed-by=examples/docs/deploy/studio-deploy/deploy-from-studio.ts -->

**Deploy** deploys the whole saved project, not just the entry open in Studio.

## Before you start

Use a project with `omega dev`. Studio supports Omega agent/workflow projects and Python LangGraph graphs via the Python bridge (`langgraph.json`); CrewAI and OpenAI Agents projects need an explicit Omega/bridge adapter wrapper, and Python bridge nodes are read-only in Studio's graph view (edit Python source in your editor; Studio reloads on save). Without remote configuration, deployment uses local Docker. An `omega dev --workflow` session cannot deploy an unrelated project. `omega serve` does not deploy projects or read deployment tokens: its **Deploy** dialog shows `Stop or resume <project>` ([stop and resume controls](deployment-operations.md#stop-new-work-or-cancel-running-work)) and points to `omega deploy`. Dev Studio has no stop or resume control.

Remote deployment needs an existing `omega-deploy/1` control plane on a dedicated deploy-engine host you own (not shared across workloads or tenants; its server and deploy engine are root-equivalent). On an Omega EE control plane at 6fb08253 or later, it enables by default when Docker answers at boot ([Defaults and limits](deployment-operations.md#defaults-and-limits)). Redeployment may interrupt service.

## Steps

1. **Configure the target before starting Studio.** For remote deployment, set:
   - `OMEGA_STUDIO_DEPLOY_CONTROL_PLANE`: control-plane HTTPS base URL (loopback HTTP allowed for development).
   - `OMEGA_CONTROL_PLANE_TOKEN`: management auth from your secret manager, never a manifest, browser field, URL, or checked-in file.
2. **Start `omega dev`.** Configuration and credentials load before startup; restart to change them. Remote settings stay outside project workers and reloads. Studio has no browser target or credential input.
3. **Save, choose Deploy, and confirm.** In remote mode, verify **Self-hosted deployment configured by your operator** before confirming. Closing the panel does not cancel work; reopen it to inspect status.
   - **Where Deploy is:** In a window at least 900 px wide, **Deploy** is a button in the header on Home. Inside an agent or workflow, **Deploy** is a header menu there: open it and choose **Deploy** (it also lists **Schedules** when Studio runs under `omega dev` or `omega serve`, and **Stop or resume** under `omega serve`). In a narrower window or on a phone, the same items are under the header's menu button.
   - **Local Docker model credentials:** Containers do not inherit shell API keys. For external models (such as `openrouter:qwen/qwen3-coder` or `openai:gpt-4o-mini`), pass variable names with `omega deploy --local-docker --secret OPENROUTER_API_KEY` (or `--secret OPENAI_API_KEY` / `--secret ANTHROPIC_API_KEY`).
4. **Open the result link if supplied.** Studio validates it on server and client without fetching it.
5. **Show or copy the token if needed.** Each reads only the newly issued remote deployment-access token (never management auth). **Hide token** clears it; Copy writes without revealing it—clear your clipboard afterward.

## Check that it works

Verify a successful attempt and safe result link (bare literal-loopback HTTP(S) or HTTPS with proxy path). Links with userinfo, queries, fragments, whitespace, control characters, or backslashes are refused; the CLI withholds URLs containing known credentials.

Tokens stay hidden by default and out of snapshots, logs, receipts, browser storage, and URLs; polling never fetches them. Starting another deployment, closing the panel, or switching connections invalidates visible tokens and reveals. Delayed replies from retired attempts are ignored even if display counters match.

Replies send `Cache-Control: no-store`, `Pragma: no-cache`, no validators, and pass through Studio's redactor.

The dev-only endpoint is `GET /studio/v1/deploy/token?attempt=<current-attempt>&attemptId=<opaque-attempt-id>` (both required). The non-secret `attemptId` comes from the status snapshot (Node crypto per attempt); the display counter alone cannot authorize reads. Normal Studio auth, Host, admission, and exact-Origin checks apply. Keep token replies out of logs and caches.

## If something goes wrong

- **Startup refuses configuration:** Validation returns a constant message with no Docker fallback. Fix config and restart.
- **Token unavailable:** Only newly issued remote tokens are revealed (not tokenless redeployments or local Docker). Use the CLI token-file workflow, not management auth.
- **Failed or timed-out deployment:** The panel withholds the token. CLI persistence saves newly issued tokens first for CLI recovery.
- **Token rejected:** A token matching management auth or matching the redactor fails with a constant, value-free error.
- **Read refused:** Missing, stale, unsuccessful, closed, or unavailable attempts (including legacy snapshots without `attemptId`). The endpoint never issues, rotates, or recovers credentials.
- **Deployment did not finish:** Check `Studio Deploy:` lines in the `omega dev` terminal or run `omega deploy --local-docker` (`packages/cli/src/dev/dev-start.ts`). Installed `omega` deploys to local Docker just like a checkout.
- **Same-port restart:** Reconnect existing client connections.
- **Runs refused as stopped:** Studio shows `Not sent: this deployment is stopped, so nothing ran.` See [What Studio shows while a deployment is stopped](deployment-operations.md#what-studio-shows-while-a-deployment-is-stopped).

## Related

- [Inspect a Studio thread](studio-thread.md): Open sent files, or use the header’s **Stop** button.
- [Host Omega yourself](self-hosting.md).
- [Call a deployed agent from code](connect-to-a-deployment.md).
