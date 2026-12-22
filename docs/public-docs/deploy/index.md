# Deploy
<!-- page: type=landing status=ready -->

Run agents on machines you control. Start with [Host Omega yourself](self-hosting.md).

| If you want | Read | Tested example |
| --- | --- | --- |
| Agents on a machine you control, and where their state lives | [Host Omega yourself](self-hosting.md) | `examples/docs/deploy/self-hosting/host-check.test.ts` |
| Your project running on a control plane, with a rollback | [Deploy to a control plane in five minutes](quickstart.md) | `examples/docs/deploy/omega-deploy/session.test.ts` |
| A CI job that rolls a deployment back | [Deployments API](deployments-api.md) | `examples/docs/deploy/omega-deploy/ci-rollback.test.ts` |
| Raw HTTP: start a run, read the response, cancel it | [Start and cancel runs over HTTP](run-api.md) | Captured `curl` output on the page |
| Raw HTTP: list local Docker deployments, their revisions and events | [Read local Docker deployments over HTTP](local-deployments-api.md) | `packages/agent-server/src/deploy/local-deployments-api.test.ts` |
| Your code calling a deployed agent | [Call a deployed agent from code](connect-to-a-deployment.md) | `examples/docs/deploy/connect-to-a-deployment/call.test.ts` |
| An agent behind your own Node HTTP service | [Embed an agent in a Node server](embed-in-a-node-server.md) | `examples/docs/deploy/embed-in-a-node-server/http-server.test.ts` |
| A Telegram bot run as a service | [Run a messaging bot](gateway-bot.md) | `examples/docs/deploy/gateway-bot/bot.test.ts` |
| The built-in agent in a browser | [Run the local web GUI](web-gui.md) | `examples/cookbook/72-local-web-gui/` |
| Several nodes, with at most one writing for each tenant at a time | [Run several nodes](multinode.md) | `examples/cookbook/73-multinode-tenant-lease/` |
| A single packaged agent on Kubernetes (`omega serve`) | [Serve your own agent on Kubernetes](kubernetes-serve.md) | `examples/docs/deploy/kubernetes-serve/check-manifests.test.ts` |
| The multinode node as a Kubernetes replica set | [Deploy on Kubernetes](kubernetes.md) | `examples/docs/deploy/kubernetes/check-manifests.test.ts` |
| Memory files backed up, checked and restored | [Operate memory stores](memory-operations.md) | `examples/docs/deploy/memory-operations/drill.test.ts` |

To pause new runs and cancel active ones, see [stop and resume](deployment-operations.md#stop-and-resume-a-deployment).

<!-- cards cols=2 -->
- [Inspect a Studio thread](studio-thread.md): Open an agent file, follow an ask, or stop and resume.
- [Stop and resume a deployment](deployment-operations.md#stop-and-resume-a-deployment): Pause served Studio admission, cancel runs, or recover version conflicts.
- [Host Omega yourself](self-hosting.md): What runs here, and where state lives.
- [Deploy to a control plane in five minutes](quickstart.md): Project to running deployment, logs, rollback, and teardown.
- [Deployments API](deployments-api.md): Calls behind `omega deploy --control-plane` for CI.
- [`omega deploy` reference](../reference/cli/deploy.md): Every form and flag for Docker and control planes.
- [Call a deployed agent from code](connect-to-a-deployment.md): `connect` and `asTool` from `@omega/sdk` using the saved token.
- [Stream an Omega agent with the LangGraph SDK](frameworks/langgraph.md#stream-an-omega-agent-with-the-langgraph-sdk): Set up the stock SDK, join threads, and resume streams.
- [Answer an approval over HTTP](answer-an-approval.md): List a waiting run's pending approval, then approve or reject it with `curl`.
- [Approvals](approvals.md): Approval record, its routes, `omega approvals`, channel messages, who may decide and every refusal.
- [Start and cancel runs over HTTP](run-api.md): `POST /studio/v1/runs`, its 200 and 202 responses, cancel, the OpenAPI document.
- [Read local Docker deployments over HTTP](local-deployments-api.md): `GET /studio/v1/deployments`, a deployment's revisions and audit events, on `omega serve`.
- [Run webhooks](run-webhooks.md): Name where a run's result is sent, and what each attempt's notice says.
- [Crons](crons.md): Start runs on a schedule the deployment fires.
- [Run the CLI in Docker](docker.md): The repository's image, for hosts with no Node.js.
- [Deployment environments](docker-environments.md#deployment-environments): Separate staging and production deployments on one Docker host.
- [Deploy a LangGraph.js project](frameworks/langgraph-js.md#deploy-a-langgraphjs-project): Build and serve a graph your project configuration selects.
- [Run the built image on your own runtime](run-the-image.md): Docker, VM and orchestrator setup for `omega deploy build`.
- [Serve your own agent on Kubernetes](kubernetes-serve.md): single-replica Deployment.
- [Custom routes reference](custom-routes-reference.md): Declaration fields, handler and middleware signatures, HTTP limits.
- [Embed an agent in a Node server](embed-in-a-node-server.md): Answer questions over HTTP from your own service.
- [Run a messaging bot](gateway-bot.md): A Telegram bot as a service, with a clean stop and restart.
- [Run the local web GUI](web-gui.md): Chat with the built-in agent from a browser.
- [Run several nodes](multinode.md): Tenant leases stop two nodes writing for one tenant at once.
- [Deploy on Kubernetes](kubernetes.md): The multinode reference node as a replica set.
- [Operate memory stores](memory-operations.md): Back up, check, restore and prune memory files.
<!-- /cards -->

To deploy to the Future AGI platform, see [Use Omega with the Future AGI platform](managed-offering.md).
