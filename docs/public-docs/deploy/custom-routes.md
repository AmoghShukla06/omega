# Custom routes and middleware
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/add-custom-routes.ts applies-to=cli -->

Declare HTTP handlers and middleware in `omega.studio.json` for `omega serve`. Exact `/custom/` routes run alongside built-in endpoints, rather than in a separate [Node HTTP server](embed-in-a-node-server.md#steps).

> [!WARNING]
> JavaScript modules run in the server process with environment and I/O access. Use trusted code: path and HTTP checks do not sandbox it.

<details><summary>Source</summary>

Mount registration: `packages/agent-server/src/serve/agent-server.ts:518-519`; first matching mount: `packages/agent-server/src/serve/mounts/index.ts:28-31`; custom matching: `packages/agent-server/src/serve/mounts/custom.ts:448-451`. Trusted module loading: `packages/agent-server/src/serve/mounts/custom.ts:238-264`.

</details>

## Before you start

Use an existing project and the authenticated setup in [Serve a Studio agent project](embed-in-a-node-server.md#serve-a-studio-agent-project). Compile HTTP modules to JavaScript; this adapter does not transpile TypeScript.

## Steps

### Declare a route

Custom routes are declared in `omega.studio.json`. A project made with `omega init` has `omega.agent.json` and no `omega.studio.json` (see [Project structure](../get-started/project-structure.md)), so first create one as in [Deploy quickstart](quickstart.md#before-you-start).

Retain your manifest's `entries`. Add an `http.routes` entry with `method: "GET"`, `path: "/custom/status"`, `module: "./routes.mjs"`, `export: "status"` and `authorize: { method: "GET", path: "/studio/v1/info" }`. Add `http.middleware` with `{ module: "./routes.mjs", export: "requireJson" }`.

Place `routes.mjs` beside the manifest. Its `status` export returns a JSON `Response` containing `status: "ok"` and the URL pathname. Its `requireJson` export calls `next()` only for exact `Accept: application/json`; otherwise it returns JSON with status `406`. This header rule is not authentication.

<!-- include: examples/docs/how-to/deploy/hd/add-custom-routes.ts#L26-L34 -->
```ts
export function status(request) {
  return Response.json({ status: "ok", path: new URL(request.url).pathname });
}
export function requireJson(request, next) {
  if (request.headers.get("accept") !== "application/json") {
    return Response.json({ error: "accept_json_required" }, { status: 406 });
  }
  return next();
}
```

<details><summary>Source</summary>

Authorization before invocation: `packages/agent-server/src/serve/mounts/custom.ts:315-324`; middleware chaining: `packages/agent-server/src/serve/mounts/custom.ts:387-405`.

</details>

### Declaration fields

See [Declaration fields](custom-routes-reference.md#declaration-fields).

### Mount a Fetch application

For a subtree, use `http.mounts` with `prefix`, `module`, `export`, `authorize` and optional `stream`. Prefixes start and end with `/`: `/apps/billing/` matches `/apps/billing` and descendants, not `/apps/billing-extra`. Mounts accept all six route methods. Duplicate/nested prefixes, overlap with exact routes and built-in namespaces fail startup.

Mounts retain full paths and queries. Requests drop `authorization`, `x-api-key`, `cookie`, `proxy-authorization`, `host`, `x-omega-auth-user`, `x-forwarded-*` and hop-by-hop headers. Responses keep `Location` and `ETag`, but drop `Set-Cookie`, `WWW-Authenticate`, `access-control-*` and hop-by-hop headers. Authentication, middleware, buffering limits, generic errors and draining match exact routes by default. Imports execute at startup.

<details><summary>Source</summary>

Prefix matching and reserved names: `packages/agent-server/src/serve/mounts/custom.ts:18-24`; mount validation: `packages/agent-server/src/serve/mounts/custom.ts:205-225`; request and response adaptation: `packages/agent-server/src/serve/mounts/custom.ts:318-345`; `packages/agent-server/src/serve/mounts/custom.ts:417-445`.

</details>

For a Python ASGI application, use a mount with `prefix`, `asgi` (for example `app:app`) and `authorize`, omitting `module` and `export`. The first dotted module component must resolve to a regular Python file or regular package directory inside the project, with a regular `__init__.py` whose real path is also inside the project; namespace packages are not supported. Add uvicorn to your project's requirements; the server uses the project's `.venv` when present, starts one child per mount before listening, and stops it at shutdown or startup failure without restarting it. The app receives the prefix without its trailing slash as `root_path`; query strings and body bytes are preserved. Authentication, declared authorization, project middleware, header filtering, draining and the 1 MiB request/response limits remain the same as Fetch mounts. ASGI mounts default to buffered HTTP but may set `stream: true` for the same [bounded response-streaming contract](custom-routes-reference.md#opt-in-to-fetch-response-streaming), including SSE, binary bytes and HEAD cancellation; client disconnects cancel the private loopback request without stopping the child, and overflow detected by middleware before public headers returns `500` with `custom_http_stream_limit` / `Custom HTTP stream exceeded 1048576 bytes`.

### Initialize and release custom HTTP resources

See [Initialize and release custom HTTP resources](custom-routes-reference.md#initialize-and-release-custom-http-resources).

### Opt in to Fetch response streaming

See [Opt in to Fetch response streaming](custom-routes-reference.md#opt-in-to-fetch-response-streaming).

### Handler and middleware signatures

See [Handler and middleware signatures](custom-routes-reference.md#handler-and-middleware-signatures).

### Authentication and authorization

Origin checks precede authentication: the deployment bearer by default, or project or programmatic authentication if configured. Declared authorization uses that principal. `GET /studio/v1/info` maps to `getInfo` / `server:read`; this checks permission without calling Studio.

Choose an existing operation; declarations create no authorization resources. Unknown operations return `403`, policy refusals `403`/`404`. After built-in refusals, unmatched handlers default to allow, except for price writes. Configure authorization for identity-based access: handlers receive only a Fetch `Request`, not the principal, authorization context or upstream connection.

<details><summary>Source</summary>

Authentication wiring: `packages/agent-server/src/serve/agent-server.ts:85-89`, `packages/agent-server/src/serve/agent-server.ts:263-268`, `packages/agent-server/src/serve/agent-server.ts:518-520`. Front-server admission: `packages/agent-server/src/serve/front-server.ts:499-524`; mount context: `packages/agent-server/src/serve/mounts/types.ts:29-43`; custom authorization: `packages/agent-server/src/serve/mounts/custom.ts:318-324`. Operation lookup: `packages/studio-protocol/src/conformance/openapi.ts:110-114`, `packages/studio-protocol/src/conformance/shape-suite.ts:445-448`; action mapping and decisions: `packages/agent-server/src/serve/auth/actions.ts:40-41`, `packages/agent-server/src/serve/auth/actions.ts:42`, `packages/agent-server/src/serve/auth/actions.ts:651-659`; unknown-operation refusal: `packages/agent-server/src/serve/front-server.ts:433`, `packages/agent-server/src/serve/front-server.ts:440`; delegated check: `packages/agent-server/src/serve/front-server.ts:439-443`, `packages/agent-server/src/serve/front-server.ts:1275-1294`. Handler arguments: `packages/agent-server/src/serve/mounts/custom.ts:342-354`.

</details>

### Request and response bounds

See [Request and response bounds](custom-routes-reference.md#request-and-response-bounds).

### Loading, draining and execution limits

See [Loading, draining and execution limits](custom-routes-reference.md#loading-draining-and-execution-limits).

## Check that it works

With accepted authentication and authorization, request `GET /custom/status` with exact `Accept: application/json`; check the handler's JSON response. Change that header and expect the middleware's `406`. This application response proves neither server health nor agent-run completion.

## If something goes wrong

For startup failure, check module paths, compiled JavaScript and function exports. For `400`, remove an exact route's query string. For `403`/`404`, check origin policy and authorization mapping. For `413`/`500`, check byte limits, handler failures and response type.

## Related

- [Deployment overview](overview.md): capability status and runtime scope.
- [Embed an agent in a Node server](embed-in-a-node-server.md): the built-in server setup and a separate application-owned HTTP server.

## Source citations

Citations identify implementation contracts, not execution results for these examples.
