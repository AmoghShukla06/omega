---
"@omega/agent-harness": patch
"@omega/agent-server": patch
"@omega/cli": patch
"@omega/computer-use-provider": patch
"@omega/core": patch
"@omega/studio": patch
---

Fixed: several hardening gaps in Studio, deploy bundles, exporters and local stores.

- The `omega` launcher and the Studio worker host no longer open Node's inspector when another process running as the same user sends them `SIGUSR1`. Start Node with `--inspect` to debug them on purpose.
- An approval step inside a subworkflow or a `map` step now enforces its `approvers` list, at any depth. A gate whose step cannot be found refuses every decision, and so does an approval on a run whose workflow cannot be read; that refusal says so.
- `POST /studio/v1/runs/{runId}/resume` now checks a step's `approvers` list too, as the approvals and interrupts routes do. Before, any caller could approve such a gate through it.
- `omega deploy` and `omega deploy --dry-run` now scan UTF-16 text files for credentials, as they already scanned UTF-8 ones. Ignore files (`.dockerignore`, `.omegaignore`) now honour bracket classes such as `[Ss]`, `[!0-9]` and `[^a]`, and backslash escapes. A `!` re-include now matches from the project root only, as Docker reads it. A pattern Docker cannot read refuses the bundle; before, the whole ignore file was skipped.
- `--install-command` and `--build-command` are checked against every credential shape the bundle scan refuses. The bundle scan now reads the manifest bytes that ship, with the overrides in them.
- `FutureAgiTraceExporter` and the HTTP secret provider no longer follow redirects. A redirect is reported as a failed export or a failed resolution, so keys and headers reach only the configured endpoint. The HTTP secret provider sends requests only to `https` endpoints, or to `http` on a loopback address. A plain-http secret service on another host (an in-cluster `http://vault-proxy:8080`, say) now fails every secret without a request: serve it over `https`, or reach it through a loopback proxy.
- Forged tools in `omega chat --forge-tools` and `omega code-worker` now run under the same shell confinement as the session's commands (`--confine-shell`, `OMEGA_SHELL_CONFINEMENT`, managed settings). Their declared dependencies install into the tool's scratch directory: node with `npm install --prefix .`, python with `pip install --target` into a folder for each dependency list, so a tool that pins another version than an earlier tool gets the version it pins.
- A chat session index that names a record file outside its store is ignored and rebuilt. Lookup never opens or renames that file. A store whose folder or `records` folder is a symbolic link is refused, so nothing is read, renamed or chmodded through it.
- Disposing a `python_session` now stops its supervisor, kernel and background jobs.
- `createDirectoryScreenshotStore` creates owner-only folders (0700) and screenshot files (0600).
