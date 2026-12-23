# Add custom authentication
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/add-custom-authentication.ts applies-to=sdk -->

Pass `authenticate` (identity) and `auth` (authorization) to `startAgentServer`. These programmatic options require your application's verifier; they do not verify JWTs. Project-manifest authentication is separate and cannot be combined with programmatic authentication, authorization or store-policy options.

<details><summary>Source</summary>

Programmatic options and configuration exclusivity: `packages/agent-server/src/serve/agent-server.ts:124-143`; `packages/agent-server/src/serve/agent-server.ts:263-268`. Hook types: `packages/agent-server/src/serve/auth/actions.ts:278-328`; `packages/agent-server/src/serve/auth/actions.ts:524-531`.

</details>

## Before you start

- Keep the required `projectPath`, `storePath` and `token` server options. `token` accepts a token or its digest but provides no fallback admission with a hook installed.
- Supply credential verification and trusted role lookup. Decoding a JWT or trusting an unverified header is insufficient.
- Set explicit permissions: absent `auth` or unmatched handlers default to allow, with the exceptions below.

<details><summary>Source</summary>

Required options: `packages/agent-server/src/serve/agent-server.ts:77-97`; hook admission: `packages/agent-server/src/serve/front-server.ts:516-523`; policy selection and default authorization: `packages/agent-server/src/serve/auth/actions.ts:589-599`; `packages/agent-server/src/serve/auth/actions.ts:651-659`.

</details>

## Steps

### 1. Authenticate the request

Set `authenticate` to a synchronous or asynchronous function receiving request metadata:

| Input | Meaning |
| --- | --- |
| `method` | HTTP method. |
| `pathname` | URL pathname without the query string. |
| `headers` | Readonly Node `IncomingHttpHeaders`. |

The hook receives no body or stream; endpoint handlers retain body access. Return `{ kind: "user", id, attributes? }`, or `null`/`undefined` to reject. `id` must contain a non-whitespace character and cannot start with `dispatch:` or, after trimming and ignoring case, `service:`. Optional `attributes` must be a non-null, non-array object; recursively copied values reject cycles, non-finite numbers and unsupported object types.

Hook exceptions, rejected promises and malformed identities produce generic `401 unauthorized`, without bearer-token fallback. With a hook, only the platform credential alongside the server token and without a project credential admits `{ kind: "service" }` ([the platform's service identity](project-auth.md#the-platforms-service-identity)). Without a hook, token authentication admits `{ kind: "token" }`.

<details><summary>Source</summary>

Hook contract: `packages/agent-server/src/serve/auth/actions.ts:278-293`; admission and identity validation: `packages/agent-server/src/serve/front-server.ts:516-523`; `packages/agent-server/src/serve/front-server.ts:1487-1525`. Body-preservation and rejection test source: `packages/agent-server/src/serve/custom-auth.test.ts:96-137`.

</details>

### 2. Add a narrow policy

Import `startAgentServer` and `AgentServerOptions` from `@omega/agent-server`. Call `startAgentServer` with your existing options, `authenticate` and `auth`; await its handle (`url`, `drain()`, `close()`).

The policy rules, the operation each permission covers and the `filter` rules are in [Authorization policies and handlers](custom-auth-policies.md#policies).

<details><summary>Source</summary>

Server API, handle and forwarding: `packages/agent-server/src/index.ts:5-14`; `packages/agent-server/src/serve/agent-server.ts:176-206`; `packages/agent-server/src/serve/agent-server.ts:228-256`; `packages/agent-server/src/serve/agent-server.ts:518-521`; `packages/agent-server/src/serve/agent-server.ts:640-646`.

</details>

### 3. Select authorization handlers

Handlers receive the request's operation, resource, action and principal, and return decisions directly or asynchronously. [Authorization policies and handlers](custom-auth-policies.md#authorization-handlers) lists those fields and how each decision selects one handler.

## Check that it works

Exercise a protected operation with an accepted user, a rejected identity and an authenticated user denied by policy. Expect endpoint handling, `401` and your policy's `403`/`404`, respectively. Check endpoint results separately: admission does not prove run creation or completion.

| Admission stage | Behavior |
| --- | --- |
| Public mount | `/health` precedes origin and authentication checks. |
| Origin | Refused origins return `403` before authentication. |
| Preflight | Allowed cross-origin preflight precedes authentication; other `OPTIONS` requests return `405`. |
| Open mount | Documentation and enabled Studio pages skip the hook. |
| Protected request | Hook identity or platform service identity with a hook; bearer-token authentication without one. Supported dispatch routes can admit dispatch credentials. |
| Direct Studio policy | Checks mapped operations before the direct run-start drain check. |
| Draining | Admitted, recognized run-starting operations return `503`. |
| Endpoint | Handles admitted requests and may perform delegated/action checks. |

<details><summary>Source</summary>

Run-start classification and drain check: `packages/agent-server/src/serve/front-server.ts:171-178`; `packages/agent-server/src/serve/front-server.ts:187-190`; `packages/agent-server/src/serve/front-server.ts:1001-1006`. Admission order: `packages/agent-server/src/serve/front-server.ts:473-524`; `packages/agent-server/src/serve/front-server.ts:565-566`. Origin, open-path and drain test source: `packages/agent-server/src/serve/custom-auth.test.ts:244-267`.

</details>

## If something goes wrong

For `401`, check verifier completion and identity shape; a valid server token cannot rescue a rejected hook. For unexpected access, check unmatched handlers and add `*` denial. For `403`, distinguish origin refusal, built-in refusal and policy denial. For `503`, use a replacement server.

## Related

Source-checked, not executed here. Application verification and combined extension/protocol behavior require application tests.

- [Deployment overview](overview.md): capability scope.
- [MCP endpoint](mcp-endpoint.md): default bearer-token examples.
- [Embed an agent in a Node server](embed-in-a-node-server.md): application-owned routes.
- [Authorization policies and handlers](custom-auth-policies.md): policy rules, handler selection and the Python LangGraph user
