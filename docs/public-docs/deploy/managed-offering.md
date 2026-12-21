# Use Omega with the Future AGI platform
<!-- page: type=concept status=ready applies-to=sdk,cli -->

Omega is the framework: it builds, runs, bundles and deploys agents on machines you control. Access to the Future AGI platform's own services (managed deployments, sandboxes, runs, connectors, keys and datasets) belongs in the Future AGI SDK, not in any Omega package. Managed sandboxes on the Future AGI platform are not available in this release; use `omega deploy --platform` for managed deployments where the platform serves them.

```mermaid title="Omega and the Future AGI platform"
flowchart TD
  subgraph OSS["Omega: this repository"]
    AG["Agents, tools, workflows and memory"]
    BUN["omega deploy bundle"]
    SELF["omega deploy: your Docker, or a control plane you run"]
  end
  subgraph FA["The Future AGI platform"]
    SDK["Future AGI SDK: the platform's own client"]
    PLAT["Deployments, sandboxes, runs, connectors, keys and datasets"]
  end
  AG --> BUN
  BUN --> SELF
  SDK --> PLAT
  class SDK,PLAT muted
```

## Why it exists

A client lives beside the server that answers it. What an Omega process serves, such as `omega serve` or the open `omega-deploy/1` deploy protocol, has its client in Omega. What only the platform serves has its client in the Future AGI SDK. Omega does not import that SDK, so nothing in this repository needs a Future AGI account, and the two ship on their own schedules.

## How it works

| What you want | What to use | When |
| --- | --- | --- |
| Build and run agents, tools, teams, workflows and memory | Omega | Available |
| Bundle a project, run it on your Docker, or deploy it to a control plane you run | `omega deploy` ([Host Omega yourself](self-hosting.md)) | Available |
| Deployments on the platform | `omega deploy --platform` creates, lists and shows them, reads their logs and revisions, rolls them back and tears them down | Deployments are switched on per organization. Where they are not switched on, Future AGI shows 'Not available in this deployment'. |

### Deploy an Omega agent to the platform

`omega deploy --platform` creates a deployment on the Future AGI platform, and `omega deploy list --platform` and `omega deploy status --platform --name <name>` read them. `omega deploy logs`, `revisions`, `rollback <revision> --yes` and `teardown --yes` take `--platform --name <name>` too. For the hosted Future AGI platform, the origin defaults to `https://app.futureagi.com`; set `OMEGA_PLATFORM_FA_URL` to override it. For a self-hosted Future AGI, use the origin of its web app (the address you sign in at), not its API origin: the web app origin serves `/omega/api` (such as `http://localhost:3080`), and the API origin (such as `http://127.0.0.1:8000`) does not. `--token-file` holds your Future AGI API key and secret key on two lines. The operator key of a self-hosted Future AGI install is not a `--control-plane` token; a control plane refuses it (403). Other deploy verbs, such as `rotate-token`, `restart` and `env`, do not use the platform yet. Deployments are switched on per organization. Where they are not switched on, Future AGI shows 'Not available in this deployment', and the command exits 1 with one line explaining that Deployments are unavailable.

`omega deploy --control-plane` deploys to a control plane that speaks `omega-deploy/1`, such as one you run yourself; local and self-hosted control planes are supported. A futureagi.com address is the same as `--platform` with that base. See [omega deploy](../reference/cli/deploy.md) for the key-pair file and how each request is authorized.

### Call a deployed agent

A deployment made with `omega deploy --local-docker` runs `omega serve` at the URL the deploy prints, and the deploy names the file that holds its token. Send `Authorization: Bearer <token>` where the [server contract](../../../packages/agent-server/README.md) requires it, and `/studio/v1/openapi.json` lists the operations ([what it returns](run-api.md#read-the-contract); [`packages/agent-server`](../../../packages/agent-server/README.md)). Through an `omega-deploy/1` control plane, the deploy prints the URL the control plane reports, if it gives one, and what that URL serves is the control plane's to say. This page documents no client for an agent deployed on the platform.

### Trace Omega runs into Observe

Omega has its own Future AGI exporter, which `FI_API_KEY` and `FI_SECRET_KEY` turn on ([Future AGI tracing](../integrations/observability/futureagi.md)). CI checks the request it sends against a stand-in endpoint, not against the live platform, so these docs do not claim that its traces reach Observe.

### Approval callbacks

Managed approval callbacks, where the platform calls an endpoint of yours to approve a step, have no equivalent in the Future AGI SDK.

<details><summary>Source</summary>

The refusal and the host match: `packages/cli/src/deploy-platform.ts:555-561`, `packages/cli/src/deploy-routing.ts:3-8`. The check that keeps Omega free of the SDK reads every tracked file: `scripts/check-platform-sdk-imports.mjs:68-92`. The `omega-deploy/1` client: `packages/agent-server/src/deploy/control-plane.ts:168-222`.

</details>

## Where you meet it

- [`omega deploy`](../reference/cli.md#omega-deploy): `--control-plane` and the futureagi.com refusal.
- [Future AGI tracing](../integrations/observability/futureagi.md): Omega's exporter, and what CI checks.
- [Open core](../concepts/open-core.md): what this repository holds, and where the line runs.

## Terms

- [Managed server](../reference/glossary.md#hosted-server)
- [Trace](../reference/glossary.md#trace)

## Next steps

<!-- cards -->
- [Host Omega yourself](self-hosting.md): run and deploy agents on machines you control.
- [Run the CLI in Docker](docker.md): the repository's image, for hosts with no Node.js.
- [Future AGI tracing](../integrations/observability/futureagi.md): what Omega's exporter sends.
<!-- /cards -->
