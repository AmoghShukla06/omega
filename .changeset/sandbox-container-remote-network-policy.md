---
"@omega/core": minor
"@omega/cli": patch
"@omega/sandbox-hosted-provider": patch
---

Fixed: container, remote and hosted sandboxes now apply their network and command policy more strictly. A remote sandbox checks `commandDenylist` and `commandAllowlist` against every program a shell line starts. The Docker sandbox reads a forbidden path written as the container sees it (also through `/proc/<pid>/root`, `~` or a workspace link, and through `..` after one, from the parent the container sees), skips a `docker` on a relative PATH entry or inside its root, and passes `secretEnv` and inherited values to the container without putting them on the `docker` command line. The browser take-over container drops every capability except the two its entrypoint needs and takes the provider's seccomp and AppArmor profiles. The `omega-strict` seccomp profile and the orchestration script bubblewrap filter now deny by default. The Omega hosted backend refuses `network: "egress"`, which its API cannot enforce, and `omega sandbox create --network egress` is refused for Modal, E2B and Daytona.

Changed: `ContainerSeccompProfileDocument` describes a deny-by-default profile (`defaultAction: "SCMP_ACT_ERRNO"`, `defaultErrnoRet`, and rules that may allow, refuse or carry argument conditions), and `BrowserContainerRunArgsParams` takes optional `seccompProfile` and `apparmorProfile`.

Upgrade: code that reads `buildStrictSeccompProfile()` expecting a single deny rule should read the allow rules instead. A workload that needs a call outside Docker's default allow list no longer runs under `omega-strict`. Omega hosted sandboxes that set `network: "egress"` must use `"none"` or `"open"`. A `DockerSandbox` without `dockerExecutable` no longer runs a `docker` found inside its root or on a relative PATH entry; pass that path as `dockerExecutable` to keep using it.
